/**
 * 짧은 응답 캐시의 "변경 직후 우회" 규칙 (backlog P2-17).
 *
 * `/api/search`(5초)·`/api/tags`(30초)는 브라우저 캐시를 허용한다. 대신 저장·업로드 등
 * 변경이 성공한 직후에는 프론트가 `cache: 'no-cache'`로 서버에 다시 물어야 한다.
 * 에디터는 새 창에서 열리므로 변경 시각은 localStorage로 창끼리 공유한다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/ui/toast-bus', () => ({ emitToast: vi.fn() }));

/** 창 간 공유를 흉내 내는 최소 localStorage. */
function installLocalStorage(): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, String(value)),
    },
    location: { pathname: '/workspace', search: '' },
  });
  return store;
}

async function loadFetcher() {
  vi.resetModules();
  return import('./fetcher');
}

describe('cacheModeAfterChange', () => {
  beforeEach(() => {
    installLocalStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('변경 기록이 없으면 기본 캐시 동작(undefined)', async () => {
    const { cacheModeAfterChange } = await loadFetcher();
    expect(cacheModeAfterChange(30, 1_000_000)).toBeUndefined();
  });

  it('변경 후 max-age 안이면 no-cache, 지나면 기본 동작', async () => {
    const { cacheModeAfterChange, markContentChanged } = await loadFetcher();
    markContentChanged(1_000_000);
    expect(cacheModeAfterChange(30, 1_000_000 + 29_999)).toBe('no-cache');
    expect(cacheModeAfterChange(30, 1_000_000 + 30_000)).toBeUndefined();
    expect(cacheModeAfterChange(5, 1_000_000 + 4_000)).toBe('no-cache');
    expect(cacheModeAfterChange(5, 1_000_000 + 6_000)).toBeUndefined();
  });

  it('다른 창(같은 localStorage)에서 기록한 변경도 반영한다', async () => {
    const store = installLocalStorage();
    const { cacheModeAfterChange } = await loadFetcher();
    store.set('mdws:content-changed-at', '2000000');
    expect(cacheModeAfterChange(5, 2_001_000)).toBe('no-cache');
  });

  it('localStorage를 못 쓰면 같은 창 안 기록으로 동작한다', async () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
    });
    const { cacheModeAfterChange, markContentChanged } = await loadFetcher();
    markContentChanged(3_000_000);
    expect(cacheModeAfterChange(30, 3_010_000)).toBe('no-cache');
  });
});

describe('apiFetch가 변경 성공을 기록한다', () => {
  beforeEach(() => {
    installLocalStorage();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubFetch(status: number): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status })),
    );
  }

  it('PUT 성공 → 직후 조회는 no-cache', async () => {
    stubFetch(200);
    const { apiFetch, cacheModeAfterChange } = await loadFetcher();
    await apiFetch('/api/file-content', { method: 'PUT', body: '{}' });
    expect(cacheModeAfterChange(30)).toBe('no-cache');
  });

  it('GET은 변경으로 치지 않는다', async () => {
    stubFetch(200);
    const { apiFetch, cacheModeAfterChange } = await loadFetcher();
    await apiFetch('/api/files');
    expect(cacheModeAfterChange(30)).toBeUndefined();
  });

  it('실패한 변경 요청은 기록하지 않는다', async () => {
    stubFetch(409);
    const { apiFetch, cacheModeAfterChange } = await loadFetcher();
    await expect(apiFetch('/api/file-content', { method: 'PUT', body: '{}' })).rejects.toThrow();
    expect(cacheModeAfterChange(30)).toBeUndefined();
  });
});
