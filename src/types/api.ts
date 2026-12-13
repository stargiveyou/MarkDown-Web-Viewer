/**
 * Canonical API 계약 — 프론트엔드와 백엔드의 **유일한** 타입 정의처.
 *
 * 규칙:
 * - 프론트/백엔드는 요청·응답 타입을 로컬에서 중복 정의하지 않고 이 모듈에서 import한다.
 * - 계약 변경은 코드보다 `docs/agent-work/contract-stage-<N>.md`를 먼저 갱신하고
 *   tech-lead 승인을 받은 뒤 이 파일에 반영한다.
 *
 * 근거: CLAUDE.md "API 계약(Canonical)" / docs/setting/AGENT_PROMPTS.md [SHARED CONTEXT]
 */

// ---------------------------------------------------------------------------
// 공통
// ---------------------------------------------------------------------------

/** 파일 목록 정렬 키. 기본값은 `mtime`(수정일 내림차순). */
export type SortKey = 'mtime' | 'name' | 'size' | 'ctime';

/** 공유 대상 채널. 카카오는 채택하지 않음 (ADR-004). */
export type ShareTarget = 'discord' | 'slack';

/**
 * GridView 카드 종류.
 *
 * `pdf`는 `other`에서 분리된 종류다 — 전용 뷰어(`/workspace/pdf`)로 열리고
 * 카드 아이콘도 다르므로, 프론트가 확장자를 다시 들여다보지 않도록 서버가 구분해 준다.
 */
export type EntryType = 'folder' | 'markdown' | 'image' | 'pdf' | 'other';

/**
 * 에러 응답 바디. 서버 내부 정보(스택트레이스·절대경로)를 절대 담지 않는다.
 * 보안 불변식 8.
 */
export interface ApiError {
  /** HTTP 상태 코드와 동일한 값. */
  code: ApiErrorCode;
  /** 사용자에게 노출 가능한 메시지. */
  message: string;
}

/**
 * 계약상 사용하는 상태 코드 전체 집합. 이 외의 코드는 반환하지 않는다.
 *
 * 500과 502를 구분하는 이유: 사용자가 취해야 할 행동이 다르다.
 * 502(webhook 실패)는 재시도가 의미 있지만, 500(서버 내부)은 관리자 확인이 필요하다.
 */
export type ApiErrorCode =
  | 400 // bad request — 경로 검증 실패 포함
  | 401 // unauthenticated — 프론트는 /login 리다이렉트
  | 409 // conflict — baseMtime 불일치
  | 413 // payload too large — UPLOAD_MAX_BYTES 초과
  | 415 // unsupported media type — ALLOWED_EXTENSIONS 위반
  | 429 // rate limited
  | 500 // internal server error — 디스크 쓰기 실패 등. 원인은 서버에만 로깅한다
  | 502; // upstream(webhook) 실패

// ---------------------------------------------------------------------------
// 인증 — POST /api/auth/login, POST /api/auth/logout
// ---------------------------------------------------------------------------

export interface LoginRequest {
  password: string;
}

export interface LoginResponse {
  ok: true;
}

// ---------------------------------------------------------------------------
// 파일 목록 — GET /api/files?path=&sort=&tag=
// ---------------------------------------------------------------------------

export interface FilesQuery {
  /** MARKDOWN_ROOT 기준 상대 경로. 미지정 시 루트. */
  path?: string;
  sort?: SortKey;
  /** frontmatter 태그 필터. */
  tag?: string;
}

export interface FileEntry {
  name: string;
  type: EntryType;
  /** 폴더면 0. */
  size: number;
  /** epoch milliseconds. `baseMtime` 비교의 기준값이기도 하다. */
  mtime: number;
  /** MARKDOWN_ROOT 기준 상대 경로. 절대 경로를 노출하지 않는다. */
  subpath: string;
  /** 폴더 카드에 표시할 하위 파일 수. type === 'folder'일 때만. */
  fileCount?: number;
  /** 카드 이미지. 항상 /api/thumbnail URL이며 원본 경로가 아니다. */
  coverThumbUrl?: string;
  /** 마크다운 카드의 2줄 미리보기. */
  snippet?: string;
  /** frontmatter에서 추출한 태그. */
  tags?: string[];
  /** frontmatter title. 없으면 프론트가 name으로 대체. */
  title?: string;
  /** 폴더 카드에 표시할 최근 수정 파일 요약 (최대 3개). type === 'folder'일 때만. */
  recentFiles?: { name: string; snippet?: string }[];
  /** 새 파일이거나 마지막 읽은 이후 업데이트된 파일이면 true. */
  unread?: boolean;
  /** 삭제 Lock이 걸린 항목이면 true. 폴더·파일 모두에 걸 수 있다. */
  locked?: boolean;
}

export interface FilesResponse {
  /** 현재 위치의 breadcrumb 세그먼트. 예: ['2026-Travel', 'Jeju'] */
  breadcrumb: string[];
  entries: FileEntry[];
}

// ---------------------------------------------------------------------------
// 파일 내용 — GET/PUT /api/file-content
// ---------------------------------------------------------------------------

export interface FileContentResponse {
  content: string;
  /** 저장 시 baseMtime으로 되돌려 보내야 하는 값. */
  mtime: number;
}

export interface SaveFileRequest {
  path: string;
  content: string;
  /** 읽어올 때 받은 mtime. 디스크의 현재 mtime과 다르면 409. */
  baseMtime: number;
}

export interface SaveFileResponse {
  ok: true;
  /** 저장 후 갱신된 mtime. 클라이언트는 이 값으로 baseMtime을 교체한다. */
  mtime: number;
}

/** 409 응답 바디. 프론트는 이 정보로 비파괴적 경고를 띄운다. */
export interface SaveConflictResponse extends ApiError {
  code: 409;
  /** 디스크의 현재 mtime. */
  currentMtime: number;
}

// ---------------------------------------------------------------------------
// 업로드 — POST /api/upload (multipart/form-data)
// ---------------------------------------------------------------------------

/**
 * FormData 필드명. 문자열 리터럴이 프론트·백엔드에서 어긋나지 않도록 상수로 고정한다.
 */
export const UPLOAD_FIELD = {
  file: 'file',
  /** 저장할 대상 폴더 (MARKDOWN_ROOT 기준 상대 경로). */
  targetPath: 'targetPath',
  /** 업로드 주체 표시. 웹 UI만 'web'을 보내고, 미전송은 API 직접 호출로 본다. */
  client: 'client',
} as const;

export interface UploadedFileInfo {
  name: string;
  subpath: string;
  size: number;
  mtime: number;
}

export interface UploadResponse {
  ok: true;
  files: UploadedFileInfo[];
  /** 업로드 완료 Webhook 발화 여부 (실패해도 업로드 자체는 성공). */
  notified: boolean;
}

// ---------------------------------------------------------------------------
// 업로드 이력 — GET /api/upload-log?limit=
// ---------------------------------------------------------------------------

/**
 * 업로드가 들어온 경로.
 * - `web`  웹 UI 업로드
 * - `api`  API 직접 호출(curl 등)
 * - `scan` 이력 기록 이전부터 저장소에 있던 파일 (파일시스템 시각으로 채운 것)
 */
export type UploadSource = 'web' | 'api' | 'scan';

/**
 * 서버에 기록된 업로드 1건. 웹 UI 업로드와 API 직접 호출(curl 등)을 함께 담는다.
 */
export interface UploadHistoryEntry {
  /** 서버 발급 식별자(행 id). */
  id: string;
  name: string;
  /** MARKDOWN_ROOT 기준 상대 경로 */
  subpath: string;
  size: number;
  /** 업로드 시각(epoch ms, 서버 시계) */
  at: number;
  /** 업로드 경로 — [UploadSource] 참고 */
  source: UploadSource;
  /**
   * 문서 제목(frontmatter title 또는 첫 H1). 기간 조회에서만 채운다.
   * 제목이 없거나 파일명과 같으면 생략되므로 호출부는 `name`으로 대체한다.
   */
  title?: string;
}

export interface UploadLogResponse {
  entries: UploadHistoryEntry[];
}

// ---------------------------------------------------------------------------
// 썸네일 — GET /api/thumbnail?path=&w=
// ---------------------------------------------------------------------------

export interface ThumbnailQuery {
  path: string;
  /** 렌더 폭(px). 디스크 캐시 키의 일부. */
  w: number;
}

// ---------------------------------------------------------------------------
// 검색 — GET /api/search?q=
// ---------------------------------------------------------------------------

export interface SearchResult {
  subpath: string;
  title: string;
  /**
   * FTS5 snippet() 결과. 매치 구간이 마크로 감싸여 있으므로
   * 프론트는 이 마커를 파싱해 하이라이트한다(원문 HTML 삽입 금지).
   */
  snippet: string;
  /** BM25 관련도 점수. 낮을수록 관련도가 높다. */
  score: number;
  mtime: number;
  tags?: string[];
  coverThumbUrl?: string;
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
  /** 색인이 아직 구축 중이면 true — 프론트는 안내를 띄운다. */
  indexing?: boolean;
}

/** snippet() 하이라이트 마커. 백엔드와 프론트가 동일 값을 써야 한다. */
export const SNIPPET_MARK = { open: '[[hl]]', close: '[[/hl]]' } as const;

/**
 * 검색 응답 브라우저 캐시 수명(초). 서버는 `Cache-Control: private, max-age=`로 보내고,
 * 프론트는 내용 변경 후 이 시간 안이면 `cache: 'no-cache'`로 우회한다(backlog P2-17).
 */
export const SEARCH_MAX_AGE_SEC = 5;

// ---------------------------------------------------------------------------
// 태그 — GET /api/tags
// ---------------------------------------------------------------------------

export interface TagCount {
  tag: string;
  count: number;
}

export interface TagsResponse {
  tags: TagCount[];
}

/** 태그 응답 브라우저 캐시 수명(초). `SEARCH_MAX_AGE_SEC`와 같은 방식(backlog P2-17). */
export const TAGS_MAX_AGE_SEC = 30;

// ---------------------------------------------------------------------------
// 파일 버전 — GET /api/file-versions?path=
// ---------------------------------------------------------------------------

export interface FileVersion {
  /** 파일명 (예: report_20260727-143022.md) */
  name: string;
  /** MARKDOWN_ROOT 기준 상대 경로 */
  subpath: string;
  size: number;
  /** epoch milliseconds */
  mtime: number;
}

export interface FileVersionsResponse {
  /** 현재(최신) 파일 */
  current: FileVersion;
  /** 이전 버전 목록 (최신순) */
  versions: FileVersion[];
}

// ---------------------------------------------------------------------------
// 공유·알림 — POST /api/share/notify
// ---------------------------------------------------------------------------

export interface ShareNotifyRequest {
  target: ShareTarget;
  /** MARKDOWN_ROOT 기준 상대 경로. */
  filePath: string;
}

/**
 * 공유 응답. Webhook URL은 서버 전용이므로 어떤 필드에도 포함되지 않는다.
 * 보안 불변식 6.
 */
export interface ShareNotifyResponse {
  ok: true;
  target: ShareTarget;
}

// ---------------------------------------------------------------------------
// 폴더 생성 — POST /api/folder
// ---------------------------------------------------------------------------

export interface CreateFolderRequest {
  /** 부모 폴더의 MARKDOWN_ROOT 기준 상대 경로. 빈 문자열이면 루트. */
  parentPath: string;
  /** 새 폴더 이름 (단일 세그먼트, 경로 구분자 불허). */
  name: string;
}

export interface CreateFolderResponse {
  ok: true;
  /** 생성된 폴더의 MARKDOWN_ROOT 기준 상대 경로. */
  subpath: string;
  name: string;
}

// ---------------------------------------------------------------------------
// 파일/폴더 이동 — POST /api/move
// ---------------------------------------------------------------------------

export interface MoveRequest {
  /** 이동할 원본의 MARKDOWN_ROOT 기준 상대 경로. */
  sourcePath: string;
  /** 이동 대상 부모 폴더의 MARKDOWN_ROOT 기준 상대 경로. 빈 문자열이면 루트. */
  destinationPath: string;
}

export interface MoveResponse {
  ok: true;
  /** 이동 후 새 MARKDOWN_ROOT 기준 상대 경로. */
  newSubpath: string;
  name: string;
}

// ---------------------------------------------------------------------------
// 읽음 표시 — POST /api/mark-read
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 디스크 사용량 — GET /api/disk-usage
// ---------------------------------------------------------------------------

export interface DiskUsageResponse {
  /** 전체 디스크 용량 (bytes). */
  total: number;
  /** 사용 가능 용량 (bytes). */
  free: number;
  /** 사용 중인 용량 (bytes). */
  used: number;
}

// ---------------------------------------------------------------------------
// 읽음 표시 — POST /api/mark-read
// ---------------------------------------------------------------------------

export interface MarkReadRequest {
  /** 읽음 처리할 파일의 MARKDOWN_ROOT 기준 상대 경로. */
  path: string;
}

export interface MarkReadResponse {
  ok: true;
}

// ---------------------------------------------------------------------------
// 파일/폴더 삭제 — DELETE /api/files?path=
// ---------------------------------------------------------------------------

export interface DeleteResponse {
  ok: true;
  /** 삭제된 항목의 MARKDOWN_ROOT 기준 상대 경로. */
  subpath: string;
  name: string;
  /**
   * 휴지통 항목 식별자.
   *
   * 삭제는 하드 삭제가 아니라 `.mdws/trash/` 로의 이동이다. 이 값이 복원 단위다.
   */
  trashId: string;
  /** 휴지통으로 옮긴 시각(epoch ms). */
  trashedAt: number;
}

// ---------------------------------------------------------------------------
// 삭제 Lock — POST /api/lock
// ---------------------------------------------------------------------------

export interface LockRequest {
  /** 잠금을 걸거나 풀 항목의 MARKDOWN_ROOT 기준 상대 경로. */
  path: string;
  /** true면 잠금, false면 해제. */
  locked: boolean;
}

export interface LockResponse {
  ok: true;
  subpath: string;
  /** 요청 처리 후의 잠금 상태. 프론트는 이 값으로 카드 상태를 확정한다. */
  locked: boolean;
}

// ---------------------------------------------------------------------------
// AI Chat — POST /api/ai/chat
// ---------------------------------------------------------------------------

export interface AiChatRequest {
  /** 자연어 질의 문자열. */
  query: string;
}

export interface AiChatResponse {
  /** Claude CLI 또는 폴백엔진의 응답 텍스트. */
  answer: string;
  /** 검색된 연관 파일 목록. */
  relatedFiles: Array<{
    path: string;
    snippet?: string;
  }>;
  /** CLI 호출 불가 시 폴백 모드 여부. */
  isFallback?: boolean;
  /** 폴백 사유 분류(`CLI_NOT_FOUND` | `SPAWN_FAILED` | `TIMEOUT` | `EXIT_ERROR` | `EMPTY_OUTPUT`). */
  fallbackCode?: string;
  /** 사용자에게 노출 가능한 조치 안내. stderr 원문은 담지 않는다. */
  fallbackHint?: string;
}

/** `GET /api/ai/chat` — CLI 연동 상태 진단. 절대경로 등 내부 정보는 담지 않는다. */
export interface AiChatStatusResponse {
  /** `AI_PANEL_ENABLED=true` 여부. */
  enabled: boolean;
  /** 서버가 `claude` 실행 파일을 찾았는지 여부. */
  cliAvailable: boolean;
  /** 조치 안내. 정상이면 `null`. */
  hint: string | null;
}


// ---------------------------------------------------------------------------
// Web Push (PWA 알림) — /api/push/subscribe, /api/push/test
// ---------------------------------------------------------------------------

/** `GET /api/push/subscribe` — 푸시 사용 가능 여부와 구독용 공개키. */
export interface PushConfigResponse {
  /** 서버에 VAPID 3종이 설정돼 있는지. false면 클라이언트는 알림 버튼을 숨긴다. */
  enabled: boolean;
  /** VAPID 공개키(base64url). 공개해도 되는 값이다. 개인키는 어떤 응답에도 없다(불변식 6). */
  publicKey: string | null;
}

/** 브라우저 `PushSubscription.toJSON()` 형태. */
export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** `POST /api/push/subscribe` */
export interface PushSubscribeRequest {
  subscription: PushSubscriptionJson;
}

/** `DELETE /api/push/subscribe` — 이 기기의 구독 해제. */
export interface PushUnsubscribeRequest {
  endpoint: string;
}

/** `POST /api/push/test` — 이 기기에만 테스트 알림을 보낸다. */
export interface PushTestRequest {
  endpoint: string;
}

export interface PushOkResponse {
  ok: true;
}

/**
 * 서비스 워커가 받는 알림 페이로드 (서버 → 푸시 서비스 → `public/sw.js`).
 * 잠금 화면에 보이므로 파일명 수준까지만 담는다.
 */
export interface PushNotificationPayload {
  title: string;
  body: string;
  /** 알림 클릭 시 열 **앱 내부 상대 경로** (`/`로 시작). */
  url: string;
  /** 같은 tag의 알림은 새 알림으로 대체된다. */
  tag?: string;
}

// ---------------------------------------------------------------------------
// 문서 링크 · 그래프 — GET /api/links, GET /api/graph
// ---------------------------------------------------------------------------

/** 문서에서 나가는 링크 1건. 뷰어가 `[[…]]`·상대 `.md` 링크를 실제 문서로 연결할 때 쓴다. */
export interface OutgoingLinkEntry {
  kind: 'wiki' | 'md';
  /** 해석 전 대상 키. 위키링크는 `wikiKey()` 형식, md 링크는 원본 기준 해석 경로. */
  raw: string;
  /** 실제 문서 subpath. 아직 없는 문서면 `null`. */
  resolved: string | null;
  /** `resolved` 문서의 제목 */
  title?: string;
}

/** 이 문서를 가리키는 문서 1건. */
export interface BacklinkEntry {
  source: string;
  title: string;
  /** 링크가 있던 줄 (최대 140자) */
  context: string;
}

/** `GET /api/links?path=` */
export interface LinksResponse {
  path: string;
  /** 색인에 있는 문서인지. false면 아직 색인 전이라 링크가 비어 있을 수 있다. */
  indexed: boolean;
  outgoing: OutgoingLinkEntry[];
  backlinks: BacklinkEntry[];
}

export interface GraphNode {
  /** 문서면 subpath, 아직 없는 문서면 `ghost:<대상>`, 태그면 `tag:<태그>` */
  id: string;
  label: string;
  type: 'doc' | 'ghost' | 'tag';
  /** 연결 수 (노드 크기에 쓴다) */
  degree: number;
}

export interface GraphEdge {
  source: string;
  target: string;
}

/** `GET /api/graph?path=&depth=&tags=` — `path`가 없으면 전체 그래프 */
export interface GraphResponse {
  center?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** 노드 상한을 넘어 연결이 적은 노드를 뺐는지 */
  truncated?: boolean;
}
