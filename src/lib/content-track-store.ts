// 글 갈래(content-track.ts)의 DB 쪽 — 계정별 비율 설정과 최근 실적.
import { db, setSetting } from "./db";
import { affiliateEnabled } from "./affiliate-setting";
import {
  DEFAULT_HOMEFEED_RATIO,
  HOMEFEED_SOURCE,
  clampRatio,
  trackOfSource,
  categoryUsesChecklistCard,
  categoryUsesBodyAiImages,
  usesProductSlots,
  type ContentTrack,
  type TrackCounts,
} from "./content-track";

const RATIO_KEY = "homefeed_ratio";

/** 이 계정의 홈판 갈래 비율(0~100). 설정한 적이 없으면 기본값. */
export function homefeedRatio(): number {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(RATIO_KEY) as { value: string } | undefined;
  return row ? clampRatio(row.value) : DEFAULT_HOMEFEED_RATIO;
}

export function setHomefeedRatio(ratio: number): number {
  const value = clampRatio(ratio);
  setSetting(RATIO_KEY, String(value));
  return value;
}

const HOMEFEED_SQL = `(',' || COALESCE(topic_source, '') || ',') LIKE '%,${HOMEFEED_SOURCE},%'`;

/** 최근 N일에 만든 주제 수를 갈래별로(취소된 후보 제외). */
export function recentTrackCounts(days: number): TrackCounts {
  const row = db()
    .prepare(
      `SELECT SUM(CASE WHEN ${HOMEFEED_SQL} THEN 1 ELSE 0 END) AS homefeed, COUNT(*) AS total
       FROM topics WHERE status != 'archived' AND created_at >= datetime('now', ?)`
    )
    .get(`-${Math.max(1, Math.floor(days))} days`) as { homefeed: number | null; total: number };
  const homefeed = row.homefeed ?? 0;
  return { homefeed, search: row.total - homefeed };
}

/** 최근 N일에 만든 주제 수를 카테고리별로 — 한 갈래만 센다. */
// since(UTC "YYYY-MM-DD HH:MM:SS")를 주면 그보다 앞선 기록은 세지 않는다 — CATEGORY_BALANCE_SINCE 참고.
export function recentTopicCountsByCategoryForTrack(days: number, track: ContentTrack, options: { since?: string } = {}): Record<string, number> {
  const rows = db()
    .prepare(
      `SELECT category, COUNT(*) AS count FROM topics
       WHERE status != 'archived' AND created_at >= max(datetime('now', ?), ?)
         AND ${track === "homefeed" ? HOMEFEED_SQL : `NOT ${HOMEFEED_SQL}`}
       GROUP BY category`
    )
    .all(`-${Math.max(1, Math.floor(days))} days`, options.since ?? "") as { category: string; count: number }[];
  const out: Record<string, number> = {};
  for (const row of rows) out[row.category] = row.count;
  return out;
}

export function topicTrack(topicId: number): ContentTrack {
  const row = db().prepare("SELECT topic_source FROM topics WHERE id = ?").get(topicId) as { topic_source: string | null } | undefined;
  return trackOfSource(row?.topic_source);
}

export function draftTrack(draftId: number): ContentTrack {
  const row = db()
    .prepare("SELECT t.topic_source FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?")
    .get(draftId) as { topic_source: string | null } | undefined;
  return trackOfSource(row?.topic_source);
}

/** 이 초안에 쇼핑 상품 자리를 두는지 — 이미지 대상 소제목·체크리스트 카드·상품 준비가 같은 답을 쓴다. */
export function draftUsesProductSlots(draftId: number): boolean {
  return draftImageSlots(draftId).productSlots !== false;
}

/** 이미지 대상 소제목을 정하는 옵션(상품 자리·체크리스트 카드) — 이미지 생성·검토 완료·발행 점검이 같은 답을 쓴다. */
export function draftImageSlots(draftId: number): { productSlots: boolean; checklistCard: boolean; bodyAiImages: boolean } {
  const row = db()
    .prepare("SELECT t.topic_source, t.category FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?")
    .get(draftId) as { topic_source: string | null; category: string | null } | undefined;
  return {
    productSlots: usesProductSlots(trackOfSource(row?.topic_source), affiliateEnabled(), row?.category),
    checklistCard: categoryUsesChecklistCard(row?.category, row?.topic_source),
    bodyAiImages: categoryUsesBodyAiImages(row?.category, row?.topic_source),
  };
}

// ── 적용 시점 ────────────────────────────────────────────────────────────────
// 개발 서버는 라우트 코드만 바로 갈아 끼우고, 기동할 때 올라간 자동 운전·초안·발행 모듈은 재시작 전까지 옛 코드다.
// 그 사이에 추천 라우트만 홈판 주제를 만들면 옛 초안·발행 코드가 그 주제를 검색 글처럼 쓰고 상품 카드까지 붙인다.
// 그래서 이 버전의 자동 운전 ticker가 실제로 시작됐다는 표시(autopilot.ts startAutopilotTicker)가 있을 때만 갈래를
// 나눈다 — 재시작 전에는 예전 그대로다.
const READY_KEY = "__homefeedTrackReady__";

export function markHomefeedTrackReady(): void {
  (globalThis as Record<string, unknown>)[READY_KEY] = true;
}

export function homefeedTrackReady(): boolean {
  return (globalThis as Record<string, unknown>)[READY_KEY] === true;
}
