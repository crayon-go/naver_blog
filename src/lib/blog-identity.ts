// 내 블로그 신원(blogId)의 단일 진실 원천.
//
// 왜 별도 모듈인가: 예전에는 각 파일이 `process.env.NAVER_BLOG_ID ?? "<실제ID>"`처럼
// 실제 블로그 ID를 하드코딩 기본값으로 갖고 있었다(25곳). 저장소를 공개하면 그 값이
// 그대로 블로그 신원 노출이 되고, 다른 사람이 클론하면 남의 블로그로 요청이 나간다.
// 기본값을 없애고 환경변수를 필수로 만들어 두 문제를 동시에 막는다.
//
// 같은 이유로 블로그 필명(인사말·프롬프트에 들어가는 한글 이름)도 여기서 관리한다.
// 필명은 blogId보다 검색으로 사람을 찾기 쉬운 값이라 코드에 남기면 안 된다.
//
// 설정: 기본 계정은 .env.local의 NAVER_BLOG_ID (blog.naver.com/<이 값>), NAVER_BLOG_NAME (한글 필명).
// 추가 계정은 data/accounts.json. 어느 쪽이든 지금 컨텍스트 계정(account-context) 값을 돌려준다.

import { currentAccount, listAccounts } from "./account-context";

/**
 * 이 서버가 운영하는 모든 블로그의 blogId(소문자). 이웃 활동(하트·댓글·서로이웃 신청) 대상에서 뺀다 —
 * 같은 기기·IP의 우리 계정끼리 서로 반응하면 네이버가 가장 흔히 잡는 자기 품앗이 모양이 된다(2026-09-27).
 */
export function ourBlogIds(): Set<string> {
  const ids = new Set<string>();
  for (const account of listAccounts()) if (account.blogId) ids.add(account.blogId.toLowerCase());
  return ids;
}

/** 환경변수에 설정된 blogId. 미설정이면 null. */
export function blogIdOrNull(): string | null {
  return currentAccount().blogId;
}

/**
 * 내 blogId를 반환한다. 미설정이면 던진다.
 *
 * 자동화는 blogId가 없으면 애초에 아무것도 할 수 없다. 조용히 빈 값으로 진행하다
 * 엉뚱한 URL을 만드는 것보다, 설정 누락을 즉시 알려주는 편이 안전하다.
 */
export function requireBlogId(): string {
  const id = blogIdOrNull();
  if (!id) {
    throw new Error(
      "NAVER_BLOG_ID 환경변수가 설정되지 않았습니다. .env.local에 NAVER_BLOG_ID=<내 블로그 ID>를 추가해주세요."
    );
  }
  return id;
}

/**
 * 블로그 필명(한글). 미설정이면 중립 기본값.
 *
 * blogId와 달리 미설정이어도 던지지 않는다 — 필명은 글의 문체 요소일 뿐이고,
 * 여기서 던지면 프롬프트 상수를 만드는 모듈 로드 자체가 실패한다.
 */
export function blogName(): string {
  return currentAccount().blogName || "블로거";
}

/** 인사말 마지막 줄. 본문 파서·품질 체커가 인사말의 끝을 찾는 기준이다. */
export function blogSignature(): string {
  return `${blogName()}입니다.`;
}

/**
 * 모든 글 앞에 붙는 고정 인사말.
 *
 * 생성(프롬프트)·조립(content-studio)·파싱(naver-worker)·채점(content-quality)이
 * 전부 이 한 곳을 봐야 한다. 예전엔 네 곳에 같은 문구가 복사돼 있었고, 그 문구가
 * 필명을 포함해서 저장소를 공개하면 검색으로 블로그가 특정됐다.
 *
 * NAVER_BLOG_GREETING으로 통째로 교체할 수 있다(줄바꿈은 `\n` 두 글자로 적는다 —
 * .env 파일은 여러 줄 값을 담기 번거롭다). 미설정이면 필명만 넣은 기본 인사말.
 */
export function greeting(): string {
  const custom = currentAccount().greeting;
  if (custom) return custom.replace(/\\n/g, "\n");
  return `안녕하세요.\n${blogSignature()}`;
}
