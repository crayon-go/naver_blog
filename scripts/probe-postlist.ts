import "./_account-arg";
import { chromium, type Page } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import fs from "node:fs";
import { sessionPath } from "../src/lib/data-path";

const SESSION_PATH = sessionPath("naver.json");

interface Candidate {
  idx: number;
  tag: string;
  text: string;
  href: string | null;
  onclick: string | null;
  className: string;
  dataset: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
  html: string;
}

async function main() {
  const url = readArg("--url");
  const headed = process.argv.includes("--headed");
  const limit = Number(readArg("--limit") ?? 80);
  if (!url) throw new Error("--url 필수");
  if (!fs.existsSync(SESSION_PATH)) throw new Error(`세션 없음: ${SESSION_PATH}`);

  const browser = await chromium.launch(chromiumLaunchOptions(!headed));
  const context = await browser.newContext({
    storageState: SESSION_PATH,
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: headed ? { width: 520, height: 900 } : { width: 430, height: 900 },
    isMobile: true,
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
      "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  });
  const page = await context.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.evaluate(() => {
      (globalThis as unknown as { __name?: <T>(fn: T) => T }).__name = (fn) => fn;
    }).catch(() => {});
    await page.waitForTimeout(3000);
    await dump(page, "initial", limit);

    for (let i = 1; i <= 3; i++) {
      await page.evaluate(() => window.scrollBy(0, window.innerHeight * 0.85)).catch(() => {});
      await page.waitForTimeout(1500);
      await dump(page, `scroll-${i}`, limit);
    }

    if (headed) await page.waitForTimeout(30_000);
  } finally {
    await browser.close().catch(() => {});
  }
}

async function dump(page: Page, label: string, limit: number) {
  const candidates = await page.evaluate((max) => {
    const visible = (el: HTMLElement) => {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
    };
    const interesting = Array.from(document.querySelectorAll<HTMLElement>([
      "a[href]",
      "button",
      "[role='button']",
      "[onclick]",
      "[data-log-no]",
      "[data-logno]",
      "[data-post-id]",
      "[data-url]",
      "article",
      "li",
      ".se-module-text",
      ".postlist",
      ".post_item",
      ".item",
    ].join(",")));

    return interesting
      .filter(visible)
      .map((el, idx) => {
        const rect = el.getBoundingClientRect();
        const dataset: Record<string, string> = {};
        for (const key of Object.keys(el.dataset)) dataset[key] = el.dataset[key] ?? "";
        return {
          idx,
          tag: el.tagName.toLowerCase(),
          text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 180),
          href: el instanceof HTMLAnchorElement ? el.href : el.getAttribute("href"),
          onclick: el.getAttribute("onclick"),
          className: el.className?.toString?.() ?? "",
          dataset,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
          html: el.outerHTML.replace(/\s+/g, " ").slice(0, 500),
        } satisfies Candidate;
      })
      .filter((item) => {
        const blob = [item.text, item.href, item.onclick, item.className, JSON.stringify(item.dataset), item.html].join(" ");
        return /logNo|PostView|post|글|전체|title|제목|\d{8,}/i.test(blob);
      })
      .slice(0, max);
  }, limit) as Candidate[];

  console.log(`\n===== ${label} candidates=${candidates.length} =====`);
  for (const c of candidates) {
    console.log(`\n[${c.idx}] <${c.tag}> rect=${JSON.stringify(c.rect)}`);
    console.log(`text=${c.text}`);
    console.log(`href=${c.href ?? ""}`);
    console.log(`onclick=${c.onclick ?? ""}`);
    console.log(`class=${c.className}`);
    console.log(`dataset=${JSON.stringify(c.dataset)}`);
    console.log(`html=${c.html}`);
  }
}

function readArg(name: string): string | null {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] ?? null : null;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
