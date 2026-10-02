// 모든 네이버 자동화가 공유하는 브라우저 실행 옵션과 데스크톱 지문.
//
// 2026-09-09 실측(로컬 서버로 헤더 수신 — 네이버 무접촉):
//   번들 Chromium을 headless로 띄우면 sec-ch-ua 헤더가
//     "Chromium";v="148", "HeadlessChrome";v="148"
//   로 나간다. userAgent 옵션은 UA 문자열만 바꾸고 sec-ch-ua는 브라우저가 직접 만들어
//   덮어쓸 수 없다. 즉 UA는 "Chrome"이라 하고 같은 요청의 헤더는 "HeadlessChrome"이라
//   실토하는 모순이 로그인 페이지까지 그대로 들어갔다. 함께 window.chrome 없음, plugins 0,
//   pdfViewerEnabled false, Notification 'denied', WebGL SwiftShader까지 headless 신호 일체.
//   보호조치 7건이 전부 자동 로그인 직후였고 사용자 직접 실행에서는 0건이었다.
//
//   같은 옵션에 channel:"chrome"(설치된 실제 Google Chrome)만 더하면 headless여도
//     "Chromium";v="152", "Google Chrome";v="152"
//   가 나가고 위 신호가 전부 사라진다. 그래서 launch는 반드시 chromiumLaunchOptions()를 쓴다.
//   (Chrome은 자동 갱신되므로 UA 버전은 browser.version()에서 파생 — 힌트와 항상 일치.)
//   기본 UA는 실제 Chrome도 headless면 "HeadlessChrome/152"라 userAgent 덮어쓰기는 여전히 필요하다.
//
// 배경(2026-07 감사): "Chrome/130.0.0.0" 하드코딩이 9곳에 있었는데 sec-ch-ua는 실버전이
// 나가 UA(130) ↔ 힌트(148) 불일치가 봇 시그니처로 남았다. 실제 버전으로 UA를 만들면 자동 일치.
import type { Browser, BrowserContext, BrowserContextOptions, LaunchOptions } from "playwright";

// 모든 자동화 컨텍스트가 공유하는 단일 데스크톱 지문(2026-09-03).
//
// 배경: 같은 NID 세션이 한 시간 안에 iPhone Safari(터치·DPR 없음, sec-ch-ua는 Chromium) →
// Mac Chrome 1280×900 → Mac Chrome 1440×1100 → UA 미지정(HeadlessChrome 노출)으로 번갈아
// 재생됐다. 기기 지문이 이렇게 뒤섞이는 계정은 보호조치 대상이 되기 쉽다. m.blog.naver.com
// 페이지는 데스크톱 UA로도 그대로 렌더되므로(검색 하트가 이미 그렇게 동작) 모바일 지문을 버린다.
export const DESKTOP_VIEWPORT = { width: 1440, height: 1100 } as const;

// chromium.launch 공통 인자 — 모든 컨텍스트가 같은 플래그를 써야 지문이 갈라지지 않는다.
export const CHROMIUM_LAUNCH_ARGS = ["--disable-blink-features=AutomationControlled"];

// 실행 채널 — 설치된 Google Chrome. 번들 Chromium은 headless 신호를 헤더에 싣는다(파일 상단 참고).
// Chrome이 없으면 Playwright가 "Chromium distribution 'chrome' is not found"로 실패한다 —
// 번들로 조용히 되돌아가지 않는다. 그 순간 지문이 갈라지는 쪽이 더 나쁘기 때문이다.
export const CHROMIUM_CHANNEL = "chrome" as const;

// chromium.launch(...)에 그대로 넘기는 공통 옵션. 모든 실행 지점이 이 함수를 거친다.
export function chromiumLaunchOptions(headless: boolean): LaunchOptions {
  return { headless, channel: CHROMIUM_CHANNEL, args: [...CHROMIUM_LAUNCH_ARGS] };
}

// newContext에 그대로 펼쳐 넣는 공통 옵션. storageState는 호출부가 덧붙인다.
export function desktopContextOptions(browser: Browser) {
  return {
    locale: "ko-KR",
    timezoneId: "Asia/Seoul",
    viewport: { ...DESKTOP_VIEWPORT },
    userAgent: desktopUserAgent(browser),
  };
}

// launch 직후 newContext가 실패하면(깨진 세션 파일 등) 호출부 try/finally에 들어가기 전이라
// Chrome 프로세스가 남는다. 컨텍스트를 못 만들면 브라우저를 닫고 다시 던진다.
export async function newContextOrClose(browser: Browser, options: BrowserContextOptions): Promise<BrowserContext> {
  try {
    return await browser.newContext(options);
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
}

export function desktopUserAgent(browser: Browser): string {
  const version = browser.version(); // 예: "152.0.7977.83"
  return (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
    `(KHTML, like Gecko) Chrome/${version} Safari/537.36`
  );
}

// 브라우저 없는 순수 fetch()용 폴백 — 설치된 Chrome 메이저 버전과 맞춰 둔다.
// (Node fetch는 sec-ch-ua를 안 보내므로 정합 문제는 없지만, 낡은 버전 문자열
// 자체가 이상 신호가 되는 것을 피한다.) Chrome 메이저가 올라가면 함께 갱신.
export const DESKTOP_UA_FALLBACK =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";
