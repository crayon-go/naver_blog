// 발행된 글이 정말 그 카테고리에 들어갔는지 독자 쪽(공개 글 페이지)에서 대조한다 — 2026-12-07.
// 9월 3일부터 석 달 동안 발행기가 위쪽 3개 밖 카테고리를 기본 '생활건강'으로 조용히 올렸는데(466건), 우리 기록은 전부
// '등록 성공'이라 점검에서 보이지 않았다. 내부 기록이 아니라 실제 결과를 본다. 로그인 없이 공개 글만 읽는다.
// 실행: npm run check:categories [-- --days 7]
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { listAccounts, runWithAccount } from "../src/lib/account-context";
import { loadNaverCategoryMap, resolveNaverCategoryNo } from "../src/lib/naver-categories";
import { backfillPostUrls, truncatedTitleMatch } from "../src/lib/post-url-backfill";
import { requireBlogId } from "../src/lib/blog-identity";
import { runWithTrigger } from "../src/lib/run-trigger";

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

const squashTitle = (value: string) => value.replace(/\s+/g, "").replace(/[“”"'‘’]/g, "").toLowerCase().trim();

// 공개 글 목록(로그인 없음) — 제목(정규화) → logNo. 최근 90건이면 점검 범위(며칠)를 덮는다.
async function publicListByTitle(blogId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let page = 1; page <= 3; page++) {
    const res = await fetch(`https://m.blog.naver.com/api/blogs/${blogId}/post-list?categoryNo=0&itemCount=30&page=${page}`, {
      headers: { "User-Agent": UA, Referer: `https://m.blog.naver.com/${blogId}` },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!res?.ok) break;
    const items = ((await res.json().catch(() => ({}))) as { result?: { items?: { logNo: number | string; titleWithInspectMessage?: string }[] } }).result?.items ?? [];
    for (const item of items) if (item.titleWithInspectMessage) out.set(squashTitle(item.titleWithInspectMessage), String(item.logNo));
    if (items.length < 30) break;
  }
  return out;
}

const blogIdByAccount = new Map<string, string>();
function runWithAccountBlogId(account: { key: string }): string {
  return blogIdByAccount.get(account.key) ?? "";
}

async function main() {
  let mismatches = 0;
  let checked = 0;
  let unverified = 0;
  for (const account of listAccounts()) {
    const dbFile = path.join(account.dataDir, "studio.db");
    if (!fs.existsSync(dbFile)) continue;
    blogIdByAccount.set(account.key, await runWithAccount(account, async () => requireBlogId()));
    // 예약 발행 글은 주소가 비어 있다 — 먼저 공개 목록으로 채운다. 12-09까지는 주소 없는 글을 조용히 건너뛰어
    // 최근 2일 발행 글의 절반(23/40)을 대조하지 못했다. 못 채우면 그 수를 그대로 보고한다.
    const backfillNote = await runWithAccount(account, () =>
      runWithTrigger("cli", () => backfillPostUrls({ publishedOnly: true }))
    ).then(
      (r) => (r.unmatched ? ` · 목록에서 못 찾은 글 ${r.unmatched}` : ""),
      (e) => ` · 주소 저장은 다음에(${e instanceof Error ? e.message.slice(0, 40) : e}) — 공개 목록으로 대조`
    );
    const db = new Database(dbFile, { readonly: true });
    // scheduled_at은 ISO('…T…Z') 문자열이라 datetime('now')와 문자열로 비교하면 오늘 글이 빠진다 — julianday로 비교.
    const window = `julianday(ps.scheduled_at) >= julianday('now', ?) AND julianday(ps.scheduled_at) <= julianday('now')`;
    const rows = db.prepare(
      `SELECT t.category, d.title, ps.naver_post_url AS url, datetime(ps.scheduled_at, '+9 hours') AS at
       FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id JOIN topics t ON t.id = d.topic_id
       WHERE ps.naver_post_url LIKE 'http%' AND ${window}
       ORDER BY ps.scheduled_at DESC`
    ).all(`-${days} days`) as { category: string; title: string; url: string; at: string }[];
    const missing = db.prepare(
      `SELECT t.category, d.title, datetime(ps.scheduled_at, '+9 hours') AS at
       FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id JOIN topics t ON t.id = d.topic_id
       WHERE ps.status IN ('submitted','submitted_unverified') AND coalesce(ps.naver_post_url,'') NOT LIKE 'http%' AND ${window}`
    ).all(`-${days} days`) as { category: string; title: string; at: string }[];
    db.close();
    // 주소를 못 채웠으면(다른 계정 작업이 네이버 락을 쥐고 있을 때 등) 로그인 없는 공개 목록에서 제목으로 직접 찾는다 — 저장은 안 한다.
    let noUrl = missing.length;
    if (missing.length) {
      const found = await runWithAccount(account, () => publicListByTitle(requireBlogId()));
      for (const row of missing) {
        const key = squashTitle(row.title);
        const logNo = found.get(key) ?? truncatedTitleMatch(key, [...found.entries()]);
        if (!logNo) continue;
        rows.push({ ...row, url: `https://blog.naver.com/${runWithAccountBlogId(account)}/${logNo}` });
        noUrl--;
      }
    }
    const bad: string[] = [];
    let ok = 0;
    let unreadable = 0;
    await runWithAccount(account, async () => {
      for (const row of rows) {
        const want = resolveNaverCategoryNo(row.category);
        const got = await actualCategoryNo(row.url);
        if (got === null) { unreadable++; continue; }
        checked++;
        // 상위 카테고리로 가야 할 글이 그 하위에 있으면 맞음 — 12-13 소담이는 옛 'IT/AI'(62)가 'IT·AI > AI 서비스'로 이름이 바뀌어
        // 그 전에 예약된 글이 하위에 있다.
        const parentOfGot = loadNaverCategoryMap().categories.find((category) => category.categoryNo === got)?.parentCategoryNo;
        if (want.matched && (got === want.categoryNo || parentOfGot === want.categoryNo)) ok++;
        else bad.push(`  ✗ ${row.at.slice(5, 16)} ${row.category.split("::").pop()} → 실제 ${got} | ${row.title.slice(0, 36)}`);
        await new Promise((r) => setTimeout(r, 300));
      }
    });
    mismatches += bad.length;
    console.log(`${account.label}: 최근 ${days}일 공개 글 ${rows.length}건 — 맞음 ${ok} · 틀림 ${bad.length}${unreadable ? ` · 못 읽음 ${unreadable}` : ""}${noUrl ? ` · 주소 없어 대조 못 함 ${noUrl}` : ""}${backfillNote}`);
    if (noUrl || unreadable) unverified += noUrl + unreadable;
    for (const line of bad.slice(0, 15)) console.log(line);
    if (bad.length > 15) console.log(`  … 외 ${bad.length - 15}건`);
  }
  console.log(mismatches ? `\n카테고리가 다른 글 ${mismatches}건` : `\n확인한 ${checked}건 모두 맞는 카테고리`);
  if (unverified) console.log(`⚠ 대조하지 못한 글 ${unverified}건 — '모두 맞음'이 전체를 뜻하지 않음`);
  if (mismatches || unverified) process.exitCode = 1;
}

main().catch((error) => { console.error(error); process.exit(1); });
