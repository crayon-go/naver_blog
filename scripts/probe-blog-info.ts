// 블로그 정보 설정 화면(관리 > 기본 설정 > 블로그 정보)의 입력 항목·글자 수 제한·이미지 안내 문구를 읽기만 하는 점검(2026-12-18).
// 저장 버튼은 누르지 않는다. 실행: tsx --env-file=.env.local scripts/probe-blog-info.ts --account <key>
import fs from "node:fs";
import { chromium, type Frame, type Page } from "playwright";
import { withNaverCliLock } from "./_naver-cli-lock";
import { listAccounts, runWithAccount } from "../src/lib/account-context";
import { requireBlogId } from "../src/lib/blog-identity";
import { chromiumLaunchOptions, desktopContextOptions } from "../src/lib/browser-ua";
import { sessionPath } from "../src/lib/data-path";

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };

async function readForm(frame: Frame | Page) {
  return frame.evaluate(() => {
    const fields = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")]
      .filter((el) => (el as HTMLInputElement).type !== "hidden")
      .map((el) => ({
        tag: el.tagName.toLowerCase(),
        type: (el as HTMLInputElement).type ?? "",
        name: el.getAttribute("name") ?? el.id ?? "",
        maxlength: el.getAttribute("maxlength"),
        value: (el as HTMLInputElement).value?.slice(0, 80) ?? "",
        accept: el.getAttribute("accept"),
        options: el.tagName === "SELECT" ? [...(el as HTMLSelectElement).options].map((o) => o.text).slice(0, 40) : undefined,
        label: (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent?.trim()) || el.closest("label")?.textContent?.trim() || (el.nextElementSibling?.textContent ?? "").trim().slice(0, 20),
      }));
    const text = (document.body?.innerText ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
    const hints = text.filter((line) => /px|크기|사이즈|권장|최대|자 이내|글자|MB|이미지|커버|프로필|소개|별명|블로그명|주제/.test(line)).slice(0, 80);
    return { url: location.href, fields, hints };
  });
}

async function main() {
  const account = listAccounts().find((item) => item.key === arg("--account"));
  if (!account) throw new Error("--account <key> 필수");
  await runWithAccount(account, () => withNaverCliLock("probe-blog-info", "블로그 정보 화면 읽기(저장 안 함)", async () => {
    const browser = await chromium.launch(chromiumLaunchOptions(true));
    try {
      const context = await browser.newContext({ ...desktopContextOptions(browser), storageState: sessionPath("naver.json") });
      const page = await context.newPage();
      if (process.argv.includes("--category-page")) {
        // 카테고리 관리(주제분류 선택지 이름 읽기용).
        await page.goto(`https://admin.blog.naver.com/${requireBlogId()}/config/blog`, { waitUntil: "domcontentloaded", timeout: 45_000 });
        await page.waitForTimeout(5000);
        const labels: Record<string, string> = {};
        for (const frame of page.frames()) {
          Object.assign(labels, await frame.evaluate(() => Object.fromEntries(
            [...document.querySelectorAll<HTMLInputElement>("input[name='directorySeq']")].map((el) => [el.value,
              ((el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest("label")?.textContent || el.parentElement?.textContent || "").trim()])
          )).catch(() => ({})));
        }
        fs.writeFileSync("/tmp/hf/directory-labels.json", JSON.stringify(labels, null, 1));
        console.log(JSON.stringify(labels));
        return;
      }
      await page.goto(`https://admin.blog.naver.com/${requireBlogId()}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(4000);
      // 관리 메뉴에서 '블로그 정보' 링크를 찾아 들어간다(주소가 화면마다 다르다).
      let infoUrl: string | null = null;
      for (const frame of page.frames()) {
        infoUrl = await frame.evaluate(() => {
          const link = [...document.querySelectorAll<HTMLAnchorElement>("a")].find((a) => (a.textContent ?? "").trim() === "블로그 정보");
          return link?.href ?? null;
        }).catch(() => null);
        if (infoUrl) break;
      }
      console.log("블로그 정보 링크:", infoUrl);
      if (infoUrl) await page.goto(infoUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
      await page.waitForTimeout(5000);
      const out: unknown[] = [await readForm(page)];
      for (const frame of page.frames()) {
        if (frame === page.mainFrame()) continue;
        try { out.push(await readForm(frame)); } catch { /* 다른 출처 프레임 */ }
      }
      // 이미지 실제 크기(프로필·커버·예시) — 권장 크기 근거.
      for (const frame of page.frames()) {
        const imgs = await frame.evaluate(() => [...document.querySelectorAll<HTMLImageElement>("img")]
          .filter((img) => img.naturalWidth > 60)
          .map((img) => ({ src: img.src.slice(0, 140), w: img.naturalWidth, h: img.naturalHeight, alt: img.alt, cls: img.className.slice(0, 40) }))).catch(() => []);
        const links = await frame.evaluate(() => [...document.querySelectorAll<HTMLAnchorElement>("a")]
          .filter((a) => /예시|커버|프로필 이미지/.test(a.textContent ?? ""))
          .map((a) => ({ text: (a.textContent ?? "").trim().slice(0, 30), href: a.href.slice(0, 160), onclick: (a.getAttribute("onclick") ?? "").slice(0, 160) }))).catch(() => []);
        if (imgs.length || links.length) out.push({ frame: frame.url(), imgs, links });
      }
      fs.writeFileSync("/tmp/hf/blog-info-probe.json", JSON.stringify(out, null, 1));
      await page.screenshot({ path: "/tmp/hf/blog-info.png", fullPage: true }).catch(() => {});
      console.log(JSON.stringify(out, null, 1).slice(0, 6000));
    } finally {
      await browser.close();
    }
  }));
}

main().catch((error) => { console.error(error); process.exit(1); });
