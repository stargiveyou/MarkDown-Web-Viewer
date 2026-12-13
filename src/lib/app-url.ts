/**
 * 요청 헤더로 앱 절대 URL을 만들 때 쓰는 정제 헬퍼 — upload·share/notify 공용.
 *
 * Webhook 메시지에 들어가는 링크는 `x-forwarded-proto` + `host` 헤더로 조립한다(D4-2).
 * 두 헤더 모두 클라이언트(또는 프록시)가 보낸 값이라 그대로 붙이면
 * `javascript:` 스킴이나 `evil.com/phish` 같은 호스트가 알림 링크에 실린다.
 * 그래서 형식이 맞는 값만 통과시키고, 아니면 안전한 기본값으로 대체한다.
 *
 * backlog P1-20(proto), P2-26(host), P2-27(테스트가 로컬 복사본을 검증하던 문제).
 */

/** host 헤더가 없거나 형식이 틀렸을 때 쓰는 기본값. */
export const DEFAULT_APP_HOST = 'localhost:3000';

/** 호스트명 길이 상한(DNS 253 + `:65535`). */
const MAX_HOST_LENGTH = 260;

/**
 * 허용하는 host 형식.
 *   - 호스트명/IPv4: 영숫자·`.`·`-`
 *   - IPv6 리터럴: `[` 16진수·`:`·`.` `]`
 *   - 선택적 `:포트`(1~5자리)
 * 공백·CR/LF·`/`·`@`·`?`·`#` 등은 전부 걸러진다.
 */
const HOST_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

/**
 * `x-forwarded-proto` 헤더를 안전한 값으로 제한한다.
 * 'http' 또는 'https'만 허용하며, 그 외(`javascript:` 등)는 'https'로 대체한다.
 */
export function sanitizeProto(raw: string | null): string {
  const lower = (raw ?? '').toLowerCase().trim();
  if (lower === 'http' || lower === 'https') return lower;
  return 'https';
}

/**
 * `host` 헤더를 `host[:port]` 형식으로 제한한다.
 * 앞뒤 공백은 걷어내고, 그 밖에 형식을 벗어나면 `DEFAULT_APP_HOST`로 대체한다.
 */
export function sanitizeHost(raw: string | null): string {
  const trimmed = (raw ?? '').trim();
  if (trimmed === '' || trimmed.length > MAX_HOST_LENGTH) return DEFAULT_APP_HOST;
  return HOST_RE.test(trimmed) ? trimmed : DEFAULT_APP_HOST;
}

/** 요청 헤더에서 정제된 `proto://host` 원점을 만든다. */
export function appOriginFrom(headers: Headers): string {
  const proto = sanitizeProto(headers.get('x-forwarded-proto'));
  const host = sanitizeHost(headers.get('host'));
  return `${proto}://${host}`;
}
