/**
 * 전역 fetch 래퍼 — 클라이언트 전용.
 *
 * **모든** API 호출은 이 래퍼를 경유한다. raw `fetch`를 직접 쓰면
 * 401 리다이렉트와 429 처리가 누락되므로 frontend-validator가 FAIL로 잡는다.
 *
 * - 401 → `/login`으로 리다이렉트 (보안 불변식 1의 클라이언트 측 대응)
 * - 429 → rate limited 토스트
 * - 그 외 에러 → `ApiError`로 정규화해 호출부가 상태 코드로 분기할 수 있게 한다
 *
 * 담당: frontend-dev / Stage 0에서 시그니처 확정, Stage 1에서 구현
 */

import { emitToast } from '@/components/ui/toast-bus';
import type { ApiError, ApiErrorCode } from '@/types/api';

/** 호출부가 `err.code`로 413/415/409 등을 구분할 수 있도록 정규화된 에러. */
export class ApiRequestError extends Error implements ApiError {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.code = code;
  }
}

/** 로그인 페이지 경로. 401 리다이렉트 목적지이자 리다이렉트 루프 차단 기준. */
export const LOGIN_PATH = '/login';

/** 로그인 후 돌아갈 경로를 실어 보내는 쿼리 파라미터명. */
export const NEXT_PARAM = 'next';

/** 계약상 서버가 반환할 수 있는 상태 코드 집합 (`ApiErrorCode`와 일치). */
const CONTRACT_CODES = new Set<number>([400, 401, 409, 413, 415, 429, 500, 502]);

/** 코드별 기본 메시지. 서버가 `ApiError.message`를 주면 그 값이 우선한다. */
const DEFAULT_MESSAGES: Record<ApiErrorCode, string> = {
  400: '요청이 올바르지 않습니다.',
  401: '로그인이 필요합니다.',
  409: '파일이 외부에서 변경되었습니다.',
  413: '파일이 너무 큽니다.',
  415: '허용되지 않는 형식입니다.',
  429: '요청이 너무 잦습니다. 잠시 후 다시 시도해 주세요.',
  500: '서버에서 문제가 발생했습니다. 잠시 후 다시 시도해 주세요.',
  502: '서버에 연결할 수 없습니다.',
};

/**
 * 계약 밖 상태 코드를 `ApiErrorCode`로 접는다.
 * 5xx는 `502`(upstream 실패), 그 외는 `400`으로 취급한다.
 * 네트워크 단절도 502로 통일해 호출부 분기를 단순하게 유지한다.
 */
function normalizeCode(status: number): ApiErrorCode {
  if (CONTRACT_CODES.has(status)) return status as ApiErrorCode;
  if (status >= 500) return 502;
  return 400;
}

/** 서버가 준 메시지를 우선 채택하고, 없으면 코드 기본 메시지를 쓴다. */
function pickMessage(code: ApiErrorCode, raw: unknown): string {
  if (raw && typeof raw === 'object') {
    const message = (raw as Partial<ApiError>).message;
    if (typeof message === 'string' && message.trim().length > 0) return message.trim();
  }
  return DEFAULT_MESSAGES[code];
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // JSON이 아닌 에러 바디(HTML 등)는 무시하고 기본 메시지를 쓴다.
    return null;
  }
}

/**
 * 401 공통 처리. 현재 경로를 `next`로 실어 `/login`으로 보낸다.
 * 이미 로그인 페이지면 아무것도 하지 않는다(로그인 실패 = 401이므로 루프 방지).
 */
function redirectToLogin(): void {
  if (typeof window === 'undefined') return;
  if (window.location.pathname === LOGIN_PATH) return;

  const back = `${window.location.pathname}${window.location.search}`;
  // 컴포넌트 밖 유틸이라 useRouter를 쓸 수 없고, 세션 만료 시 클라이언트 상태를 버리려고 전체 리로드가 의도된 동작이다.
  // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- 401 시 의도된 하드 내비게이션
  window.location.assign(`${LOGIN_PATH}?${NEXT_PARAM}=${encodeURIComponent(back)}`);
}

/** 상태 코드별 공통 부수효과. 401 리다이렉트, 429 토스트. */
function handleStatusSideEffects(code: ApiErrorCode, message: string, toastOn429: boolean): void {
  if (code === 401) {
    redirectToLogin();
    return;
  }
  if (code === 429 && toastOn429) {
    emitToast({ message, variant: 'error' });
  }
}

// ---------------------------------------------------------------------------
// 짧은 응답 캐시와 내용 변경 직후의 신선도 (backlog P2-17)
// ---------------------------------------------------------------------------

/**
 * 마지막으로 내용을 바꾼 시각을 창끼리 공유하는 localStorage 키.
 * 에디터는 새 창에서 열리므로(같은 origin) 메모리 변수만으로는 워크스페이스 창이 모른다.
 */
const CONTENT_CHANGED_KEY = 'mdws:content-changed-at';

/** localStorage를 못 쓰는 환경(사파리 사생활 보호 모드 등)용 같은 창 안 기록. */
let contentChangedAtInMemory = 0;

/**
 * 저장·업로드·이동·삭제 같은 변경이 성공했음을 기록한다.
 * `apiFetch`(GET/HEAD 외)와 `apiUpload`가 성공 시 자동으로 부른다.
 */
export function markContentChanged(now: number = Date.now()): void {
  contentChangedAtInMemory = now;
  try {
    window.localStorage.setItem(CONTENT_CHANGED_KEY, String(now));
  } catch {
    // 저장소를 못 쓰면 같은 창 안에서만 유효하다.
  }
}

function lastContentChangedAt(): number {
  let stored = 0;
  try {
    stored = Number(window.localStorage.getItem(CONTENT_CHANGED_KEY)) || 0;
  } catch {
    // 무시 — 메모리 기록만 쓴다.
  }
  return Math.max(contentChangedAtInMemory, stored);
}

/**
 * 서버가 `Cache-Control: private, max-age=<maxAgeSec>`로 주는 GET 응답(`/api/search`, `/api/tags`)을
 * 부를 때 쓴다. 최근 `maxAgeSec`초 안에 내용이 바뀌었으면 `'no-cache'`를 돌려줘
 * 브라우저 캐시를 건너뛰고 서버에 다시 묻게 한다. 그 밖에는 `undefined`(기본 캐시 동작).
 *
 * 이렇게 해야 같은 검색어 재입력·페이지 재방문은 캐시로 빨라지면서,
 * 업로드·저장 직후에는 옛 태그·검색 결과가 보이지 않는다.
 */
export function cacheModeAfterChange(
  maxAgeSec: number,
  now: number = Date.now(),
): RequestCache | undefined {
  return now - lastContentChangedAt() < maxAgeSec * 1000 ? 'no-cache' : undefined;
}

function isMutation(init?: RequestInit): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  return method !== 'GET' && method !== 'HEAD';
}

function buildHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (!headers.has('Accept')) headers.set('Accept', 'application/json');

  // 문자열 바디는 JSON으로 간주한다. FormData는 boundary 때문에 절대 지정하지 않는다.
  if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return headers;
}

/**
 * JSON API 호출. 성공 시 파싱된 바디를 반환하고, 실패 시 `ApiRequestError`를 throw한다.
 * 401은 throw 전에 `/login` 리다이렉트를 수행한다.
 */
export async function apiFetch<T>(input: string, init?: RequestInit): Promise<T> {
  let res: Response;

  try {
    res = await fetch(input, {
      credentials: 'same-origin',
      ...init,
      headers: buildHeaders(init),
    });
  } catch (error) {
    // 호출부가 건 AbortController 중단은 네트워크 실패가 아니다.
    // 502로 접어버리면 "서버에 연결할 수 없습니다"가 떠서 원인을 오도하므로 그대로 올린다.
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    // 네트워크 단절·CORS. 서버 내부 정보는 노출하지 않는다.
    throw new ApiRequestError(502, DEFAULT_MESSAGES[502]);
  }

  const text = await res.text();
  const body = parseJson(text);

  if (!res.ok) {
    const code = normalizeCode(res.status);
    const message = pickMessage(code, body);
    handleStatusSideEffects(code, message, true);
    throw new ApiRequestError(code, message);
  }

  // 변경 요청이 성공했으면 짧게 캐시된 검색·태그 응답을 다음 조회에서 건너뛰게 한다.
  // (공유·푸시 구독 같은 비내용 변경도 걸리지만, 결과는 캐시 한 번 우회뿐이라 무해하다.)
  if (isMutation(init)) markContentChanged();

  // 204 등 바디 없는 성공 응답은 undefined로 반환한다(호출부가 void로 받는다).
  return body as T;
}

/**
 * multipart 업로드 전용. 진행률 콜백이 필요해 XHR을 쓰므로 `apiFetch`와 분리한다.
 * 413 / 415 / 429를 그대로 `ApiRequestError`로 올려 UI가 구분해 표시한다.
 *
 * 429는 업로드 UI가 파일별로 인라인 표시하므로 여기서 토스트를 띄우지 않는다(중복 방지).
 */
export function apiUpload<T>(
  input: string,
  form: FormData,
  onProgress?: (ratio: number) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (typeof XMLHttpRequest === 'undefined') {
      reject(new ApiRequestError(502, DEFAULT_MESSAGES[502]));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', input, true);
    xhr.responseType = 'text';
    xhr.setRequestHeader('Accept', 'application/json');
    // Content-Type은 지정하지 않는다 — 브라우저가 multipart boundary를 붙여야 한다.

    if (onProgress) {
      onProgress(0);
      xhr.upload.onprogress = (event: ProgressEvent) => {
        if (!event.lengthComputable || event.total <= 0) return;
        onProgress(Math.min(1, event.loaded / event.total));
      };
    }

    xhr.onload = () => {
      const body = parseJson(xhr.responseText ?? '');

      if (xhr.status >= 200 && xhr.status < 300) {
        markContentChanged();
        onProgress?.(1);
        resolve(body as T);
        return;
      }

      const code = normalizeCode(xhr.status);
      const message = pickMessage(code, body);
      handleStatusSideEffects(code, message, false);
      reject(new ApiRequestError(code, message));
    };

    const failNetwork = () => reject(new ApiRequestError(502, DEFAULT_MESSAGES[502]));
    xhr.onerror = failNetwork;
    xhr.ontimeout = failNetwork;
    xhr.onabort = failNetwork;

    xhr.send(form);
  });
}

/**
 * 바이너리 본문을 받아오는 호출 (PDF 뷰어가 `/api/pdf`에서 원본 바이트를 받을 때 쓴다).
 *
 * `apiFetch`와 분리된 이유는 응답 파싱뿐이다 — 401 리다이렉트·429 토스트·`ApiRequestError`
 * 정규화는 동일하게 거친다. 라이브러리(pdf.js)에 URL을 그대로 넘기면 이 처리가 전부 빠지므로,
 * 바이트는 여기서 받아 넘긴다.
 */
export async function apiBytes(input: string, init?: RequestInit): Promise<ArrayBuffer> {
  let res: Response;

  try {
    res = await fetch(input, {
      credentials: 'same-origin',
      ...init,
      headers: new Headers(init?.headers),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiRequestError(502, DEFAULT_MESSAGES[502]);
  }

  if (!res.ok) {
    const body = parseJson(await res.text());
    const code = normalizeCode(res.status);
    const message = pickMessage(code, body);
    handleStatusSideEffects(code, message, true);
    throw new ApiRequestError(code, message);
  }

  return res.arrayBuffer();
}

/**
 * 파일/폴더 다운로드. 브라우저의 기본 다운로드 UX를 활용한다.
 *
 * 성공 시 `response.blob()` → `URL.createObjectURL` → `<a>` 클릭으로 다운로드를 트리거한다.
 * 에러 시 `ApiRequestError`를 throw한다 (401 리다이렉트, 429 토스트 포함).
 */
export async function apiDownload(url: string, fallbackFilename: string): Promise<void> {
  let res: Response;

  try {
    res = await fetch(url, { credentials: 'same-origin' });
  } catch {
    throw new ApiRequestError(502, DEFAULT_MESSAGES[502]);
  }

  if (!res.ok) {
    const text = await res.text();
    const body = parseJson(text);
    const code = normalizeCode(res.status);
    const message = pickMessage(code, body);
    handleStatusSideEffects(code, message, true);
    throw new ApiRequestError(code, message);
  }

  const blob = await res.blob();

  // Content-Disposition에서 파일명 추출 시도
  const disposition = res.headers.get('Content-Disposition');
  let filename = fallbackFilename;
  if (disposition) {
    const utf8Match = disposition.match(/filename\*=UTF-8''(.+?)(?:;|$)/);
    if (utf8Match) {
      filename = decodeURIComponent(utf8Match[1]);
    } else {
      const asciiMatch = disposition.match(/filename="?(.+?)"?(?:;|$)/);
      if (asciiMatch) filename = asciiMatch[1];
    }
  }

  // 브라우저 다운로드 트리거
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  // 정리
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(objectUrl);
  }, 100);
}

/** 알 수 없는 예외를 호출부에서 다루기 쉬운 `ApiRequestError`로 좁힌다. */
export function toApiRequestError(error: unknown): ApiRequestError {
  if (error instanceof ApiRequestError) return error;
  return new ApiRequestError(502, DEFAULT_MESSAGES[502]);
}
