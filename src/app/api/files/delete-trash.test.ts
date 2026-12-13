/**
 * `DELETE /api/files` 라우트 테스트 — 삭제가 휴지통 이동인지 고정한다.
 *
 * 세션 보호(401)는 미들웨어 책임이라 여기서 다루지 않는다(`push-routes.test.ts`와 같은 이유).
 * 여기서 고정하는 계약:
 *   1. 파일 삭제 → 원래 자리에서 사라지고 `.mdws/trash/` 에 남는다
 *   2. 폴더 삭제 → 하위 트리째 보관된다
 *   3. 응답이 복원 단위(`trashId`)를 돌려준다
 *   4. 삭제 Lock 이 걸린 항목은 휴지통으로도 가지 않는다 (409)
 *   5. 휴지통 경로 자체는 삭제 대상이 될 수 없다 (휴지통 안에 휴지통 방지)
 *   6. 이동이 실패하면 파일을 남기고 500 — 색인만 지워진 유령 문서를 만들지 않는다
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetServerEnvCacheForTest } from '@/lib/env';
import { closeLocksDbForTest, setDeleteLock } from '@/lib/delete-lock';
import { closeTrashDbForTest, listTrash, trashDir } from '@/lib/trash';
import { closeDbForTest, waitForBuildForTest } from '@/lib/search-index';
import type { DeleteResponse } from '@/types/api';

import { DELETE } from './route';

let rootPosix = '';
let rootReal = '';
let originalMarkdownRoot: string | undefined;

beforeEach(async () => {
  originalMarkdownRoot = process.env.MARKDOWN_ROOT;

  rootPosix = `/tmp/mdws-delete-test-${randomUUID()}`;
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
  closeLocksDbForTest();
});

afterEach(async () => {
  vi.restoreAllMocks();
  closeTrashDbForTest();
  closeLocksDbForTest();
  // DELETE 라우트가 검색 색인(.mdws/search.db)도 연다. 닫지 않으면 Windows에서 rm이 EBUSY로 실패한다.
  await waitForBuildForTest();
  closeDbForTest();
  if (originalMarkdownRoot === undefined) delete process.env.MARKDOWN_ROOT;
  else process.env.MARKDOWN_ROOT = originalMarkdownRoot;
  resetServerEnvCacheForTest();
  await fs.rm(rootReal, { recursive: true, force: true });
});

async function writeDoc(subpath: string, body: string): Promise<void> {
  const absolute = path.join(rootReal, subpath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, body, 'utf8');
}

function del(subpath: string): Promise<Response> {
  const url = `http://localhost/api/files?path=${encodeURIComponent(subpath)}`;
  return DELETE(new Request(url, { method: 'DELETE' }));
}

describe('DELETE /api/files — 휴지통 이동', () => {
  it('파일을 지우면 디스크에서 사라지지 않고 휴지통에 남는다', async () => {
    const subpath = 'Golf/WorkProcess/2026-10-26/report.md';
    await writeDoc(subpath, '# 잃어버리면 안 되는 문서');

    const response = await del(subpath);
    expect(response.status).toBe(200);

    const body = (await response.json()) as DeleteResponse;
    expect(body.ok).toBe(true);
    expect(body.subpath).toBe(subpath);
    expect(body.name).toBe('report.md');
    expect(body.trashId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{6}$/);

    // 원래 자리: 비어 있다 (= 뷰어에서 사라진다)
    await expect(fs.stat(path.join(rootReal, subpath))).rejects.toThrow();

    // 휴지통: 내용 그대로
    const stored = path.join(trashDir(), body.trashId, 'report.md');
    expect(await fs.readFile(stored, 'utf8')).toBe('# 잃어버리면 안 되는 문서');

    const entries = listTrash();
    expect(entries).toHaveLength(1);
    expect(entries[0].subpath).toBe(subpath);
  });

  it('폴더를 지우면 하위 트리째 보관된다', async () => {
    await writeDoc('Golf/CourseQA/a.md', 'a');
    await writeDoc('Golf/CourseQA/2026-10-19/b.md', 'b');

    const response = await del('Golf/CourseQA');
    expect(response.status).toBe(200);
    const body = (await response.json()) as DeleteResponse;

    await expect(fs.stat(path.join(rootReal, 'Golf/CourseQA'))).rejects.toThrow();

    const stored = path.join(trashDir(), body.trashId, 'CourseQA');
    expect(await fs.readFile(path.join(stored, 'a.md'), 'utf8')).toBe('a');
    expect(await fs.readFile(path.join(stored, '2026-10-19/b.md'), 'utf8')).toBe('b');
  });

  it('삭제 Lock 이 걸린 파일은 휴지통으로도 가지 않는다', async () => {
    const subpath = 'Golf/locked.md';
    await writeDoc(subpath, '잠김');
    setDeleteLock(subpath, true);

    const response = await del(subpath);
    expect(response.status).toBe(409);

    expect(await fs.readFile(path.join(rootReal, subpath), 'utf8')).toBe('잠김');
    expect(listTrash()).toHaveLength(0);
  });

  it('휴지통 경로는 삭제할 수 없다 — 휴지통 안에 휴지통이 생기지 않게', async () => {
    await writeDoc('Golf/a.md', 'a');
    const first = (await (await del('Golf/a.md')).json()) as DeleteResponse;

    const response = await del(`.mdws/trash/${first.trashId}`);
    expect(response.status).toBe(400);

    // 보관본은 그대로다.
    expect(await fs.readFile(path.join(trashDir(), first.trashId, 'a.md'), 'utf8')).toBe('a');
    expect(listTrash()).toHaveLength(1);
  });

  it('이동이 실패하면 파일을 남기고 500 — 색인만 지워진 유령 문서를 만들지 않는다', async () => {
    const subpath = 'Golf/keep.md';
    await writeDoc(subpath, '남아야 한다');

    const searchIndex = await import('@/lib/search-index');
    const removeSpy = vi.spyOn(searchIndex, 'removeFromIndex');
    const trash = await import('@/lib/trash');
    vi.spyOn(trash, 'moveToTrash').mockRejectedValue(new Error('디스크 꽉 찼다'));

    const response = await del(subpath);
    expect(response.status).toBe(500);

    expect(await fs.readFile(path.join(rootReal, subpath), 'utf8')).toBe('남아야 한다');
    expect(removeSpy).not.toHaveBeenCalled();
  });
});
