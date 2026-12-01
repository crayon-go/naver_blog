// 계정별 쇼핑 상품 연결(쿠팡파트너스) 스위치 — 2026-12-01 사용자 결정: 호두방정만 끈다(나머지 두 블로그는 유지).
// 끄면 그 계정의 앞으로 만들 글과 예약 등록에서 쿠팡 관련 작업이 전부 빠진다:
//   상품 탐색·링크 발급·상품 카드·대가성 배너(naver-worker), 초안의 '있으면 편한 물건·고를 기준' 단락(draftSystemPrompt),
//   추천의 '살 물건을 고르는 글' 몫(topics/suggest), 상품 자리 소제목 사진 생략(usesProductSlots).
// 코드는 그대로 두고 이 값으로만 끈다. 이미 예약 등록된 글은 건드리지 않는다.
// 계정 이름을 코드에 적지 않으려고 DB 설정(settings.affiliate_enabled)에 둔다 — 발행 설정 창에서 바꾼다.
// 초안 모듈 테스트(test-generation-timing)가 ./db를 `db`만 있는 모의 모듈로 바꾸므로 여기서는 `db`만 쓴다.
import { db } from "./db";

export const AFFILIATE_ENABLED_KEY = "affiliate_enabled";

/** 이 계정 글에 쇼핑 상품(쿠팡파트너스)을 붙이는지. 설정한 적이 없으면 켜짐. */
export function affiliateEnabled(): boolean {
  try {
    const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(AFFILIATE_ENABLED_KEY) as { value: string } | undefined;
    return row ? row.value !== "false" : true;
  } catch {
    return true;
  }
}

export function setAffiliateEnabled(enabled: boolean): boolean {
  db()
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    )
    .run(AFFILIATE_ENABLED_KEY, enabled ? "true" : "false");
  return enabled;
}
