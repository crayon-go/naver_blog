// 발행 글 성과(공감수·댓글수) DOM probe — 읽기 전용(클릭 금지).
// PC PostView(blog.naver.com)에서 공감수 텍스트와 댓글수 텍스트의 실제 셀렉터를 확정해
// src/lib/post-metrics.ts에 반영하기 위함.
//
// 실행: npx tsx scripts/probe-metrics.ts            (DB의 발행 글에서 자동 선택)
//       npx tsx scripts/probe-metrics.ts <blogId> <logNo>
//
// 주의: page.evaluate 본문에 const fn=()=>{} 같은 명명 함수를 쓰면 tsx 변환이
//       __name 헬퍼를 주입해 ReferenceError가 난다 — 본문은 인라인 표현으로만 작성.
import { chromium, type Frame } from "playwright";
import path from "node:path";
import Database from "better-sqlite3";

const SESSION_PATH = path.join(process.cwd(), ".playwright-session", "naver.json");

// DB에서 발행 완료 글의 naver_post_url 1~2개를 가져온다(인자 미지정 시).
function pickFromDb(): { blogId: string; logNo: string; url: string }[] {
  const db = new Database(path.join(process.cwd(), "data", "studio.db"), { readonly: true });
  const rows = db
    .prepare(
      `SELECT ps.naver_post_url AS url
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'published'
         AND ps.naver_post_url IS NOT NULL AND ps.naver_post_url <> ''
       ORDER BY ps.submitted_at DESC
       LIMIT 2`
    )
    .all() as { url: string }[];
  db.close();
  const out: { blogId: string; logNo: string; url: string }[] = [];
  for (const r of rows) {
    const blogId = r.url.match(/blog\.naver\.com\/([A-Za-z0-9_-]+)\/\d+/)?.[1] ?? r.url.match(/[?&]blogId=([A-Za-z0-9_-]+)/)?.[1];
    const logNo = r.url.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ?? r.url.match(/[?&]logNo=(\d+)/)?.[1];
    if (blogId && logNo) out.push({ blogId, logNo, url: r.url });
  }
  return out;
}

async function probeOne(frame: Frame, label: string) {
  // 공감수·댓글수 후보를 한 번에 덤프.
  // tsx __name 회피: evaluate 본문을 문자열 IIFE로 전달(명명 함수 선언 금지).
  const dump = await frame
    .evaluate(
      `(function () {
        var txt = function (el) { return (el && el.textContent ? el.textContent : "").replace(/\\s+/g, " ").trim(); };
        var dumpSel = function (sel) {
          return Array.prototype.slice.call(document.querySelectorAll(sel), 0, 4).map(txt);
        };
        return {
          // 확정 셀렉터(2026-06-13 probe):
          //  공감수 = a.u_likeit_button .u_likeit_text._count.num (없으면 "0")
          //  댓글수 = em#commentCount (빈 문자열이면 0 — 라벨이 "첫 댓글을 남겨보세요")
          likeCount: dumpSel("a.u_likeit_button .u_likeit_text._count.num"),
          commentCount: dumpSel("em#commentCount"),
          commentLabel: dumpSel("#floating_bottom_comment_label"),
          // 참고: 위젯 통째 확인용
          likeButtonText: dumpSel("a.u_likeit_button"),
          bodyHasLike: (document.body.innerText.match(/공감\\s*\\d+/) || [null])[0]
        };
      })()`
    )
    .catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
  console.log(`\n[${label}] frame=${frame.name() || "(main)"} ${frame.url().slice(0, 70)}`);
  console.log(JSON.stringify(dump, null, 1));
}

async function main() {
  const args = process.argv.slice(2);
  const targets =
    args.length >= 2
      ? [{ blogId: args[0], logNo: args[1], url: `https://blog.naver.com/${args[0]}/${args[1]}` }]
      : pickFromDb();
  if (targets.length === 0) {
    console.log("대상 글 없음 — 발행 완료 글이 DB에 없거나 인자를 지정하세요.");
    return;
  }

  const browser = await chromium.launch({ headless: true, args: ["--disable-blink-features=AutomationControlled"] });
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1440, height: 1100 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });

  try {
    for (const t of targets) {
      const url = `https://blog.naver.com/PostView.naver?blogId=${t.blogId}&logNo=${t.logNo}`;
      console.log("대상:", url);
      const page = await context.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(3500);
      // 공감 위젯·댓글 위젯은 mainFrame iframe 또는 본문 문서 둘 다 가능.
      const frames = [page.mainFrame(), ...page.frames().filter((f) => f.name() === "mainFrame")];
      for (const f of frames) await probeOne(f, t.logNo);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
