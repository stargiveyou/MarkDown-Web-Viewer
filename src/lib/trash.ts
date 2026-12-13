/**
 * 휴지통 — 웹에서 삭제한 파일/폴더를 지우지 않고 보관한다.
 *
 * 배경: `DELETE /api/files`는 `fs.rm`으로 즉시 하드 삭제했다. 그래서 웹에서 지운
 * 문서가 로컬 디스크에서도 같이 사라졌고, 이 머신에는 Time Machine·APFS 스냅샷·git
 * 어느 것도 없어 복구 경로가 전혀 없었다(2026-10-26 Vx-Unity-Golf-Dev 439건 유실).
 * 이제 삭제는 "휴지통으로 이동"이고, 실제 삭제는 `purgeTrashOlderThan()`을
 * 명시적으로 호출할 때만 일어난다.
 *
 * 보관 위치: `MARKDOWN_ROOT/.mdws/trash/<id>/<원래 파일명>`
 *
 * `.mdws` 하위를 고른 이유가 핵심이다. 뷰어의 모든 트리 순회가 이미 이 경로를
 * 제외한다 — 목록(`api/files`)·다운로드(`api/download`)·검색 색인(`search-index`)은
 * 점(`.`) 접두사를 건너뛰고, 업로드 이력(`upload-history`)은 `SKIP_DIRS`에,
 * Doc-Index 생성기(`jenkins/scripts/doc-index/extract_dates.py`)는 `EXCLUDE_DIRS`에
 * `.mdws`를 두고 있다. 루트에 `.trash`를 새로 만들면 저 생성기는 점 접두사를 보지
 * 않고 이름 집합만 보므로 휴지통 문서가 색인에 되살아난다. 즉 "서버에서만 안 보이게"가
 * 기존 제외 규칙을 한 줄도 고치지 않고 성립하는 자리가 `.mdws` 안이다.
 *
 * 메타데이터는 별도 DB(`.mdws/trash.db`)에 둔다. 원래 경로에는 `/`와 (macOS NFD)
 * 한글이 섞여 있어 폴더명으로 인코딩하면 복원이 깨진다. `locks.db`·`reads.db`와
 * 같은 사이드카 패턴이다.
 */

import 'server-only';

import nodeFs from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import Database from 'better-sqlite3';

import { getServerEnv } from './env';

// ---------------------------------------------------------------------------
// 타입
// ---------------------------------------------------------------------------

/** 휴지통 항목 한 건. */
export interface TrashEntry {
  /** 휴지통 내부 식별자 — 보관 폴더명이기도 하다. */
  id: string;
  /** 삭제 당시의 MARKDOWN_ROOT 기준 상대 경로(복원 목표). */
  subpath: string;
  /** 표시용 이름(경로의 마지막 조각). */
  name: string;
  /** 폴더였는지. */
  isDirectory: boolean;
  /** 바이트 크기. 폴더는 하위 전체 합. */
  size: number;
  /** 삭제 시각(epoch ms). */
  deletedAt: number;
}

// ---------------------------------------------------------------------------
// 모듈 상태
// ---------------------------------------------------------------------------

let db: Database.Database | null = null;

// ---------------------------------------------------------------------------
// 경로
// ---------------------------------------------------------------------------

function getRoot(): string {
  return path.resolve(getServerEnv().MARKDOWN_ROOT);
}

/** 휴지통 보관 디렉터리. */
export function trashDir(): string {
  return path.join(getRoot(), '.mdws', 'trash');
}

function trashDbPath(): string {
  return path.join(getRoot(), '.mdws', 'trash.db');
}

// ---------------------------------------------------------------------------
// DB
// ---------------------------------------------------------------------------

function ensureTrashDb(): Database.Database {
  if (db) return db;

  nodeFs.mkdirSync(path.dirname(trashDbPath()), { recursive: true });

  db = new Database(trashDbPath());
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS trash_entries (
      id         TEXT PRIMARY KEY,
      subpath    TEXT NOT NULL,
      name       TEXT NOT NULL,
      is_dir     INTEGER NOT NULL,
      size       INTEGER NOT NULL,
      deleted_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_trash_deleted_at ON trash_entries(deleted_at);
  `);

  return db;
}

interface TrashRow {
  id: string;
  subpath: string;
  name: string;
  is_dir: number;
  size: number;
  deleted_at: number;
}

function toEntry(row: TrashRow): TrashEntry {
  return {
    id: row.id,
    subpath: row.subpath,
    name: row.name,
    isDirectory: row.is_dir === 1,
    size: row.size,
    deletedAt: row.deleted_at,
  };
}

// ---------------------------------------------------------------------------
// 내부 유틸
// ---------------------------------------------------------------------------

/**
 * 보관 폴더명.
 *
 * 앞을 시각으로 두어 `ls`만으로도 사람이 시간순을 읽을 수 있게 하고, 뒤에 난수를
 * 붙여 같은 초에 두 건이 들어와도 충돌하지 않게 한다.
 */
function makeTrashId(now: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}` +
    `-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

/** 파일 하나 또는 폴더 하위 전체의 바이트 합. 실패한 항목은 0으로 센다. */
async function measureSize(absolutePath: string, isDirectory: boolean): Promise<number> {
  if (!isDirectory) {
    try {
      return (await fs.stat(absolutePath)).size;
    } catch {
      return 0;
    }
  }

  let total = 0;
  const stack = [absolutePath];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      // 심볼릭 링크는 따라가지 않는다 — 링크 대상이 루트 밖일 수 있고,
      // 순환 링크면 이 루프가 끝나지 않는다.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(child);
      } else if (entry.isFile()) {
        try {
          total += (await fs.stat(child)).size;
        } catch {
          /* 세는 중 사라졌으면 0으로 둔다 */
        }
      }
    }
  }
  return total;
}

/**
 * 이동. 같은 볼륨이면 `rename`이 원자적이고 즉시 끝난다.
 *
 * `.mdws`는 MARKDOWN_ROOT 안이라 보통 같은 볼륨이지만, 루트 하위에 별도 볼륨이
 * 마운트돼 있으면 `EXDEV`가 난다. 그때만 복사 후 원본을 지운다 — 복사가 끝나기
 * 전에는 원본을 건드리지 않으므로 중간에 실패해도 원본은 남는다.
 */
async function moveAcross(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw error;
  }

  await fs.cp(from, to, { recursive: true, force: true, errorOnExist: false });
  await fs.rm(from, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 공개 API
// ---------------------------------------------------------------------------

/**
 * 항목을 휴지통으로 옮긴다.
 *
 * 성공하면 원래 위치에는 아무것도 남지 않는다(= 뷰어에서 사라진다). 실패하면
 * 예외를 던지며 원본은 그대로다 — 호출부는 이 경우 삭제를 성공으로 보고하면 안 된다.
 *
 * @param absolutePath 검증이 끝난 절대 경로
 * @param subpath      MARKDOWN_ROOT 기준 상대 경로(복원 목표로 기록된다)
 * @param isDirectory  폴더 여부
 */
export async function moveToTrash(
  absolutePath: string,
  subpath: string,
  isDirectory: boolean,
): Promise<TrashEntry> {
  const database = ensureTrashDb();

  const id = makeTrashId(new Date());
  const name = path.basename(subpath) || path.basename(absolutePath);
  const holder = path.join(trashDir(), id);

  // 크기는 옮기기 전에 센다 — 옮긴 뒤에는 경로가 달라지고, 실패 시엔 필요 없다.
  const size = await measureSize(absolutePath, isDirectory);

  await fs.mkdir(holder, { recursive: true });

  try {
    await moveAcross(absolutePath, path.join(holder, name));
  } catch (error) {
    // 빈 보관 폴더를 남기지 않는다. 지우기 실패는 무시한다 — 알려야 할 건 원래 예외다.
    await fs.rm(holder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  const deletedAt = Date.now();
  database
    .prepare(
      `INSERT INTO trash_entries (id, subpath, name, is_dir, size, deleted_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, subpath, name, isDirectory ? 1 : 0, size, deletedAt);

  return { id, subpath, name, isDirectory, size, deletedAt };
}

/** 휴지통 목록. 최근 삭제가 먼저 온다. */
export function listTrash(limit = 200): TrashEntry[] {
  const rows = ensureTrashDb()
    .prepare(
      `SELECT id, subpath, name, is_dir, size, deleted_at
         FROM trash_entries
        ORDER BY deleted_at DESC
        LIMIT ?`,
    )
    .all(limit) as TrashRow[];
  return rows.map(toEntry);
}

/** 휴지통 항목 한 건. 없으면 null. */
export function getTrashEntry(id: string): TrashEntry | null {
  const row = ensureTrashDb()
    .prepare(
      `SELECT id, subpath, name, is_dir, size, deleted_at
         FROM trash_entries WHERE id = ?`,
    )
    .get(id) as TrashRow | undefined;
  return row ? toEntry(row) : null;
}

/** 휴지통 전체 용량(바이트)과 건수. */
export function trashStats(): { count: number; bytes: number } {
  const row = ensureTrashDb()
    .prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM trash_entries`)
    .get() as { count: number; bytes: number };
  return { count: row.count, bytes: row.bytes };
}

/**
 * 원래 자리로 복원한다.
 *
 * 같은 경로에 이미 뭔가 있으면 덮지 않고 거부한다 — 삭제 후 같은 이름으로 새로
 * 쓴 문서를 복원이 날리는 쪽이, 복원이 한 번 실패하는 쪽보다 나쁘다.
 *
 * @returns 복원된 절대 경로
 */
export async function restoreFromTrash(id: string): Promise<string> {
  const database = ensureTrashDb();
  const entry = getTrashEntry(id);
  if (!entry) {
    throw new Error(`휴지통에 없는 항목입니다: ${id}`);
  }

  const stored = path.join(trashDir(), entry.id, entry.name);
  try {
    await fs.stat(stored);
  } catch {
    throw new Error(`보관 파일이 사라졌습니다: ${stored}`);
  }

  const target = path.join(getRoot(), entry.subpath);
  let occupied = true;
  try {
    await fs.stat(target);
  } catch {
    occupied = false;
  }
  if (occupied) {
    throw new Error(`이미 같은 경로에 항목이 있습니다: ${entry.subpath}`);
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  await moveAcross(stored, target);

  // 보관 폴더(이제 비었다)와 기록을 정리한다.
  await fs.rm(path.join(trashDir(), entry.id), { recursive: true, force: true }).catch(() => {});
  database.prepare(`DELETE FROM trash_entries WHERE id = ?`).run(entry.id);

  return target;
}

/**
 * 보관 기간이 지난 항목을 **실제로** 지운다.
 *
 * 자동으로 불리지 않는다. 호출하는 쪽이 있어야 지워진다 — 이 모듈을 만든 이유가
 * "사용자 손을 거치지 않은 삭제"였으므로, 되돌릴 수 없는 삭제는 명시적 호출로만 둔다.
 *
 * @param days 이보다 오래된 항목을 지운다
 * @returns 지운 건수
 */
export async function purgeTrashOlderThan(days: number): Promise<number> {
  if (!Number.isFinite(days) || days < 0) {
    throw new Error(`보관 일수가 올바르지 않습니다: ${days}`);
  }

  const database = ensureTrashDb();
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const rows = database
    .prepare(`SELECT id FROM trash_entries WHERE deleted_at < ?`)
    .all(cutoff) as Array<{ id: string }>;

  let purged = 0;
  for (const { id } of rows) {
    // 디스크를 먼저 지우고 기록을 지운다. 순서가 반대면 기록만 사라지고 용량이
    // 남아 아무도 모르는 쓰레기가 된다.
    await fs.rm(path.join(trashDir(), id), { recursive: true, force: true });
    database.prepare(`DELETE FROM trash_entries WHERE id = ?`).run(id);
    purged += 1;
  }
  return purged;
}

/** 테스트에서 DB 핸들을 닫는다(루트를 바꿔 다시 열기 위해). */
export function closeTrashDbForTest(): void {
  if (db) {
    db.close();
    db = null;
  }
}
