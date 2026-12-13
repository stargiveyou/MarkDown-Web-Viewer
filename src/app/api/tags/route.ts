/**
 * `GET /api/tags` -- frontmatter 태그 집계.
 *
 * 응답: `TagsResponse` = `{ tags: TagCount[] }`
 *   - 태그는 개수(count) 내림차순 정렬.
 *   - 색인이 미완성이면 빈 배열을 반환한다(에러가 아님).
 *
 * 보안 불변식 8이 적용된다.
 * 인증은 middleware에서 처리된다.
 *
 * 담당: backend-dev / Stage 3
 */

import { NextResponse } from 'next/server';

import { internalError } from '@/lib/api-response';
import { getAllTags, isIndexing } from '@/lib/search-index';
import { TAGS_MAX_AGE_SEC, type TagsResponse } from '@/types/api';

export const runtime = 'nodejs';

export async function GET(): Promise<NextResponse> {
  try {
    const tags = getAllTags();
    const response: TagsResponse = { tags };
    // backlog P2-17. 세션 보호 응답이라 private. 업로드·이동·삭제 직후에는
    // 프론트가 cache: 'no-cache'로 우회한다(fetcher의 cacheModeAfterChange).
    return NextResponse.json(response, {
      // 기동 직후 색인 구축 중이면 목록이 불완전하므로 캐시하지 않는다.
      headers: {
        'Cache-Control': isIndexing() ? 'no-store' : `private, max-age=${TAGS_MAX_AGE_SEC}`,
      },
    });
  } catch (error) {
    return internalError('tags', error);
  }
}
