// nidlogin 페이지의 입력 필드·버튼·캡차/2FA 요소 셀렉터를 읽기 전용으로 덤프 (로그인 시도 안 함).
// 실행: npx tsx scripts/probe-login.ts
import "./_account-arg";
import { chromium } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";

async function main() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const ctx = await browser.newContext({
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { width: 1280, height: 900 },
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
  });
  const page = await ctx.newPage();
  await page.goto("https://nid.naver.com/nidlogin.login", { waitUntil: "domcontentloaded", timeout: 20000 });
  await page.waitForTimeout(1500);

  const dump = await page.evaluate(`(function () {
    function info(sel) {
      var el = document.querySelector(sel);
      if (!el) return null;
      var r = el.getBoundingClientRect();
      return { sel: sel, tag: el.tagName, id: el.id, name: el.getAttribute("name"), type: el.getAttribute("type"), placeholder: el.getAttribute("placeholder"), visible: r.width > 0 && r.height > 0 };
    }
    return {
      id: info("#id"),
      pw: info("#pw"),
      idAlt: info("input[name='id']"),
      pwAlt: info("input[name='pw']"),
      loginBtnRow: info("#loginBtn_row"),
      loginBtnColumn: info("#loginBtn_column"),
      loginBtnLegacy: info(".btn_login") || info("#log\\\\.login"),
      submitBtn: info("button[type='submit']"),
      keepLogin: info("#keep") || info("#nvlong"),
      // 캡차/2FA 흔적
      captcha: info("#captcha") || info(".captcha") || info("#chptcha_img"),
      title: document.title,
      url: location.href,
    };
  })()`);
  console.log(JSON.stringify(dump, null, 2));
  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
