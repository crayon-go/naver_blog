// 저장된 네이버 세션이 "이 블로그의 계정"으로 로그인돼 있는지 판정한다(2026-09-27).
//
// 왜 필요한가:
//   같은 기기에서 네이버 자동화 프로젝트 두 개를 서로 다른 계정으로 운영한다. 세션 확인은
//   "로그인돼 있는가"만 봤기 때문에, 세션 파일에 다른 계정이 들어 있어도 통과해 그 계정 이름으로
//   하트·댓글·서이추·발행을 보냈을 것이다. 반대로 다른 프로젝트가 우리 계정 세션으로 돌아
//   한 기기에서 한 계정이 두 갈래 활동을 낸 것이 09-26 보호조치의 유력 원인이다.
//
// `MyBlog.naver`는 로그인한 계정의 블로그 주소(blog.naver.com/<blogId>)로 302 리다이렉트한다
// (활동 로그 실측: MyBlog.naver 302 → blog.naver.com/<우리 ID> 200). 그 주소가 곧 계정 식별이다.
// 순수 모듈로 둔다 — Playwright·DB 없이 URL과 쿠키 배열만으로 테스트한다.

const RESERVED_SEGMENTS = /\.naver$|^(prologue|connect|api|nidlogin|market)$/i;

/** 블로그 주소에서 로그인한 계정의 blogId를 읽는다. 주소 모양을 모르면 null. */
export function loggedInBlogIdFromUrl(rawUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^(m\.)?blog\.naver\.com$/i.test(url.hostname)) return null;
  const fromQuery = url.searchParams.get("blogId")?.trim();
  if (fromQuery) return fromQuery.toLowerCase();
  const first = url.pathname.split("/").filter(Boolean)[0];
  if (!first || RESERVED_SEGMENTS.test(first) || !/^[a-z0-9_-]+$/i.test(first)) return null;
  return first.toLowerCase();
}

export type NaverAccountMatch =
  | { status: "match" }
  | { status: "mismatch"; actual: string }
  // 기대 blogId 미설정이거나 주소에서 계정을 못 읽은 경우. 막지 않는다 — 네이버가 리다이렉트 주소
  // 모양을 바꾸면 계정이 맞는 대부분의 경우까지 모든 자동화가 멈추기 때문이다. 호출부는 로그만 남긴다.
  | { status: "unknown" };

export function matchNaverAccount(rawUrl: string, expectedBlogId: string | null): NaverAccountMatch {
  const expected = expectedBlogId?.trim().toLowerCase() ?? "";
  const actual = loggedInBlogIdFromUrl(rawUrl);
  if (!expected || !actual) return { status: "unknown" };
  return actual === expected ? { status: "match" } : { status: "mismatch", actual };
}

/** 안내·로그용 마스킹 — 다른 계정 ID를 통째로 남기지 않는다. */
export function maskBlogId(id: string): string {
  return id.length <= 3 ? `${id[0] ?? ""}**` : `${id.slice(0, 3)}${"*".repeat(Math.min(5, id.length - 3))}`;
}

// 다른 계정 세션을 끊을 때 지우는 쿠키 — 인증 쿠키 둘만. 기기 쿠키(NNB·BA_DEVICE)까지 지우면
// 네이버에는 처음 보는 기기의 로그인이 되고, 그 반복이 보호조치의 재료였다(2026-09-09).
// 네이버 로그아웃 주소는 부르지 않는다 — 서버 세션을 끊으면 그 계정을 쓰는 다른 프로젝트가 흔들린다.
export const NAVER_AUTH_COOKIE_RE = /^NID_(AUT|SES)$/;

export function stripAuthCookies<T extends { name: string }>(cookies: readonly T[]): T[] {
  return cookies.filter((cookie) => !NAVER_AUTH_COOKIE_RE.test(cookie.name));
}
