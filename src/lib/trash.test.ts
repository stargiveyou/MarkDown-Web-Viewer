/**
 * 휴지통 유닛 테스트.
 *
 * 검증 항목:
 *   1. 파일 이동 — 원래 자리에서 사라지고 보관 경로에 내용이 그대로 남는지
 *   2. 폴더 이동 — 하위 트리와 크기 합계
 *   3. 보관 위치가 `.mdws` 하위인지 (뷰어 비노출의 근거)
 *   4. 복원 — 원래 경로로 돌아오고 기록이 정리되는지
 *   5. 복원 거부 — 같은 경로가 이미 차 있으면 덮지 않는지
 *   6. 영구 삭제 — 기간이 지난 것만 지우는지
 *   7. 같은 초에 두 건을 지워도 id가 충돌하지 않는지
 *
 * MARKDOWN_ROOT 취급은 `delete-lock.test.ts`와 같다 — POSIX 절대 경로를 주고
 * 실제 디스크 경로는 `path.resolve()`로 얻는다.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetServerEnvCacheForTest } from '@/lib/env';
import {
  closeTrashDbForTest,
  getTrashEntry,
  listTrash,
  moveToTrash,
  purgeTrashOlderThan,
  restoreFromTrash,
  trashDir,
  trashStats,
} from '@/lib/trash';

let rootPosix = '';
let rootReal = '';
let originalMarkdownRoot: string | undefined;

beforeEach(async () => {
  originalMarkdownRoot = process.env.MARKDOWN_ROOT;

  rootPosix = `/tmp/mdws-trash-test-${randomUUID()}`;
  rootReal = path.resolve(rootPosix);
  await fs.mkdir(rootReal, { recursive: true });

  process.env.MARKDOWN_ROOT = rootPosix;
  process.env.SESSION_PASSWORD =
    'scrypt:16384:8:1:c2FsdHNhbHRzYWx0c2FsdA==:' + Buffer.alloc(64, 1).toString('base64');
  process.env.SESSION_SECRET = 'a'.repeat(64);
  process.env.UPLOAD_MAX_BYTES = '20971520';
  process.env.ALLOWED_EXTENSIONS = 'md,markdown,png,jpg';
  process.env.RATE_LIMIT_MAX = '120';
  process.env.RATE_LIMIT_WINDOW_SEC = '60';
  resetServerEnvCacheForTest();
  closeTrashDbForTest();
});

afterEach(async () => {
  closeTrashDbForTest();
  if (originalMarkdownRoot === undefined) delete process.env.MARKDOWN_ROOT;
  else process.env.MARKDOWN_ROOT = originalMarkdownRoot;
  resetServerEnvCacheForTest();
  await fs.rm(rootReal, { recursive: true, force: true });
});

/** 루트 하위에 파일을 만들고 절대 경로를 돌려준다. */
async function writeDoc(subpath: string, body: string): Promise<string> {
  const absolute = path.join(rootReal, subpath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, body, 'utf8');
  return absolute;
}

describe('moveToTrash', () => {
  it('파일을 원래 자리에서 치우고 내용을 보관한다', async () => {
    const subpath = 'Golf/WorkProcess/report.md';
    const absolute = await writeDoc(subpath, '# 리포트\n본문');

    const entry = await moveToTrash(absolute, subpath, false);

    await expect(fs.stat(absolute)).rejects.toThrow();
    expect(entry.subpath).toBe(subpath);
    expect(entry.name).toBe('report.md');
    expect(entry.isDirectory).toBe(false);
    expect(entry.size).toBeGreaterThan(0);

    const stored = path.join(trashDir(), entry.id, 'report.md');
    expect(await fs.readFile(stored, 'utf8')).toBe('# 리포트\n본문');
  });

  it('보관 위치가 .mdws 하위다 — 뷰어의 점 접두사 제외 규칙에 걸리는 자리', async () => {
    const absolute = await writeDoc('a.md', 'x');
    const entry = await moveToTrash(absolute, 'a.md', false);

    const relative = path.relative(rootReal, path.join(trashDir(), entry.id));
    expect(relative.split(path.sep)[0]).toBe('.mdws');
  });

  it('폴더를 하위 트리째 옮기고 크기를 합산한다', async () => {
    await writeDoc('Golf/CourseQA/a.md', 'a'.repeat(100));
    await writeDoc('Golf/CourseQA/nested/b.md', 'b'.repeat(200));
    const dirAbsolute = path.join(rootReal, 'Golf/CourseQA');

    const entry = await moveToTrash(dirAbsolute, 'Golf/CourseQA', true);

    await expect(fs.stat(dirAbsolute)).rejects.toThrow();
    expect(entry.isDirectory).toBe(true);
    expect(entry.size).toBe(300);

    const stored = path.join(trashDir(), entry.id, 'CourseQA');
    expect(await fs.readFile(path.join(stored, 'a.md'), 'utf8')).toHaveLength(100);
    expect(await fs.readFile(path.join(stored, 'nested/b.md'), 'utf8')).toHaveLength(200);
  });

  it('같은 초에 두 건을 지워도 id가 충돌하지 않는다', async () => {
    const first = await writeDoc('x/a.md', 'a');
    const second = await writeDoc('y/a.md', 'b');

    const e1 = await moveToTrash(first, 'x/a.md', false);
    const e2 = await moveToTrash(second, 'y/a.md', false);

    expect(e1.id).not.toBe(e2.id);
    expect(listTrash()).toHaveLength(2);
    expect(await fs.readFile(path.join(trashDir(), e1.id, 'a.md'), 'utf8')).toBe('a');
    expect(await fs.readFile(path.join(trashDir(), e2.id, 'a.md'), 'utf8')).toBe('b');
  });
});

describe('listTrash / trashStats', () => {
  it('최근 삭제가 먼저 오고 합계를 집계한다', async () => {
    const a = await writeDoc('a.md', 'a'.repeat(10));
    const b = await writeDoc('b.md', 'b'.repeat(20));

    const first = await moveToTrash(a, 'a.md', false);
    const second = await moveToTrash(b, 'b.md', false);

    const ids = listTrash().map((e) => e.id);
    expect(ids[0]).toBe(second.id);
    expect(ids[1]).toBe(first.id);
    expect(trashStats()).toEqual({ count: 2, bytes: 30 });
  });
});

describe('restoreFromTrash', () => {
  it('원래 경로로 되돌리고 기록을 지운다', async () => {
    const subpath = 'Golf/WorkProcess/2026-10-26/lost.md';
    const absolute = await writeDoc(subpath, '복구 대상');
    const entry = await moveToTrash(absolute, subpath, false);

    const restored = await restoreFromTrash(entry.id);

    expect(restored).toBe(path.join(rootReal, subpath));
    expect(await fs.readFile(restored, 'utf8')).toBe('복구 대상');
    expect(getTrashEntry(entry.id)).toBeNull();
    await expect(fs.stat(path.join(trashDir(), entry.id))).rejects.toThrow();
  });

  it('중간 폴더가 사라졌어도 다시 만들어 복원한다', async () => {
    const subpath = 'Golf/deep/deeper/doc.md';
    const absolute = await writeDoc(subpath, '내용');
    const entry = await moveToTrash(absolute, subpath, false);
    await fs.rm(path.join(rootReal, 'Golf'), { recursive: true, force: true });

    const restored = await restoreFromTrash(entry.id);

    expect(await fs.readFile(restored, 'utf8')).toBe('내용');
  });

  it('같은 경로가 이미 차 있으면 덮지 않고 거부한다', async () => {
    const subpath = 'Golf/a.md';
    const absolute = await writeDoc(subpath, '옛 내용');
    const entry = await moveToTrash(absolute, subpath, false);

    // 삭제 후 같은 이름으로 새 문서를 썼다.
    await writeDoc(subpath, '새 내용');

    await expect(restoreFromTrash(entry.id)).rejects.toThrow(/이미 같은 경로/);
    expect(await fs.readFile(path.join(rootReal, subpath), 'utf8')).toBe('새 내용');
    expect(getTrashEntry(entry.id)).not.toBeNull();
  });

  it('없는 id는 거부한다', async () => {
    await expect(restoreFromTrash('없는-id')).rejects.toThrow(/휴지통에 없는/);
  });
});

describe('purgeTrashOlderThan', () => {
  it('기간이 지난 항목만 영구 삭제한다', async () => {
    const oldDoc = await writeDoc('old.md', 'old');
    const newDoc = await writeDoc('new.md', 'new');
    const oldEntry = await moveToTrash(oldDoc, 'old.md', false);
    const newEntry = await moveToTrash(newDoc, 'new.md', false);

    // 한 건만 100일 전으로 돌린다.
    const { default: Database } = await import('better-sqlite3');
    const db = new Database(path.join(rootReal, '.mdws', 'trash.db'));
    db.prepare(`UPDATE trash_entries SET deleted_at = ? WHERE id = ?`).run(
      Date.now() - 100 * 24 * 60 * 60 * 1000,
      oldEntry.id,
    );
    db.close();
    closeTrashDbForTest();

    const purged = await purgeTrashOlderThan(90);

    expect(purged).toBe(1);
    expect(getTrashEntry(oldEntry.id)).toBeNull();
    expect(getTrashEntry(newEntry.id)).not.toBeNull();
    await expect(fs.stat(path.join(trashDir(), oldEntry.id))).rejects.toThrow();
    expect(await fs.readFile(path.join(trashDir(), newEntry.id, 'new.md'), 'utf8')).toBe('new');
  });

  it('음수 보관일은 거부한다 — 전체 삭제로 오작동하지 않게', async () => {
    await expect(purgeTrashOlderThan(-1)).rejects.toThrow(/보관 일수/);
  });
});
