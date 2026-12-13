/**
 * Claude CLI 연동 유틸 유닛 테스트.
 *
 * 실제 CLI를 실행하지 않는다 — 경로 해석, 인자 구성, 출력 해석, 실패 분류를 검증하고,
 * 프로세스 수명(타임아웃·취소·동시 실행 상한)은 `node:child_process`의 `spawn`을 가짜로 바꿔 검증한다.
 * (실제 CLI 호출은 Mac mini 환경 의존이라 유닛 테스트 대상이 아니다.)
 *
 * 이 파일이 고정하는 것은 "항상 폴백으로 떨어지던" 실패 원인들이다 —
 * 근거는 docs/valid/backend-ai-panel-validation.md 및 커밋 ba6052a 참조.
 */

import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// better-sqlite3 인덱스와 env 검증을 끌어오지 않도록 대체한다.
vi.mock('./search-index', () => ({ search: () => [] }));
vi.mock('./env', () => ({ getServerEnv: () => ({ MARKDOWN_ROOT: os.tmpdir() }) }));

// 프로세스 수명 테스트용 가짜 spawn. 기본 구현은 테스트마다 지정한다.
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: spawnMock }));

import {
  acquireCliSlot,
  buildCliArgs,
  childEnv,
  ClaudeCliError,
  describeFailure,
  extractAnswer,
  getClaudeCliStatus,
  getInFlightCliCount,
  getTimeoutMs,
  isAiPanelEnabled,
  MAX_CONCURRENT_CLI,
  queryClaudeCli,
  resetClaudeCliCacheForTest,
  resetCliSlotsForTest,
  resolveClaudeCli,
} from './claude-cli';

/** 테스트가 건드리는 env 키. 각 테스트 후 원복한다. */
const TOUCHED_ENV_KEYS = [
  'CLAUDE_CLI_PATH',
  'AI_CLI_TIMEOUT_MS',
  'AI_PANEL_ENABLED',
  'SESSION_SECRET',
  'SESSION_PASSWORD',
  'DISCORD_WEBHOOK_URL',
  'SLACK_WEBHOOK_URL',
] as const;

const originalEnv = new Map<string, string | undefined>();

/** makeFakeCli가 만든 임시 디렉터리. 각 테스트 후 지운다. */
const tempDirs: string[] = [];

beforeEach(() => {
  for (const key of TOUCHED_ENV_KEYS) originalEnv.set(key, process.env[key]);
  resetClaudeCliCacheForTest();
});

afterEach(() => {
  for (const key of TOUCHED_ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  resetClaudeCliCacheForTest();
  resetCliSlotsForTest();
  spawnMock.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 실행 가능한 더미 파일을 만들어 경로를 돌려준다. */
function makeFakeCli(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'claude-cli-test-'));
  tempDirs.push(dir);
  const fake = path.join(dir, 'claude');
  writeFileSync(fake, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return fake;
}

describe('buildCliArgs', () => {
  const PROMPT = '사용자 질문: "보안"\n\n관련 문서 검색 결과 (총 1건):';

  it('--allowed-tools를 `=` 형식 단일 토큰으로 넘긴다', () => {
    // 실측 회귀: `--allowed-tools Read,Glob,Grep "<프롬프트>"` 로 띄어 쓰면
    // variadic 옵션이 프롬프트까지 도구 이름으로 삼켜
    // "Input must be provided either through stdin or as a prompt argument" 로 죽는다.
    const args = buildCliArgs(PROMPT);

    expect(args).toContain('--allowed-tools=Read,Glob,Grep');
    expect(args).not.toContain('--allowed-tools');
    expect(args).not.toContain('Read,Glob,Grep');
  });

  it('프롬프트를 맨 마지막 단일 원소로 둔다', () => {
    const args = buildCliArgs(PROMPT);

    expect(args[args.length - 1]).toBe(PROMPT);
    // 공백·줄바꿈이 있어도 쪼개지지 않아야 한다.
    expect(args.filter((a) => a === PROMPT)).toHaveLength(1);
  });

  it('비인터랙티브 JSON 출력 모드로 실행한다', () => {
    const args = buildCliArgs(PROMPT);

    expect(args).toContain('--print');
    expect(args.indexOf('json')).toBe(args.indexOf('--output-format') + 1);
  });

  it('파일 도구를 작업 디렉터리로 봉쇄한다', () => {
    // 실측(2.1.220): --restricted 가 없으면 --allowed-tools=Read 만으로
    // cwd 바깥 절대경로가 그대로 읽힌다. 이 앱에서 cwd 는 MARKDOWN_ROOT 이고,
    // 봉쇄가 풀리면 서버의 .env.local 까지 읽힌다(보안 불변식 2).
    const args = buildCliArgs(PROMPT);

    expect(args).toContain('--restricted');
    expect(args).toContain('--strict-mcp-config');
  });

  it('쓰기 도구를 허용 목록에 넣지 않는다', () => {
    const joined = buildCliArgs(PROMPT).join(' ');

    for (const writeTool of ['Write', 'Edit', 'Bash', 'NotebookEdit']) {
      expect(joined).not.toContain(writeTool);
    }
  });
});

describe('childEnv', () => {
  it('앱이 소유한 시크릿을 자식 프로세스 env에서 제거한다', () => {
    process.env.SESSION_SECRET = 'super-secret-value';
    process.env.SESSION_PASSWORD = 'scrypt:16384:8:1:salt:hash';
    process.env.DISCORD_WEBHOOK_URL = 'https://discord.com/api/webhooks/secret';
    process.env.SLACK_WEBHOOK_URL = 'https://hooks.slack.com/services/secret';

    const env = childEnv();

    expect(env.SESSION_SECRET).toBeUndefined();
    expect(env.SESSION_PASSWORD).toBeUndefined();
    expect(env.DISCORD_WEBHOOK_URL).toBeUndefined();
    expect(env.SLACK_WEBHOOK_URL).toBeUndefined();

    // 값이 다른 키로 새어나가지도 않아야 한다.
    expect(Object.values(env).join('\n')).not.toContain('super-secret-value');
  });

  it('PATH를 보강하고 비인터랙티브 힌트를 준다', () => {
    const env = childEnv();

    expect(env.TERM).toBe('dumb');
    expect(env.PATH).toBeTruthy();
    // 표준 설치 경로가 덧붙는다.
    expect(env.PATH).toContain(path.join(os.homedir(), '.claude', 'local'));
  });
});

describe('getTimeoutMs', () => {
  it('기본값은 120초다 — 실측상 정상 응답도 30초를 넘긴다', () => {
    delete process.env.AI_CLI_TIMEOUT_MS;
    expect(getTimeoutMs()).toBe(120_000);
  });

  it('허용 최솟값 5000은 그대로 받아들인다(경계)', () => {
    process.env.AI_CLI_TIMEOUT_MS = '5000';
    expect(getTimeoutMs()).toBe(5_000);
  });

  it('환경변수로 상한을 올릴 수 있다', () => {
    process.env.AI_CLI_TIMEOUT_MS = '180000';
    expect(getTimeoutMs()).toBe(180_000);
  });

  it('너무 짧거나 형식이 틀린 값은 무시하고 기본값을 쓴다', () => {
    for (const bad of ['4999', '1000', '0', '-5000', 'abc', '12.5', '']) {
      process.env.AI_CLI_TIMEOUT_MS = bad;
      expect(getTimeoutMs()).toBe(120_000);
    }
  });
});

describe('extractAnswer', () => {
  it('--output-format json 응답에서 result를 꺼낸다', () => {
    const raw = JSON.stringify({ is_error: false, result: '  안녕하세요  ', duration_ms: 1838 });

    expect(extractAnswer(raw)).toEqual({ answer: '안녕하세요', isError: false });
  });

  it('종료 코드가 0이어도 is_error가 true면 실패로 표시한다', () => {
    const raw = JSON.stringify({ is_error: true, result: 'Credit balance too low' });

    expect(extractAnswer(raw)?.isError).toBe(true);
  });

  it('JSON이 아니거나 result가 비면 null을 돌려준다', () => {
    expect(extractAnswer('그냥 텍스트 응답')).toBeNull();
    expect(extractAnswer('')).toBeNull();
    expect(extractAnswer('{ 깨진 json')).toBeNull();
    expect(extractAnswer(JSON.stringify({ is_error: false, result: '   ' }))).toBeNull();
    expect(extractAnswer(JSON.stringify({ is_error: false }))).toBeNull();
  });
});

describe('describeFailure', () => {
  it('CLI 오류 원문을 그대로 노출하지 않는다', () => {
    // 보안 불변식 8 — 절대경로·API 응답 본문이 사용자에게 새면 안 된다.
    const raw = 'Error at /Users/husky/MarkdownDocs/.env.local: invalid token sk-ant-xxx';
    const hint = describeFailure(raw, 1);

    expect(hint).not.toContain('/Users/husky');
    expect(hint).not.toContain('sk-ant-xxx');
  });

  it('인증 실패는 로그인 확인을 안내한다', () => {
    for (const raw of ['Invalid credentials', 'OAuth token expired', 'Unauthorized']) {
      expect(describeFailure(raw, 1)).toContain('로그인');
    }
  });

  it('사용량 한도는 재시도를 안내한다', () => {
    for (const raw of ['Credit balance too low', 'usage limit reached', 'Overloaded']) {
      expect(describeFailure(raw, 1)).toContain('사용량');
    }
  });

  it('분류되지 않으면 종료 코드만 알려준다', () => {
    expect(describeFailure('무언가 알 수 없는 실패', 137)).toContain('exit 137');
    expect(describeFailure('무언가 알 수 없는 실패')).not.toContain('exit');
  });
});

describe('isAiPanelEnabled', () => {
  it('기본값은 off다 — 외부 상태에 의존하는 기능이라 명시적으로 켜야 한다', () => {
    delete process.env.AI_PANEL_ENABLED;
    expect(isAiPanelEnabled()).toBe(false);
  });

  it('true 일 때만 켜진다', () => {
    for (const on of ['true', 'TRUE', ' true ']) {
      process.env.AI_PANEL_ENABLED = on;
      expect(isAiPanelEnabled()).toBe(true);
    }
    for (const off of ['1', 'yes', 'on', 'false', '']) {
      process.env.AI_PANEL_ENABLED = off;
      expect(isAiPanelEnabled()).toBe(false);
    }
  });
});

describe('resolveClaudeCli', () => {
  it('CLAUDE_CLI_PATH가 존재하지 않는 경로면 null을 반환한다', () => {
    process.env.CLAUDE_CLI_PATH = path.join(os.tmpdir(), 'definitely-not-a-real-claude-binary');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(resolveClaudeCli()).toBeNull();
    expect(getClaudeCliStatus().available).toBe(false);
  });

  it('CLAUDE_CLI_PATH가 실제 파일이면 그 경로를 그대로 쓴다', () => {
    const fake = makeFakeCli();
    process.env.CLAUDE_CLI_PATH = fake;

    expect(resolveClaudeCli()).toBe(fake);
    expect(getClaudeCliStatus()).toEqual({ available: true, path: fake });
  });

  it('한 번 해석한 결과를 캐시한다', () => {
    const fake = makeFakeCli();
    process.env.CLAUDE_CLI_PATH = fake;
    expect(resolveClaudeCli()).toBe(fake);

    // 캐시를 비우지 않은 채 env만 바꿔도 이전 결과가 유지되어야 한다.
    process.env.CLAUDE_CLI_PATH = path.join(path.dirname(fake), 'other');
    expect(resolveClaudeCli()).toBe(fake);
  });
});

describe('queryClaudeCli', () => {
  it('기능이 꺼져 있으면 CLI를 실행하지 않고 DISABLED로 떨어진다', async () => {
    delete process.env.AI_PANEL_ENABLED;

    await expect(queryClaudeCli('테스트 질문')).rejects.toMatchObject({
      name: 'ClaudeCliError',
      code: 'DISABLED',
    });
  });

  it('CLI를 찾지 못하면 CLI_NOT_FOUND로 분류된 오류를 던진다', async () => {
    process.env.AI_PANEL_ENABLED = 'true';
    process.env.CLAUDE_CLI_PATH = path.join(os.tmpdir(), 'definitely-not-a-real-claude-binary');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(queryClaudeCli('테스트 질문')).rejects.toMatchObject({
      name: 'ClaudeCliError',
      code: 'CLI_NOT_FOUND',
    });
  });

  it('빈 질문은 실행 전에 거절한다', async () => {
    await expect(queryClaudeCli('   ')).rejects.toBeInstanceOf(Error);
  });

  it('ClaudeCliError는 stderr 원문을 message가 아니라 detail에만 담는다', () => {
    const err = new ClaudeCliError('EXIT_ERROR', '사용자 안내 문구', '/Users/me/secret/path: boom');

    expect(err.message).not.toContain('/Users/me/secret/path');
    expect(err.detail).toContain('/Users/me/secret/path');
  });
});

// ---------------------------------------------------------------------------
// 프로세스 수명 — spawn을 가짜로 바꿔 검증한다 (backlog P2-34·P2-36, P1-28 in-flight 상한)
// ---------------------------------------------------------------------------

/** `spawn`이 돌려주는 ChildProcess의 최소 대역. */
interface FakeChild extends EventEmitter {
  pid: number | undefined;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
}

/** 실제로 존재할 리 없는 pid — process.kill은 어차피 spy로 막는다. */
const FAKE_PID = 987_654;

function makeFakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = FAKE_PID;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => true);
  return child;
}

const IS_POSIX = process.platform !== 'win32';

/**
 * 종료 신호가 프로세스 트리에 전달됐는지 확인한다.
 * POSIX는 프로세스 그룹(-pid), win32는 직접 자식(child.kill).
 */
function expectTreeSignal(
  killSpy: ReturnType<typeof vi.spyOn>,
  child: FakeChild,
  signal: NodeJS.Signals,
): void {
  if (IS_POSIX) {
    expect(killSpy).toHaveBeenCalledWith(-FAKE_PID, signal);
  } else {
    expect(child.kill).toHaveBeenCalledWith(signal);
  }
}

describe('queryClaudeCli — 프로세스 수명', () => {
  let killSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env.AI_PANEL_ENABLED = 'true';
    process.env.CLAUDE_CLI_PATH = makeFakeCli();
    // ⚠️ 가짜 pid로 실제 프로세스 그룹에 신호를 보내지 않도록 반드시 막는다.
    killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
  });

  it('stdin을 닫고(ignore) stdout/stderr만 파이프로 열며 셸을 쓰지 않는다', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    const pending = queryClaudeCli('보안 정책');
    child.stdout.emit('data', Buffer.from(JSON.stringify({ result: '답변', is_error: false })));
    child.emit('close', 0);

    await expect(pending).resolves.toMatchObject({ answer: '답변' });

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [, args, options] = spawnMock.mock.calls[0];
    expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
    expect(options.shell).toBe(false);
    expect(options.cwd).toBe(os.tmpdir());
    // 손자 프로세스까지 정리하려면 POSIX에서 그룹 리더로 띄워야 한다.
    expect(options.detached).toBe(IS_POSIX);
    expect(options.env.SESSION_SECRET).toBeUndefined();
    expect(args).toContain('--restricted');
  });

  it('종료 코드 0이어도 is_error:true면 EXIT_ERROR로 분류하고 원문을 hint에 싣지 않는다', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    const pending = queryClaudeCli('테스트 질문');
    child.stdout.emit('data', JSON.stringify({ result: 'x', is_error: true }));
    child.emit('close', 0);

    const err = await pending.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClaudeCliError);
    expect(err).toMatchObject({ code: 'EXIT_ERROR' });
    expect((err as ClaudeCliError).detail).toContain('x');
  });

  it('close가 오지 않으면 TIMEOUT으로 끝내고 프로세스 트리를 SIGTERM → SIGKILL로 정리한다', async () => {
    vi.useFakeTimers();
    process.env.AI_CLI_TIMEOUT_MS = '5000';
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    const pending = queryClaudeCli('테스트 질문');
    const assertion = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });

    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    expectTreeSignal(killSpy, child, 'SIGTERM');

    // SIGTERM을 무시하면 유예 후 SIGKILL.
    await vi.advanceTimersByTimeAsync(2_000);
    expectTreeSignal(killSpy, child, 'SIGKILL');

    // 프로세스가 실제로 끝날 때까지 슬롯은 반납되지 않는다.
    expect(getInFlightCliCount()).toBe(1);
    child.emit('close', null);
    expect(getInFlightCliCount()).toBe(0);
  });

  it('SIGTERM으로 이미 종료됐으면 SIGKILL로 올리지 않는다', async () => {
    vi.useFakeTimers();
    process.env.AI_CLI_TIMEOUT_MS = '5000';
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);

    const pending = queryClaudeCli('테스트 질문');
    const assertion = expect(pending).rejects.toMatchObject({ code: 'TIMEOUT' });
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;

    child.signalCode = 'SIGTERM';
    child.emit('close', null);
    await vi.advanceTimersByTimeAsync(2_000);

    const allSignals = [...killSpy.mock.calls, ...child.kill.mock.calls].map((c) => c.at(-1));
    expect(allSignals).not.toContain('SIGKILL');
  });

  it('요청이 취소되면 프로세스 트리를 종료하고 ABORTED로 끝낸다(늦은 close는 무시)', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    const controller = new AbortController();

    const pending = queryClaudeCli('테스트 질문', { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
    expectTreeSignal(killSpy, child, 'SIGTERM');

    // 취소 후 도착한 출력·close가 두 번째 settle을 일으키지 않는다.
    child.stdout.emit('data', JSON.stringify({ result: '늦은 답변', is_error: false }));
    expect(() => child.emit('close', 0)).not.toThrow();
    expect(getInFlightCliCount()).toBe(0);
  });

  it('이미 취소된 signal이면 CLI를 띄우지 않는다', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      queryClaudeCli('테스트 질문', { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED' });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(getInFlightCliCount()).toBe(0);
  });

  it('정상 종료 후에는 abort 리스너를 떼어 낸다', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    const controller = new AbortController();
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const pending = queryClaudeCli('테스트 질문', { signal: controller.signal });
    child.stdout.emit('data', JSON.stringify({ result: 'ok', is_error: false }));
    child.emit('close', 0);
    await pending;

    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
    // 끝난 뒤의 abort는 아무 프로세스도 건드리지 않는다.
    controller.abort();
    expect(child.kill).not.toHaveBeenCalled();
    expect(killSpy).not.toHaveBeenCalled();
  });

  it(`동시 실행이 ${MAX_CONCURRENT_CLI}개를 넘으면 BUSY로 거절하고 CLI를 띄우지 않는다`, async () => {
    const children = Array.from({ length: MAX_CONCURRENT_CLI }, () => makeFakeChild());
    for (const c of children) spawnMock.mockReturnValueOnce(c);

    const running = children.map(() => queryClaudeCli('테스트 질문'));
    expect(getInFlightCliCount()).toBe(MAX_CONCURRENT_CLI);

    await expect(queryClaudeCli('테스트 질문')).rejects.toMatchObject({ code: 'BUSY' });
    expect(spawnMock).toHaveBeenCalledTimes(MAX_CONCURRENT_CLI);

    for (const c of children) {
      c.stdout.emit('data', JSON.stringify({ result: 'ok', is_error: false }));
      c.emit('close', 0);
    }
    await Promise.all(running);
    expect(getInFlightCliCount()).toBe(0);
  });

  it('프로세스가 뜨지 못하면(ENOENT) SPAWN_FAILED로 분류하고 슬롯을 반납한다', async () => {
    const child = makeFakeChild();
    // 실제 spawn 실패 시 Node는 pid를 채우지 않는다.
    child.pid = undefined;
    spawnMock.mockReturnValue(child);

    const pending = queryClaudeCli('테스트 질문');
    child.emit('error', Object.assign(new Error('spawn /x/claude ENOENT'), { code: 'ENOENT' }));

    const err = (await pending.catch((e: unknown) => e)) as ClaudeCliError;
    expect(err.code).toBe('SPAWN_FAILED');
    expect(err.hint).not.toContain('/x/claude');
    expect(getInFlightCliCount()).toBe(0);
  });

  it('spawn이 동기 throw해도 SPAWN_FAILED로 분류하고 슬롯을 반납한다', async () => {
    spawnMock.mockImplementation(() => {
      throw new TypeError('The argument contains null bytes');
    });

    await expect(queryClaudeCli('테스트 질문')).rejects.toMatchObject({ code: 'SPAWN_FAILED' });
    expect(getInFlightCliCount()).toBe(0);
  });
});

describe('acquireCliSlot', () => {
  it('상한까지만 확보되고, 해제 함수는 여러 번 불러도 한 번만 반영된다', () => {
    const releases = Array.from({ length: MAX_CONCURRENT_CLI }, () => acquireCliSlot());
    expect(releases.every((r) => typeof r === 'function')).toBe(true);
    expect(acquireCliSlot()).toBeNull();

    releases[0]!();
    releases[0]!();
    expect(getInFlightCliCount()).toBe(MAX_CONCURRENT_CLI - 1);
  });
});
