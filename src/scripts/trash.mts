/**
 * 휴지통 CLI — 웹에서 삭제한 항목을 확인·복원·영구삭제한다.
 *
 * 웹 UI에는 휴지통 화면이 없다. 삭제가 더 이상 파일을 지우지 않는다는 것이 이
 * 변경의 핵심이고, 복원은 드물게 일어나는 일이라 우선 CLI로만 열어둔다.
 *
 *   npm run trash -- list
 *   npm run trash -- restore <id>
 *   npm run trash -- purge <days>      # 되돌릴 수 없다
 *
 * `MARKDOWN_ROOT` 등 환경변수는 앱과 같은 `.env.local`에서 읽는다.
 */

import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';

// `server-only` 를 빈 모듈로 바꿔치기한다.
//
// `lib/trash.ts` 는 다른 서버 전용 모듈과 똑같이 `import 'server-only'` 로 시작한다.
// 그 패키지는 Next 런타임 밖에서 불리면 "클라이언트 컴포넌트에서 import 됐다" 며
// 예외를 던지므로, 평범한 node 프로세스인 이 CLI 에서는 그대로 두면 아무것도 못 한다.
// 라이브러리에서 가드를 빼는 대신(앱에서는 그 가드가 맞다) 여기서만 무력화한다.
//
// tsx 는 이 파일을 CJS 로 옮기므로 ESM 로더 훅(`module.register`)이 아니라
// `Module._load` 를 가로채야 실제로 걸린다.
interface ModuleWithLoad {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
}
const moduleInternals = Module as unknown as ModuleWithLoad;
const originalLoad = moduleInternals._load.bind(moduleInternals);
moduleInternals._load = (request, parent, isMain) =>
  request === 'server-only' ? {} : originalLoad(request, parent, isMain);

// .env.local 로드 — 앱은 Next가 주입하지만 이 스크립트는 직접 읽어야 한다.
const envFile = path.join(process.cwd(), '.env.local');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, '');
    if (!(m[1] in process.env)) process.env[m[1]] = value;
  }
}

const { listTrash, restoreFromTrash, purgeTrashOlderThan, trashStats, trashDir } = await import(
  '../lib/trash.ts'
);

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p2 = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

const [command, arg] = process.argv.slice(2);

switch (command) {
  case 'list': {
    const entries = listTrash(500);
    const { count, bytes } = trashStats();
    console.log(`휴지통: ${count}건 · ${fmtBytes(bytes)}  (${trashDir()})\n`);
    if (entries.length === 0) {
      console.log('  비어 있습니다.');
      break;
    }
    for (const e of entries) {
      console.log(
        `  ${e.id}  ${fmtTime(e.deletedAt)}  ${(e.isDirectory ? '[폴더]' : '[파일]').padEnd(6)}` +
          `  ${fmtBytes(e.size).padStart(9)}  ${e.subpath}`,
      );
    }
    console.log(`\n복원: npm run trash -- restore <id>`);
    break;
  }

  case 'restore': {
    if (!arg) {
      console.error('사용법: npm run trash -- restore <id>');
      process.exit(1);
    }
    const target = await restoreFromTrash(arg);
    console.log(`복원 완료: ${target}`);
    console.log('검색 색인은 다음 색인 주기에 반영된다 (즉시 반영: npm run rebuild-index).');
    break;
  }

  case 'purge': {
    const days = Number(arg);
    if (!Number.isFinite(days)) {
      console.error('사용법: npm run trash -- purge <days>   (예: 90)');
      process.exit(1);
    }
    const purged = await purgeTrashOlderThan(days);
    console.log(`${days}일보다 오래된 ${purged}건을 영구 삭제했다.`);
    break;
  }

  default:
    console.error('사용법: npm run trash -- <list | restore <id> | purge <days>>');
    process.exit(1);
}
