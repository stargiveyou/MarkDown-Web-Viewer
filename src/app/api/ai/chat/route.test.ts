/**
 * `/api/ai/chat` 라우트 유닛 테스트.
 *
 * CLI 실행 자체는 `queryClaudeCli`를 대체해 막고, 라우트가 책임지는 것만 검증한다:
 * rate limit(429), 동시 실행 상한(BUSY → 429), 질문 길이 상한(400), `request.signal` 전달,
 * 취소 시 폴백 생략, 응답에 내부 정보가 새지 않는지(보안 불변식 8), GET 응답 형태.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queryMock, searchMock } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  searchMock: vi.fn(() => [] as Array<{ subpath: string; snippet: string }>),
}));

vi.mock('@/lib/search-index', () => ({ search: searchMock }));
vi.mock('@/lib/env', () => ({
  getServerEnv: () => ({ MARKDOWN_ROOT: '/tmp', RATE_LIMIT_MAX: 100, RATE_LIMIT_WINDOW_SEC: 60 }),
}));
// 세션 서명 검증을 끌어오지 않는다 — rate limit 키는 IP 폴백으로 만든다.
vi.mock('@/lib/session', () => ({
  readSessionCookie: () => undefined,
  sessionIdentifier: () => null,
}));
vi.mock('@/lib/claude-cli', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/claude-cli')>()),
  queryClaudeCli: queryMock,
}));

import { ClaudeCliError } from '@/lib/claude-cli';
import { resetRateLimitForTest } from '@/lib/rate-limit';
import type { AiChatStatusResponse, ApiError } from '@/types/api';

import { GET, POST } from './route';

let ipCounter = 0;

/** 테스트마다 다른 IP를 써서 rate limit 버킷이 섞이지 않게 한다. */
function chatRequest(query: unknown, ip = `10.0.0.${++ipCounter}`): Request {
  return new Request('http://localhost/api/ai/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ query }),
  });
}

beforeEach(() => {
  resetRateLimitForTest();
  queryMock.mockResolvedValue({ answer: 'ok', relatedFiles: [] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  queryMock.mockReset();
  searchMock.mockClear();
  vi.restoreAllMocks();
});

describe('POST /api/ai/chat — 입력 검증', () => {
  it('2,000자를 넘는 질문은 CLI를 띄우지 않고 400 ApiError로 거절한다', async () => {
    const res = await POST(chatRequest('가'.repeat(2_001)));

    expect(res.status).toBe(400);
    const body = (await res.json()) as ApiError;
    expect(body.code).toBe(400);
    expect(typeof body.message).toBe('string');
    expect(queryMock).not.toHaveBeenCalled();
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('정확히 2,000자는 허용한다(경계)', async () => {
    const res = await POST(chatRequest('가'.repeat(2_000)));

    expect(res.status).toBe(200);
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('앞뒤 공백은 길이에 세지 않는다', async () => {
    const res = await POST(chatRequest(`   ${'가'.repeat(2_000)}   `));

    expect(res.status).toBe(200);
  });

  it('2자 미만·문자열 아님은 400', async () => {
    expect((await POST(chatRequest('a'))).status).toBe(400);
    expect((await POST(chatRequest(123))).status).toBe(400);
  });
});

describe('POST /api/ai/chat — rate limit (P1-28)', () => {
  it('같은 클라이언트의 분당 11번째 요청은 429 + Retry-After', async () => {
    const ip = '192.0.2.10';
    for (let i = 0; i < 10; i += 1) {
      expect((await POST(chatRequest('질문입니다', ip))).status).toBe(200);
    }

    const res = await POST(chatRequest('질문입니다', ip));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(((await res.json()) as ApiError).code).toBe(429);
    expect(queryMock).toHaveBeenCalledTimes(10);
  });

  it('다른 클라이언트는 예산을 공유하지 않는다', async () => {
    for (let i = 0; i < 10; i += 1) await POST(chatRequest('질문입니다', '192.0.2.20'));

    expect((await POST(chatRequest('질문입니다', '192.0.2.21'))).status).toBe(200);
  });

  it('CLI 동시 실행 상한(BUSY)은 폴백이 아니라 429로 응답하고 내부 정보를 싣지 않는다', async () => {
    queryMock.mockRejectedValue(
      new ClaudeCliError('BUSY', '다른 AI 요청을 처리 중입니다.', '/Users/secret/internal'),
    );

    const res = await POST(chatRequest('질문입니다'));

    expect(res.status).toBe(429);
    expect(res.headers.get('Retry-After')).toBe('10');
    const text = await res.text();
    expect(text).not.toContain('/Users/secret');
    expect(JSON.parse(text)).toEqual({ code: 429, message: '다른 AI 요청을 처리 중입니다.' });
    expect(searchMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/ai/chat — 취소 전파 (P2-34)', () => {
  it('request.signal을 queryClaudeCli에 그대로 넘긴다', async () => {
    const req = chatRequest('질문입니다');
    await POST(req);

    expect(queryMock).toHaveBeenCalledWith('질문입니다', { signal: req.signal });
  });

  it('취소(ABORTED)면 폴백 검색을 돌리지 않는다', async () => {
    queryMock.mockRejectedValue(new ClaudeCliError('ABORTED', '요청이 취소되었습니다.'));

    const res = await POST(chatRequest('질문입니다'));

    expect(res.status).toBe(400);
    expect(searchMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/ai/chat — 폴백', () => {
  it('CLI 실패 시 분류된 hint만 싣고 detail(stderr 원문)은 싣지 않는다', async () => {
    queryMock.mockRejectedValue(
      new ClaudeCliError('EXIT_ERROR', '고정 안내 문구', 'Error at /Users/me/.env.local sk-ant-xxx'),
    );
    searchMock.mockReturnValue([{ subpath: 'a.md', snippet: '<mark>a</mark>' }]);

    const res = await POST(chatRequest('질문입니다'));
    const text = await res.text();

    expect(res.status).toBe(200);
    expect(text).not.toContain('/Users/me');
    expect(text).not.toContain('sk-ant-xxx');
    expect(JSON.parse(text)).toMatchObject({
      isFallback: true,
      fallbackCode: 'EXIT_ERROR',
      fallbackHint: '고정 안내 문구',
      relatedFiles: [{ path: 'a.md' }],
    });
  });

  it('분류되지 않은 오류는 원문 대신 고정 문구로 폴백한다', async () => {
    queryMock.mockRejectedValue(new Error('spawn E2BIG at /Users/me/secret'));

    const text = await (await POST(chatRequest('질문입니다'))).text();

    expect(text).not.toContain('/Users/me');
    expect(JSON.parse(text)).toMatchObject({ isFallback: true, fallbackCode: 'SPAWN_FAILED' });
  });
});

describe('GET /api/ai/chat', () => {
  it('AiChatStatusResponse 형태만 반환하고 실행 파일 경로는 싣지 않는다', async () => {
    const res = await GET();
    const body = (await res.json()) as AiChatStatusResponse;

    expect(Object.keys(body).sort()).toEqual(['cliAvailable', 'enabled', 'hint']);
    expect(typeof body.enabled).toBe('boolean');
    expect(typeof body.cliAvailable).toBe('boolean');
  });
});
