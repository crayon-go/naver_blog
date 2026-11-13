// '활동 없는 서로이웃 정리' 기준을 정하기 위한 읽기 전용 probe — PC 이웃관리 목록 1쪽의 열(최근 글 날짜 등)을 확인한다.
// 버튼·체크박스는 건드리지 않는다. 실행: npx tsx --env-file=.env.local scripts/probe-buddy-activity.ts [--account key]
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { requireBlogId } from "../src/lib/blog-identity";
import { sessionPath } from "../src/lib/data-path";
import { attachNaverActivityLog } from "../src/lib/naver-activity-log";

async function main() {
  const blogId = requireBlogId();
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  try {
    const context = await browser.newContext({ storageState: sessionPath("naver.json"), ...desktopContextOptions(browser) });
    attachNaverActivityLog(context, { module: "probe-buddy-activity" });
    const page = await context.newPage();
    page.on("dialog", (d) => { console.log(`[dialog] ${d.message()}`); d.dismiss().catch(() => {}); });
    const url = `https://admin.blog.naver.com/BuddyListManage.naver?blogId=${blogId}`;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForTimeout(2000);
    console.log("final:", page.url());
    // 업데이트순으로 바꾸고(select 변경 = 목록 다시 읽기), 주소 형식과 쪽당 인원·마지막 쪽을 확인한다.
    if (process.argv.includes("--hrefs")) {
      // 블로그 아이디를 링크에서 못 읽는 줄이 있는지 — 관리 메인 iframe에서 쪽마다 링크 형식을 센다(읽기만).
      await page.goto(`https://admin.blog.naver.com/AdminMain.naver?blogId=${blogId}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(1500);
      const frame = page.frame({ name: "papermain" })!;
      const pages = process.argv.filter((a) => /^\d+$/.test(a)).map(Number);
      for (const n of pages) {
        await frame.goto(`https://admin.blog.naver.com/BuddyListManage.naver?blogId=${blogId}&orderType=newpost&currentPage=${n}`, { waitUntil: "load", timeout: 30_000 });
        await page.waitForTimeout(1000 + Math.random() * 1500);
        const out = await frame.evaluate(() => [...document.querySelectorAll("tbody tr")].map((tr) => {
          const box = tr.querySelector<HTMLInputElement>("input[name=buddyBlogNo]");
          if (!box) return null;
          return { rel: tr.querySelector("td.type")?.textContent?.trim() ?? "", href: tr.querySelector("td.buddy a[href]")?.getAttribute("href") ?? "", nick: tr.querySelector("td.buddy .nickname")?.textContent?.trim() ?? "" };
        }).filter(Boolean) as { rel: string; href: string; nick: string }[]);
        const bad = out.filter((r) => !/blog\.naver\.com\/([A-Za-z0-9_-]+)/.test(r.href));
        console.log(`p${n} rows=${out.length} unparsed=${bad.length}`, JSON.stringify(bad.slice(0, 5)));
      }
      return;
    }
    if (process.argv.includes("--frames")) {
      for (const u of [
        `https://admin.blog.naver.com/${blogId}/buddy/relation`,
        `https://admin.blog.naver.com/AdminMain.naver?blogId=${blogId}&Redirect=BuddyListManage`,
        `https://admin.blog.naver.com/AdminMain.naver?blogId=${blogId}`,
      ]) {
        await page.goto(u, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch((e) => console.log("goto fail", String(e).slice(0, 80)));
        await page.waitForTimeout(2500);
        console.log("==", u, "->", page.url());
        for (const f of page.frames()) console.log("   frame", f.name(), f.url().slice(0, 140));
      }
      return;
    }
    if (process.argv.includes("--layer")) {
      // 삭제 레이어 진단: 체크 1개 → 삭제 버튼 → 레이어 상태 읽기 → 확인은 누르지 않고 닫는다.
      await page.goto(`https://admin.blog.naver.com/BuddyListManage.naver?blogId=${blogId}&orderType=newpost&currentPage=92`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(1500);
      await page.locator("input[name=buddyBlogNo]").first().check();
      const btns = page.locator("form#buddyListManageForm button.btn_del");
      console.log("btn count", await btns.count(), "visible", await btns.first().isVisible());
      page.on("console", (m) => console.log("[console]", m.type(), m.text().slice(0, 200)));
      page.on("pageerror", (e) => console.log("[pageerror]", String(e).slice(0, 200)));
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
      await btns.first().click();
      await page.waitForTimeout(1200);
      const viaJs = await page.evaluate(() => {
        try {
          const w = window as unknown as { oTooltip?: { del?: (a: string, b: Element) => void }; oNeighborTable?: { getCheckedElement?: () => unknown[] } };
          const checked = w.oNeighborTable?.getCheckedElement?.().length;
          const before = getComputedStyle(document.getElementById("tpl_layer_del")!).display;
          return { hasTooltip: typeof w.oTooltip, hasDel: typeof w.oTooltip?.del, checked, before };
        } catch (e) { return { error: String(e) }; }
      });
      console.log("js state", JSON.stringify(viaJs));
      const forced = await page.evaluate(async () => {
        const w = window as unknown as { oTooltip: { del: (a: string, b: Element) => void } };
        let err = "";
        try { w.oTooltip.del("toggle", document.querySelector("form#buddyListManageForm button.btn_del")!); } catch (e) { err = String(e); }
        await new Promise((r) => setTimeout(r, 800));
        const el = document.getElementById("tpl_layer_del")!;
        return { err, display: getComputedStyle(el).display, frmDelete: (document.getElementById("frmDelete") as HTMLInputElement | null)?.outerHTML, deleteAll: (document.getElementById("delete_all") as HTMLInputElement | null)?.checked, inFrame: window !== window.parent };
      });
      console.log("forced", JSON.stringify(forced));
      const state = await page.evaluate(() => [...document.querySelectorAll(".layer_popup, #tpl_layer_del, #tpl_layer")].map((el) => {
        const st = getComputedStyle(el as HTMLElement);
        const r = (el as HTMLElement).getBoundingClientRect();
        return `${el.id}.${(el as HTMLElement).className} display=${st.display} vis=${st.visibility} rect=${Math.round(r.width)}x${Math.round(r.height)}@${Math.round(r.top)},${Math.round(r.left)} text=${(el.textContent ?? "").replace(/\s+/g, " ").slice(0, 60)}`;
      }));
      console.log(state.join("\n"));
      await page.screenshot({ path: "/tmp/nb_review/layer.png" });
      return;
    }
    const mode = process.argv.includes("--dom") ? "dom" : "dist";
    if (mode === "dom") {
      await page.goto(`https://admin.blog.naver.com/BuddyListManage.naver?blogId=${blogId}&orderType=newpost&currentPage=91`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(1500);
      const dom = await page.evaluate(() => {
        const tr = [...document.querySelectorAll("tbody tr")].find((r) => r.querySelectorAll("td").length >= 6);
        const forms = [...document.querySelectorAll("form")].map((f) => `${f.id || f.getAttribute("name")} action=${f.getAttribute("action")} method=${f.getAttribute("method")}`);
        const btns = [...document.querySelectorAll("button, a")].filter((b) => /삭제/.test(b.textContent ?? "")).map((b) => b.outerHTML.slice(0, 300));
        const scripts = [...document.scripts].map((s) => s.src || "").filter(Boolean);
        const inline = [...document.scripts].map((s) => s.textContent ?? "").join("\n");
        const idx = inline.search(/delete|Delete|삭제/);
        const layer = document.getElementById("tpl_layer_del")?.outerHTML.replace(/\s+/g, " ").slice(0, 2500); const form = document.querySelector("form[name=buddyListManageForm], #buddyListManageForm")?.outerHTML.replace(/\s+/g, " ").slice(0, 600);
        return { layer, form, row: tr?.outerHTML.replace(/\s+/g, " ").slice(0, 1800), forms, btns, scripts, inline: idx >= 0 ? inline.slice(Math.max(0, idx - 300), idx + 900).replace(/\s+/g, " ") : "" };
      });
      console.log(JSON.stringify(dom, null, 1));
      return;
    }
    // 업데이트순(orderType=newpost) 쪽을 몇 군데 찍어 '최근 글' 날짜 분포를 본다(읽기만).
    const pages = process.argv.filter((a) => /^\d+$/.test(a)).map(Number);
    for (const n of pages.length ? pages : [1, 92]) {
      await page.goto(`https://admin.blog.naver.com/BuddyListManage.naver?blogId=${blogId}&orderType=newpost&currentPage=${n}`, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForTimeout(1200 + Math.random() * 1500);
      const info = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll("tbody tr")).map((tr) =>
          Array.from(tr.querySelectorAll("td")).map((td) => (td.textContent ?? "").replace(/\s+/g, " ").trim())).filter((r) => r.length >= 6);
        const rel: Record<string, number> = {};
        for (const r of rows) rel[r[2]] = (rel[r[2]] ?? 0) + 1;
        return { count: rows.length, firstPost: rows[0]?.[5], lastPost: rows.at(-1)?.[5], rel, sample: rows.slice(-2).map((r) => r.slice(2).join(" | ")) };
      });
      console.log(`p${n}`, JSON.stringify(info));
    }
  } finally {
    await browser.close().catch(() => {});
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
