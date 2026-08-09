// 데스크톱 User-Agent — 번들 Chromium 실제 버전에서 파생.
//
// 배경(2026-07 감사): "Chrome/130.0.0.0" 하드코딩이 9곳에 있었는데, Playwright는
// UA만 바꾸고 sec-ch-ua 클라이언트 힌트는 번들 실버전(148)을 그대로 내보내
// UA(130) ↔ sec-ch-ua(148) 불일치가 봇 시그니처로 남았다. 실제 버전으로 UA를
// 만들면 힌트와 자동으로 일치하고, "HeadlessChrome" 토큰만 "Chrome"으로 바꿔
// headless 노출을 가린다.
import type { Browser } from "playwright";

export function desktopUserAgent(browser: Browser): string {
  const version = browser.version(); // 예: "148.0.7778.96"
  return (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    `(KHTML, like Gecko) Chrome/${version} Safari/537.36`
  );
}

// 브라우저 없는 순수 fetch()용 폴백 — 번들 Chromium 메이저 버전과 맞춰 둔다.
// (Node fetch는 sec-ch-ua를 안 보내므로 정합 문제는 없지만, 낡은 버전 문자열
// 자체가 이상 신호가 되는 것을 피한다.) Playwright 업그레이드 시 함께 갱신.
export const DESKTOP_UA_FALLBACK =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36";
