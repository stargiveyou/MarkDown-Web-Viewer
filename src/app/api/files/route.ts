/**
 * `GET /api/files` -- 디렉터리 내 폴더/파일 목록을 반환한다.
 *
 * 쿼리:
 *   - `path` (선택, 기본값 "")  : MARKDOWN_ROOT 기준 상대 경로
 *   - `sort` (선택, 기본값 "mtime") : `mtime` | `name` | `size` | `ctime`
 *   - `tag`  (선택)             : frontmatter 태그 필터
 *
 * 보안 불변식 2, 8이 적용된다.
 *
 * 담당: backend-dev / Stage 2
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import matter from 'gray-matter';
import { NextResponse } from 'next/server';

import { apiError, internalError } from '@/lib/api-response';
import {
  buildThumbnailUrl,
  classifyEntry,
  extractSnippet,
  isServableImage,
  isVersionBackup,
} from '@/lib/file-utils';
import {
  PathSafetyError,
  assertRealPathUnderRoot,
  resolveUnderRoot,
  toSubpath,
} from '@/lib/path-safety';
import {
  findLockedDescendant,
  getLockedSubpaths,
  isDeleteLocked,
  removeDeleteLocks,
} from '@/lib/delete-lock';
import { getUnreadSubpaths } from '@/lib/read-tracker';
import { removeDirectoryFromIndex, removeFromIndex } from '@/lib/search-index';
import { moveToTrash } from '@/lib/trash';
import type { DeleteResponse, FileEntry, FilesResponse, SortKey } from '@/types/api';

export const runtime = 'nodejs';

/** 마크다운 본문에서 첫 이미지 참조를 찾는 정규식. */
const MD_IMAGE_RE = /!\[[^\]]*\]\(([^)]+)\)/;

/** 유효한 sort 키 집합. */
const VALID_SORT_KEYS = new Set<SortKey>(['mtime', 'name', 'size', 'ctime']);

/** 폴더 카드 미리보기에 싣는 문서 수. */
const PREVIEW_FILE_MAX = 3;

/** 미리보기 후보로 읽어보는 최대 파일 수 (중복 제목을 건너뛸 여유분 포함). */
const PREVIEW_SCAN_MAX = 8;

/**
 * 카드 메타(frontmatter·요약·첫 이미지)를 뽑을 때 읽는 앞부분 상한 (backlog P2-13).
 *
 * 예전에는 문서 전체를 읽었다. 요약은 첫 두 줄, 제목·태그·cover는 frontmatter라 앞부분만 있으면 되지만,
 * **커버 이미지는 본문 어디든 첫 `![](...)`**를 쓰므로 너무 짧게 자르면 결과가 바뀐다.
 * 그래서 4~8KB가 아니라 64KB로 잡았다 — 보통 문서는 통째로 들어와 결과가 같고,
 * 수 MB짜리 로그·덤프 문서 하나 때문에 목록 응답이 무거워지는 것만 막는다.
 * 트레이드오프: 64KB 뒤에서야 첫 이미지가 나오는 문서는 본문 기반 커버가 사라진다
 * (frontmatter `cover`는 그대로 동작).
 */
const MARKDOWN_HEAD_BYTES = 64 * 1024;

/**
 * 마크다운 파일의 앞 `MARKDOWN_HEAD_BYTES`만 읽어 문자열로 돌려준다.
 * 경계에서 잘린 UTF-8 멀티바이트 문자는 U+FFFD가 되지만, 요약은 앞부분에서 끝나고
 * 잘린 이미지 참조는 정규식에 걸리지 않을 뿐이라 결과에 해가 없다.
 */
async function readMarkdownHead(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(MARKDOWN_HEAD_BYTES);
    let total = 0;
    // read()는 요청보다 적게 돌려줄 수 있어 EOF(0)나 상한까지 반복한다.
    while (total < MARKDOWN_HEAD_BYTES) {
      const { bytesRead } = await handle.read(buffer, total, MARKDOWN_HEAD_BYTES - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    return buffer.toString('utf8', 0, total);
  } finally {
    await handle.close();
  }
}

/**
 * 미리보기 중복 판정용 제목 키.
 *
 * macOS는 파일명·텍스트를 NFD(자모 분리)로 다루는 경로가 있어, 화면에는 똑같이 보이는
 * 한글 제목이 코드포인트 단위로는 다를 수 있다. NFC로 모아준 뒤 공백까지 정규화한다.
 */
function titleKey(title: string): string {
  return title.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 마크다운 본문에서 첫 번째 이미지 참조 경로를 추출한다.
 * 상대 경로는 마크다운 파일의 디렉터리 기준으로 해석한다.
 */
function findFirstImagePath(markdownContent: string, mdDirSubpath: string): string | null {
  const match = MD_IMAGE_RE.exec(markdownContent);
  if (!match) return null;

  let imgRef = match[1];
  // URL(http/https)이면 무시한다 -- 외부 이미지는 썸네일 대상이 아니다.
  if (imgRef.startsWith('http://') || imgRef.startsWith('https://')) return null;

  // 상대 경로를 마크다운 파일이 있는 디렉터리 기준으로 해석한다.
  if (!imgRef.startsWith('/')) {
    imgRef = mdDirSubpath ? `${mdDirSubpath}/${imgRef}` : imgRef;
  }

  // path.posix.normalize로 `./` 및 `../` 를 정리한다.
  imgRef = path.posix.normalize(imgRef);

  return imgRef;
}

export async function GET(request: Request): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const userPath = searchParams.get('path') ?? '';
  const sortKey = (searchParams.get('sort') ?? 'mtime') as SortKey;
  const tagFilter = searchParams.get('tag') ?? undefined;

  // sort 값 검증
  if (!VALID_SORT_KEYS.has(sortKey)) {
    return apiError(400, 'Invalid sort value.');
  }

  try {
    // --- 경로 검증 (보안 불변식 2) ---
    const absoluteDir = resolveUnderRoot(userPath);
    await assertRealPathUnderRoot(absoluteDir);

    // 디렉터리인지 확인
    let dirStat;
    try {
      dirStat = await fs.stat(absoluteDir);
    } catch {
      return apiError(400, 'Path not found.');
    }
    if (!dirStat.isDirectory()) {
      return apiError(400, 'Not a directory.');
    }

    // --- 디렉터리 읽기 ---
    const dirents = await fs.readdir(absoluteDir, { withFileTypes: true });

    // 숨김 파일 + 버전 백업 파일 제외 (.thumbcache, .DS_Store, *_YYYYMMDD-HHmmss.* 등)
    const visibleDirents = dirents.filter(
      (d) => !d.name.startsWith('.') && !isVersionBackup(d.name),
    );

    // --- 각 엔트리 구성 ---
    const entries: FileEntry[] = [];
    // ctime 정렬용: subpath -> birthtimeMs. FileEntry에 ctime 필드는 포함하지 않는다(계약).
    const ctimeMap = new Map<string, number>();

    for (const dirent of visibleDirents) {
      const entryPath = path.join(absoluteDir, dirent.name);

      let stat;
      try {
        stat = await fs.stat(entryPath);
      } catch {
        // stat 실패한 엔트리는 건너뛴다 (깨진 심볼릭 링크 등)
        continue;
      }

      const isDir = stat.isDirectory();
      const type = classifyEntry(dirent.name, isDir);
      const subpath = toSubpath(entryPath);

      const entry: FileEntry = {
        name: dirent.name,
        type,
        size: isDir ? 0 : stat.size,
        mtime: Math.round(stat.mtimeMs),
        subpath,
      };

      // ctime 정렬용 보관. macOS에서 birthtimeMs는 실제 생성일.
      ctimeMap.set(subpath, Math.round(stat.birthtimeMs));

      if (isDir) {
        // 폴더: 숨김 파일을 제외한 직접 하위 항목 수 + 최근 마크다운 요약
        try {
          const children = await fs.readdir(entryPath);
          // 목록과 동일한 가시성 규칙을 적용한다 — 버전 백업(name_YYYYMMDD-HHmmss.ext)을
          // 빼지 않으면 같은 문서의 옛 버전이 미리보기에 중복 표시되고 항목 수도 부풀려진다.
          const visibleChildren = children.filter(
            (c) => !c.startsWith('.') && !isVersionBackup(c),
          );
          entry.fileCount = visibleChildren.length;

          // 최근 수정된 마크다운 파일 최대 3개의 이름+요약 수집
          const mdChildren = visibleChildren.filter(
            (c) => c.endsWith('.md') || c.endsWith('.markdown'),
          );
          if (mdChildren.length > 0) {
            // stat으로 mtime 기준 정렬 후 상위 3개
            const mdStats = await Promise.all(
              mdChildren.map(async (c) => {
                try {
                  const s = await fs.stat(path.join(entryPath, c));
                  return { name: c, mtimeMs: s.mtimeMs };
                } catch {
                  return null;
                }
              }),
            );
            const sorted = mdStats
              .filter((s): s is NonNullable<typeof s> => s !== null)
              .sort((a, b) => b.mtimeMs - a.mtimeMs);

            // 미리보기에는 frontmatter title을 싣기 때문에, 제목이 같은 사본이 여러 개면
            // 화면에는 똑같은 줄이 반복된다. 제목 기준으로 한 번만 싣되,
            // 후보를 더 훑느라 읽기가 늘지 않도록 PREVIEW_SCAN_MAX로 묶는다.
            const recentFiles: { name: string; snippet?: string }[] = [];
            const seenTitles = new Set<string>();
            for (const { name: mdName } of sorted.slice(0, PREVIEW_SCAN_MAX)) {
              if (recentFiles.length >= PREVIEW_FILE_MAX) break;

              const fallbackTitle = mdName.replace(/\.(md|markdown)$/, '');
              let title = fallbackTitle;
              let snippet = '';
              try {
                const raw = await readMarkdownHead(path.join(entryPath, mdName));
                const parsed = matter(raw);
                if (
                  typeof parsed.data.title === 'string' &&
                  parsed.data.title.trim() !== ''
                ) {
                  title = parsed.data.title.trim();
                }
                snippet = extractSnippet(parsed.content, 80);
              } catch {
                // 읽기 실패 시 파일명만으로 표시한다
              }

              const key = titleKey(title);
              if (seenTitles.has(key)) continue;
              seenTitles.add(key);
              recentFiles.push({ name: title, snippet: snippet || undefined });
            }
            if (recentFiles.length > 0) {
              entry.recentFiles = recentFiles;
            }
          }
        } catch {
          entry.fileCount = 0;
        }
      } else if (type === 'markdown') {
        // 마크다운: frontmatter 파싱
        try {
          const raw = await readMarkdownHead(entryPath);
          const parsed = matter(raw);

          if (typeof parsed.data.title === 'string' && parsed.data.title.trim() !== '') {
            entry.title = parsed.data.title.trim();
          }

          if (Array.isArray(parsed.data.tags)) {
            entry.tags = parsed.data.tags
              .filter((t: unknown): t is string => typeof t === 'string')
              .map((t) => t.trim())
              .filter((t) => t.length > 0);
          }

          entry.snippet = extractSnippet(parsed.content);

          // 마크다운 본문에서 첫 이미지를 찾아 coverThumbUrl 생성
          const dirSubpath = toSubpath(absoluteDir);
          const firstImage = findFirstImagePath(parsed.content, dirSubpath);
          if (firstImage && isServableImage(firstImage)) {
            entry.coverThumbUrl = buildThumbnailUrl(firstImage, 400);
          }

          // frontmatter의 cover 필드가 있으면 우선 사용
          if (typeof parsed.data.cover === 'string' && parsed.data.cover.trim() !== '') {
            let coverPath = parsed.data.cover.trim();
            if (!coverPath.startsWith('/') && !coverPath.startsWith('http')) {
              const mdDirSubpath = toSubpath(absoluteDir);
              coverPath = mdDirSubpath ? `${mdDirSubpath}/${coverPath}` : coverPath;
              coverPath = path.posix.normalize(coverPath);
            }
            if (isServableImage(coverPath)) {
              entry.coverThumbUrl = buildThumbnailUrl(coverPath, 400);
            }
          }
        } catch {
          // frontmatter 파싱 실패 시 snippet/title/tags 없이 진행
        }
      } else if (type === 'image' && isServableImage(dirent.name)) {
        // 이미지: 썸네일 URL 생성
        entry.coverThumbUrl = buildThumbnailUrl(subpath, 400);
      }

      entries.push(entry);
    }

    // --- 태그 필터 ---
    let filteredEntries = entries;
    if (tagFilter) {
      filteredEntries = entries.filter(
        (e) => e.type !== 'folder' && e.tags?.includes(tagFilter),
      );
    }

    // --- 정렬: 폴더 먼저, 그 다음 sort 키 기준 ---
    filteredEntries.sort((a, b) => {
      // 폴더를 맨 위로
      const aIsFolder = a.type === 'folder' ? 0 : 1;
      const bIsFolder = b.type === 'folder' ? 0 : 1;
      if (aIsFolder !== bIsFolder) return aIsFolder - bIsFolder;

      // sort 키별 정렬
      switch (sortKey) {
        case 'mtime':
          return b.mtime - a.mtime; // 내림차순 (최신 우선)
        case 'name':
          return a.name.localeCompare(b.name, 'ko'); // 오름차순
        case 'size':
          return b.size - a.size; // 내림차순 (큰 파일 우선)
        case 'ctime': {
          // birthtimeMs를 사용 (macOS는 실제 생성일, Linux는 메타데이터 변경일)
          const aCtime = ctimeMap.get(a.subpath) ?? a.mtime;
          const bCtime = ctimeMap.get(b.subpath) ?? b.mtime;
          return bCtime - aCtime; // 내림차순 (최신 생성 우선)
        }
        default:
          return 0;
      }
    });

    // --- unread 판정 (파일만, 폴더 제외) ---
    const fileEntries = filteredEntries
      .filter((e) => e.type !== 'folder')
      .map((e) => ({ subpath: e.subpath, mtime: e.mtime }));
    const unreadSet = getUnreadSubpaths(fileEntries);
    for (const entry of filteredEntries) {
      if (entry.type !== 'folder' && unreadSet.has(entry.subpath)) {
        entry.unread = true;
      }
    }

    // --- 삭제 Lock 판정 (폴더·파일 모두) ---
    const lockedSet = getLockedSubpaths(filteredEntries.map((e) => e.subpath));
    for (const entry of filteredEntries) {
      if (lockedSet.has(entry.subpath)) {
        entry.locked = true;
      }
    }

    // --- breadcrumb 생성 ---
    const breadcrumb =
      userPath === '' || userPath === '.' || userPath === './'
        ? []
        : userPath.split('/').filter((seg) => seg.length > 0);

    const response: FilesResponse = { breadcrumb, entries: filteredEntries };
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof PathSafetyError) {
      console.error('[files] path rejected:', error.message);
      return apiError(400, 'Invalid path.');
    }
    return internalError('files', error);
  }
}

// ---------------------------------------------------------------------------
// DELETE /api/files?path= — 파일 또는 폴더를 휴지통으로 옮긴다.
//
// 디스크에서 지우지 않는다. `.mdws/trash/` 로 이동시키므로 뷰어·검색·Doc-Index
// 에서는 사라지지만 파일은 남아 있고, 실제 삭제는 `purgeTrashOlderThan()` 을
// 명시적으로 호출할 때만 일어난다. 배경은 `lib/trash.ts` 주석 참고.
// ---------------------------------------------------------------------------

export async function DELETE(request: Request): Promise<NextResponse> {
  const { searchParams } = new URL(request.url);
  const userPath = searchParams.get('path') ?? '';

  if (!userPath || userPath.trim() === '') {
    return apiError(400, 'path is required.');
  }

  try {
    // --- 경로 검증 (보안 불변식 2) ---
    const absolutePath = resolveUnderRoot(userPath);
    await assertRealPathUnderRoot(absolutePath);

    // 존재 확인
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch {
      return apiError(400, 'Path not found.');
    }

    const isDirectory = stat.isDirectory();
    const name = path.basename(absolutePath);
    const subpath = toSubpath(absolutePath);

    // --- 삭제 Lock 검사 (UI 비활성화와 무관하게 서버가 강제한다) ---
    if (isDeleteLocked(subpath)) {
      return apiError(409, `"${name}"에 삭제 Lock이 걸려 있습니다. 잠금을 해제한 뒤 삭제하세요.`);
    }
    if (isDirectory) {
      // 폴더 삭제는 재귀 삭제다 — 하위에 잠긴 항목이 있으면 거부한다.
      const blocker = findLockedDescendant(subpath);
      if (blocker) {
        return apiError(
          409,
          `하위 항목 "${path.posix.basename(blocker)}"에 삭제 Lock이 걸려 있어 폴더를 삭제할 수 없습니다.`,
        );
      }
    }

    // --- 휴지통으로 이동 ---
    // 이동이 실패하면 아래 색인·잠금 정리로 넘어가지 않는다. 파일이 제자리에
    // 남아 있는데 색인에서만 지우면 뷰어에서 보이지 않는 유령 문서가 된다.
    const trashed = await moveToTrash(absolutePath, subpath, isDirectory);

    // --- 검색 색인 정리 (best-effort) ---
    // 색인이 남아도 파일은 이미 옮겨졌으므로 삭제 자체는 성공이다.
    try {
      if (isDirectory) {
        removeDirectoryFromIndex(subpath);
      } else {
        removeFromIndex(subpath);
      }
    } catch (indexError) {
      console.error('[files:delete] index cleanup failed:', indexError);
    }

    // 잠금 기록 정리 (best-effort) — 같은 경로에 새 파일이 생겼을 때
    // 과거 기록 때문에 잠긴 것처럼 보이지 않게 한다.
    try {
      removeDeleteLocks(subpath, isDirectory);
    } catch (lockError) {
      console.error('[files:delete] lock cleanup failed:', lockError);
    }

    const response: DeleteResponse = {
      ok: true,
      subpath,
      name,
      trashId: trashed.id,
      trashedAt: trashed.deletedAt,
    };
    return NextResponse.json(response);
  } catch (error) {
    if (error instanceof PathSafetyError) {
      console.error('[files:delete] path rejected:', error.message);
      return apiError(400, 'Invalid path.');
    }
    return internalError('files:delete', error);
  }
}
