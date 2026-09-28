// 이미 게시된 글에 "함께 보면 좋은 글"(관련글) 블록을 소급 적용한다.
//
// 각 글마다 같은 카테고리의 다른 발행글 중 골고루 분배로 최대 3개를 골라
// 본문 끝에 링크 블록을 추가하고 수정 발행한다. (공개글을 건드리므로 신중하게)
//
// 사용법:
//   npx tsx --env-file=.env.local scripts/backfill-related-posts.ts --limit 1 --dry-run --headed
//     → 글 1개만, 발행 직전에 멈춰 화면으로 확인(실제 수정 ❌)
//   npx tsx --env-file=.env.local scripts/backfill-related-posts.ts --limit 2
//     → 글 2개에 실제 적용
//   npx tsx --env-file=.env.local scripts/backfill-related-posts.ts
//     → 게시된 전체 글에 적용
//
// 옵션:
//   --limit N    적용할 글 수 (기본: 전체)
//   --dry-run    '발행' 버튼 직전에 멈춤(실제 수정 안 함)
//   --headed     브라우저 화면 표시
//   --draft N    특정 draft.id만 (테스트용)

import "./_account-arg";
import { withNaverCliLock } from "./_naver-cli-lock";
import { db } from "../src/lib/db";
import { requireBlogId } from "../src/lib/blog-identity";
import { recordRelatedLinkUsage, selectRelatedPosts } from "../src/lib/related-posts";
import { appendToExistingPost } from "../src/lib/naver-publisher";
import { ensureNaverSession } from "../src/lib/ensure-naver-session";


interface PublishedRow {
  scheduleId: number;
  draftId: number;
  category: string;
  title: string;
  url: string;
}

// 게시 완료(예약시각 지남 + url 보유) 글. 오래된 글부터(먼저 쌓인 글에 먼저 적용).
// related_added_at이 이미 있으면(관련글 1회 추가됨) 제외 — 중복 추가 방지의 1차 방어선.
// --force면 플래그를 무시(재적용). --draft 지정 시에도 플래그 무시(단건 디버그).
function fetchPublished(
  limit: number | null,
  onlyDraft: number | null,
  force: boolean
): PublishedRow[] {
  let sql = `SELECT ps.id AS scheduleId, d.id AS draftId, t.category AS category, d.title AS title, ps.naver_post_url AS url
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE ps.status IN ('submitted', 'submitted_unverified')
         AND ps.naver_post_url IS NOT NULL AND ps.naver_post_url <> ''
         AND ps.scheduled_at <= datetime('now')`;
  const args: unknown[] = [];
  if (onlyDraft !== null) {
    sql += ` AND d.id = ?`;
    args.push(onlyDraft);
  } else if (!force) {
    sql += ` AND ps.related_added_at IS NULL`;
  }
  sql += ` ORDER BY ps.scheduled_at ASC`;
  if (limit !== null) {
    sql += ` LIMIT ?`;
    args.push(limit);
  }
  return db().prepare(sql).all(...args) as PublishedRow[];
}

// 관련글 추가 완료 플래그 기록.
function markRelatedAdded(scheduleId: number) {
  db()
    .prepare(`UPDATE publish_schedules SET related_added_at = datetime('now') WHERE id = ?`)
    .run(scheduleId);
}

function extractLogNo(raw: string): string | null {
  return (
    raw.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ??
    raw.match(/[?&]logNo=(\d+)/)?.[1] ??
    null
  );
}

function readArg(name: string): string | null {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] ?? null : null;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const headed = process.argv.includes("--headed");
  const force = process.argv.includes("--force");
  const limit = readArg("--limit") ? Math.max(1, Number(readArg("--limit"))) : null;
  const onlyDraft = readArg("--draft") ? Number(readArg("--draft")) : null;

  const rows = fetchPublished(limit, onlyDraft, force);
  console.log(`대상 게시글 ${rows.length}개 ${dryRun ? "(DRY-RUN — 발행 직전 멈춤)" : "(실제 수정)"}`);

  // 다른 네이버 계정 세션으로 남의 블로그 글을 고치러 들어가지 않게 — 대시보드 작업과 같은 보증.
  if (rows.length > 0) {
    const session = await ensureNaverSession({ onStep: (m) => console.log(`[backfill] ${m}`) });
    if (!session.ok) {
      console.error(`[backfill] ${session.message}`);
      process.exit(1);
    }
  }

  let applied = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const logNo = extractLogNo(row.url);
    const tag = `[${i + 1}/${rows.length}] ${row.title}`;
    if (!logNo) {
      console.log(`${tag} — logNo 추출 실패: ${row.url}`);
      failed++;
      continue;
    }

    // 같은 카테고리 관련글 선택(자기 자신 제외, 골고루 분배).
    const picks = selectRelatedPosts(row.category, row.draftId);
    if (picks.length === 0) {
      console.log(`${tag} — 같은 카테고리 후보 없음, 건너뜀`);
      skipped++;
      continue;
    }

    console.log(`${tag} — logNo=${logNo}, 관련글 ${picks.length}개 추가`);
    for (const p of picks) console.log(`    → ${p.title} (${p.url})`);

    const result = await appendToExistingPost({
      blogId: requireBlogId(),
      logNo,
      appendUrls: picks.map((p) => p.url),
      headed,
      stopBeforeFinalSubmit: dryRun,
      onStep: (s) => console.log(`      · ${s}`),
    });

    if (!result.ok) {
      console.log(`    ✗ 실패: ${result.error} (lastStep=${result.lastStep})`);
      failed++;
      continue;
    }
    if (result.skipped) {
      console.log(`    - 이미 관련글 있음, 건너뜀`);
      skipped++;
      continue;
    }
    if (!dryRun) {
      // 실제 발행됐을 때만 분배 카운트 갱신 + 관련글 추가 플래그 기록(중복 방지).
      recordRelatedLinkUsage(picks.map((p) => p.draftId));
      markRelatedAdded(row.scheduleId);
    }
    console.log(`    ✓ ${dryRun ? "발행 직전까지 정상(미적용)" : "수정 완료"}`);
    applied++;

    // 글 사이 텀(과도한 연속 수정 회피).
    if (i < rows.length - 1) await new Promise((r) => setTimeout(r, 3000));
  }

  console.log(`\n완료 — 적용 ${applied} / 건너뜀 ${skipped} / 실패 ${failed}`);
}

withNaverCliLock("backfill-related-posts", "터미널 관련글 소급 수정", main).catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
