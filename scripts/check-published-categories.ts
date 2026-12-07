// 발행된 글이 정말 그 카테고리에 들어갔는지 독자 쪽(공개 글 페이지)에서 대조한다 — 2026-12-07.
// 9월 3일부터 석 달 동안 발행기가 위쪽 3개 밖 카테고리를 기본 '생활건강'으로 조용히 올렸는데(466건), 우리 기록은 전부
// '등록 성공'이라 점검에서 보이지 않았다. 내부 기록이 아니라 실제 결과를 본다. 로그인 없이 공개 글만 읽는다.
// 실행: npm run check:categories [-- --days 7]
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { listAccounts, runWithAccount } from "../src/lib/account-context";
import { resolveNaverCategoryNo } from "../src/lib/naver-categories";

const daysArg = process.argv.indexOf("--days");
const days = daysArg > 0 ? Math.max(1, Math.min(120, Number(process.argv[daysArg + 1]) || 7)) : 7;
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

function postIds(url: string): [string, string] | null {
  const path = url.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/(\d+)/);
  if (path) return [path[1], path[2]];
  const blogId = url.match(/blogId=([^&]+)/)?.[1];
  const logNo = url.match(/logNo=(\d+)/)?.[1];
  return blogId && logNo ? [blogId, logNo] : null;
}

async function actualCategoryNo(url: string): Promise<number | null> {
  const ids = postIds(url);
  if (!ids) return null;
  const res = await fetch(`https://m.blog.naver.com/PostView.naver?blogId=${ids[0]}&logNo=${ids[1]}`, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!res?.ok) return null;
  const no = (await res.text()).match(/categoryNo["']?\s*[:=]\s*["']?(\d+)/)?.[1];
  return no ? Number(no) : null;
}

async function main() {
  let mismatches = 0;
  let checked = 0;
  for (const account of listAccounts()) {
    const dbFile = path.join(account.dataDir, "studio.db");
    if (!fs.existsSync(dbFile)) continue;
    const db = new Database(dbFile, { readonly: true });
    const rows = db.prepare(
      `SELECT t.category, d.title, ps.naver_post_url AS url, datetime(ps.scheduled_at, '+9 hours') AS at
       FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id JOIN topics t ON t.id = d.topic_id
       WHERE ps.naver_post_url LIKE 'http%' AND ps.scheduled_at >= datetime('now', ?) AND ps.scheduled_at <= datetime('now')
       ORDER BY ps.scheduled_at DESC`
    ).all(`-${days} days`) as { category: string; title: string; url: string; at: string }[];
    db.close();
    const bad: string[] = [];
    let ok = 0;
    let unreadable = 0;
    await runWithAccount(account, async () => {
      for (const row of rows) {
        const want = resolveNaverCategoryNo(row.category);
        const got = await actualCategoryNo(row.url);
        if (got === null) { unreadable++; continue; }
        checked++;
        if (want.matched && got === want.categoryNo) ok++;
        else bad.push(`  ✗ ${row.at.slice(5, 16)} ${row.category.split("::").pop()} → 실제 ${got} | ${row.title.slice(0, 36)}`);
        await new Promise((r) => setTimeout(r, 300));
      }
    });
    mismatches += bad.length;
    console.log(`${account.label}: 최근 ${days}일 공개 글 ${rows.length}건 — 맞음 ${ok} · 틀림 ${bad.length}${unreadable ? ` · 못 읽음 ${unreadable}` : ""}`);
    for (const line of bad.slice(0, 15)) console.log(line);
    if (bad.length > 15) console.log(`  … 외 ${bad.length - 15}건`);
  }
  console.log(mismatches ? `\n카테고리가 다른 글 ${mismatches}건` : `\n확인한 ${checked}건 모두 맞는 카테고리`);
  if (mismatches) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exit(1); });
