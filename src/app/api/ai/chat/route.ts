/**
 * `POST /api/ai/chat` -- Mac mini Claude Max CLI 기반 AI 파일 탐색 및 질의응답 API.
 *
 * 요청: JSON `{ query: string }` (trim 후 2~2,000자)
 * 응답: `AiChatResponse` = `{ answer, relatedFiles, isFallback?, fallbackCode?, fallbackHint? }`
 *
 * `GET /api/ai/chat` -- CLI 연동 상태 진단(`AiChatStatusResponse`, 경로 탐지 여부만 반환).
 *
 * 에러 코드:
 *   400 -- query 누락/형식 오류/길이 위반, 또는 요청 취소(응답을 받을 클라이언트가 없음)
 *   401 -- 미인증 (proxy)
 *   429 -- 세션별 rate limit 초과, 또는 CLI 동시 실행 상한 초과
 *   500 -- 예기치 못한 내부 오류
 *
 * 보안 및 인증:
 *   - proxy를 통해 세션 보호됨 (미인증 시 401).
 *   - 요청 1건 = CLI 프로세스 1개라 앱에서 가장 비싼 엔드포인트다 — rate limit(보안 불변식 7의 취지)
 *     + 프로세스 전역 동시 실행 상한(`MAX_CONCURRENT_CLI`)을 둔다.
 *   - CLI 실행 실패 시 FTS5 검색 기반의 스마트 폴백 지원. 실패 **사유**는 함께 반환하되
 *     stderr 원문·스택트레이스는 서버 로그에만 남긴다(보안 불변식 8).
 */

import { NextResponse } from 'next/server';
import { apiError, internalError } from '@/lib/api-response';
import {
  ClaudeCliError,
  getClaudeCliStatus,
  isAiPanelEnabled,
  queryClaudeCli,
} from '@/lib/claude-cli';
import { checkRateLimit, rateLimitKeyFor } from '@/lib/rate-limit';
import { search } from '@/lib/search-index';
import type { AiChatResponse, AiChatStatusResponse } from '@/types/api';

export const runtime = 'nodejs';

/** 세션당 분당 10회. CLI 1회가 최대 수십 초 + Claude Max 사용량을 소모한다. */
const AI_CHAT_RATE_LIMIT = { max: 10, windowSec: 60 } as const;

/**
 * 질문 길이 상한. 수 MB 입력은 spawn E2BIG(→ 무의미한 폴백)과 FTS5 거대 MATCH를 부른다.
 * 프롬프트는 argv 한 원소로 넘어가므로 여기서 미리 자른다.
 */
const MAX_QUERY_LENGTH = 2_000;

/** 동시 실행 상한에 걸렸을 때 안내할 재시도 간격(초). */
const BUSY_RETRY_AFTER_SEC = 10;

/** CLI 연동 상태 확인용. 절대경로는 내부 정보이므로 노출하지 않는다. */
export async function GET(): Promise<NextResponse<AiChatStatusResponse>> {
  const status = getClaudeCliStatus();
  const enabled = isAiPanelEnabled();

  return NextResponse.json<AiChatStatusResponse>({
    enabled,
    cliAvailable: status.available,
    hint: !enabled
      ? 'AI 응답이 꺼져 있습니다. .env.local에 AI_PANEL_ENABLED=true를 설정하세요.'
      : status.available
        ? null
        : 'claude 실행 파일을 찾지 못했습니다. .env.local의 CLAUDE_CLI_PATH를 확인하세요.',
  });
}

export async function POST(request: Request): Promise<NextResponse> {
  try {
    // --- 1. Rate limit (보안 불변식 7의 취지) ----------------------------------
    // try 안에 둔다 — env 검증 실패 등이 원문 그대로 새지 않고 internalError(500)로 떨어지게.
    const rl = checkRateLimit(rateLimitKeyFor(request, 'ai-chat'), AI_CHAT_RATE_LIMIT);
    if (!rl.allowed) {
      return apiError(429, 'Too many requests. Please try again later.', {
        'Retry-After': String(rl.retryAfterSec),
      });
    }

    // --- 2. 입력 검증 ------------------------------------------------------------
    const body = await request.json().catch(() => null);
    if (!body || typeof body.query !== 'string') {
      return apiError(400, '올바른 질문(query)을 입력해 주세요.');
    }

    const query = body.query.trim();
    if (query.length < 2) {
      return apiError(400, '질문은 2자 이상 입력해 주세요.');
    }
    if (query.length > MAX_QUERY_LENGTH) {
      return apiError(400, `질문은 ${MAX_QUERY_LENGTH.toLocaleString('en-US')}자 이하로 입력해 주세요.`);
    }

    try {
      // Mac mini 상의 Claude CLI 호출 시도. 탭이 닫히면 request.signal로 CLI를 함께 종료한다.
      const result = await queryClaudeCli(query, { signal: request.signal });
      return NextResponse.json<AiChatResponse>(result);
    } catch (cliError) {
      if (cliError instanceof ClaudeCliError) {
        if (cliError.code === 'BUSY') {
          // 폴백으로 덮지 않는다 — 사용자가 "잠시 후 재시도"라는 행동을 취할 수 있어야 한다.
          return apiError(429, cliError.hint, {
            'Retry-After': String(BUSY_RETRY_AFTER_SEC),
          });
        }
        if (cliError.code === 'ABORTED') {
          // 클라이언트가 이미 떠났다. 폴백 검색을 돌릴 이유가 없고, 응답은 버려진다.
          return apiError(400, cliError.hint);
        }
      }

      let code = 'SPAWN_FAILED';
      // 분류되지 않은 오류의 원문은 절대 클라이언트로 내보내지 않는다 —
      // 경로·환경 정보가 섞여 나올 수 있다(보안 불변식 8). 사유는 서버 로그에만.
      let hint = 'Claude CLI 호출에 실패했습니다. 서버 로그를 확인하세요.';
      let detail: string | undefined;

      if (cliError instanceof ClaudeCliError) {
        code = cliError.code;
        hint = cliError.hint;
        detail = cliError.detail;
      } else {
        detail = cliError instanceof Error ? cliError.stack : String(cliError);
      }

      // 원문(stderr 등)은 서버 로그 전용.
      console.warn(
        `[AI Chat] Claude CLI 호출 실패 (${code}) — 폴백 모드 전환: ${hint}`,
        detail ? `\n  detail: ${detail}` : '',
      );

      // CLI 호출 불가 시 FTS5 검색 인덱스 기반의 폴백 응답 구성
      const ftsResults = search(query);
      const relatedFiles = ftsResults.slice(0, 5).map((r) => ({
        path: r.subpath,
        snippet: r.snippet,
      }));

      let fallbackAnswer = `AI 응답을 받지 못해 문서 검색 결과로 대신합니다.\n사유: ${hint}\n\n입력하신 "${query}"와(과) 연관된 마크다운 파일 ${relatedFiles.length}건을 검색했습니다.`;
      if (relatedFiles.length > 0) {
        fallbackAnswer += `\n하단의 관련 파일 목록에서 원하는 문서를 선택하여 읽거나 편집하실 수 있습니다.`;
      } else {
        fallbackAnswer += `\n해당 키워드가 포함된 문서를 찾지 못했습니다. 다른 검색어로 시도해 보세요.`;
      }

      return NextResponse.json<AiChatResponse>({
        answer: fallbackAnswer,
        relatedFiles,
        isFallback: true,
        fallbackCode: code,
        fallbackHint: hint,
      });
    }
  } catch (error) {
    return internalError('AI Chat', error);
  }
}
