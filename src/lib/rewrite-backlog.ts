// 리라이트 백로그 — 이미 발행된 글 중 "고치면 검색 유입이 살아날" 후보를 선별한다.
//
// 왜 신규 글이 아니라 기존 글인가(2026-08-31 수익 개편): 검색 노출은 글 나이 효과가 지배적이라
// (reference_search_exposure_meaning) 같은 노력이면 새 글보다 이미 색인된 글을 고치는 쪽이 유리하다.
// 발행 295건이 쌓여 있고, 그중 fallback 제목(노출률 17pp 낮음 실측)과 "노출은 되는데 유입이 없는"
// 글이 방치돼 있다.
//
// 이 모듈은 후보 선별과 근거·대체 제목 제안까지만 한다 — 실제 수정은 사람이 검토 후 진행한다
// (발행 글 자동 수정은 유사문서·재색인 리스크가 있어 반자동이 기본).

import type Database from "better-sqlite3";
import { db } from "./db";

export type RewriteReason = "fallback-title" | "exposed-low-views" | "never-exposed";

export interface RewriteCandidate {
  draftId: number;
  topicId: number;
  title: string;
  keyword: string | null;
  category: string;
  url: string | null;
  publishedAt: string;
  views: number | null;
  monthlyTotal: number | null;
  compIdx: string | null;
  exposureChecks: number;
  exposedChecks: number;
  reason: RewriteReason;
  action: string;
  suggestedTitles: string[];
}

// 발행 후 이 기간은 건드리지 않는다 — 노출은 색인·나이 신호가 안정될 시간이 필요하고,
// 너무 이른 수정은 순위가 오르는 중인 글을 재색인으로 되돌릴 수 있다.
const MIN_AGE_DAYS = 14;
// 이 검색량 미만 키워드는 고쳐도 유입 상한이 없다시피 하다 — 백로그에서 제외.
const MIN_VOLUME = 500;
// "노출은 되는데 유입이 없다" 판정선 — 누적 조회가 이보다 낮으면 제목·도입 CTR 문제로 본다.
const LOW_VIEWS = 30;
// 노출 체크가 이만큼 쌓였는데 한 번도 안 잡히면 순위 밖 — 본문 보강 대상.
const NEVER_EXPOSED_MIN_CHECKS = 3;
const NEVER_EXPOSED_MIN_VOLUME = 2_000;
const DEFAULT_LIMIT = 30;

const REASON_RANK: Record<RewriteReason, number> = {
  // fallback 제목 교체가 최우선 — 원인(깡통 제목)과 효과(노출률 17pp)가 둘 다 실측된 확실한 단타.
  "fallback-title": 0,
  "exposed-low-views": 1,
  "never-exposed": 2,
};

const REASON_ACTION: Record<RewriteReason, string> = {
  "fallback-title": "고정 접미사 fallback 제목을 저장된 LLM 후보로 교체",
  "exposed-low-views": "노출은 되는데 클릭이 없음 — 제목·도입(첫 화면) CTR 개선",
  "never-exposed": "체크 누적에도 노출 0 — 본문 보강 또는 각도 재작성",
};

interface BacklogRow {
  draftId: number;
  topicId: number;
  title: string;
  keyword: string | null;
  category: string;
  url: string | null;
  publishedAt: string;
  views: number | null;
  monthlyTotal: number | null;
  compIdx: string | null;
  exposureChecks: number;
  exposedChecks: number;
  generationChoices: string | null;
  titleCandidates: string | null;
}

interface StoredTitleCandidate {
  title?: string;
  text?: string;
  score?: number;
  rejected?: boolean;
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

// 구세대 title_candidates 채점이 최상위로 밀어주던 기계 공식 — 실데이터에서 후보 1위가
// 전부 이 틀이었다. 같은 공식이 블로그 전체에 반복되면 그 자체가 AI 신호라 제안에서 거른다.
// (content-studio scoreTitleCandidates의 generic formula 감점과 같은 패턴.)
const GENERIC_TITLE_FORMULA = /왜\s*좋을까.*찾는\s*이유|\d+대\s*\d+대.*찾는\s*이유/;

// 저장된 후보에서 현재 제목과 다른 상위 제목을 뽑는다.
// fallback 글은 preFallbackTitles(탈락 전 LLM 후보 채점 결과)가 최우선 —
// 그 글을 위해 실제로 생성·채점된 제목들이다. 없으면 title_candidates로.
export function suggestReplacementTitles(
  currentTitle: string,
  generationChoices: string | null,
  titleCandidates: string | null,
  limit = 3
): string[] {
  const choices = parseJson<{ preFallbackTitles?: StoredTitleCandidate[] }>(generationChoices);
  const pools: StoredTitleCandidate[][] = [
    (choices?.preFallbackTitles ?? []).filter((item) => item.rejected !== true),
    parseJson<StoredTitleCandidate[]>(titleCandidates) ?? [],
  ];
  const seen = new Set<string>([currentTitle.trim()]);
  const out: string[] = [];
  for (const pool of pools) {
    const sorted = [...pool].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    for (const item of sorted) {
      const text = (item.text ?? item.title ?? "").trim();
      if (!text || seen.has(text) || GENERIC_TITLE_FORMULA.test(text)) continue;
      seen.add(text);
      out.push(text);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

// 한 행을 분류한다 — 해당 없으면 null. SQL이 아니라 여기서 분류하는 이유는
// generation_choices JSON(fallback 여부·저장 후보)을 읽어야 하기 때문.
export function classifyRewriteCandidate(row: BacklogRow): RewriteCandidate | null {
  const volumeKnown = row.monthlyTotal != null;
  // 검색량이 확인된 저수요 키워드는 어떤 사유든 제외 — 고쳐도 유입 상한이 없다.
  if (volumeKnown && row.monthlyTotal! < MIN_VOLUME) return null;

  const choices = parseJson<{ fallback?: boolean }>(row.generationChoices);
  let reason: RewriteReason | null = null;
  if (choices?.fallback === true) {
    reason = "fallback-title";
  } else if (row.exposedChecks > 0 && row.views != null && row.views < LOW_VIEWS && volumeKnown) {
    reason = "exposed-low-views";
  } else if (
    row.exposureChecks >= NEVER_EXPOSED_MIN_CHECKS && row.exposedChecks === 0 &&
    volumeKnown && row.monthlyTotal! >= NEVER_EXPOSED_MIN_VOLUME
  ) {
    reason = "never-exposed";
  }
  if (!reason) return null;

  return {
    draftId: row.draftId,
    topicId: row.topicId,
    title: row.title,
    keyword: row.keyword,
    category: row.category,
    url: row.url,
    publishedAt: row.publishedAt,
    views: row.views,
    monthlyTotal: row.monthlyTotal,
    compIdx: row.compIdx,
    exposureChecks: row.exposureChecks,
    exposedChecks: row.exposedChecks,
    reason,
    action: REASON_ACTION[reason],
    suggestedTitles: suggestReplacementTitles(row.title, row.generationChoices, row.titleCandidates),
  };
}

export function listRewriteCandidates(
  options: { limit?: number; minAgeDays?: number } = {},
  conn: Database.Database = db()
): RewriteCandidate[] {
  const minAgeDays = Math.max(1, options.minAgeDays ?? MIN_AGE_DAYS);
  const rows = conn
    .prepare(
      `SELECT d.id AS draftId,
              d.topic_id AS topicId,
              d.title AS title,
              t.keyword AS keyword,
              t.category AS category,
              ps.naver_post_url AS url,
              ps.scheduled_at AS publishedAt,
              lm.view_count AS views,
              CASE WHEN kv.keyword IS NULL THEN NULL ELSE COALESCE(kv.monthly_pc, 0) + COALESCE(kv.monthly_mobile, 0) END AS monthlyTotal,
              kv.comp_idx AS compIdx,
              COALESCE(sec.checks, 0) AS exposureChecks,
              COALESCE(sec.exposed, 0) AS exposedChecks,
              d.generation_choices AS generationChoices,
              d.title_candidates AS titleCandidates
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN (
         SELECT pm.draft_id, pm.view_count FROM post_metrics pm
         JOIN (
           SELECT draft_id, MAX(measured_date) AS measured_date FROM post_metrics GROUP BY draft_id
         ) latest ON latest.draft_id = pm.draft_id AND latest.measured_date = pm.measured_date
       ) lm ON lm.draft_id = d.id
       LEFT JOIN keyword_volume_cache kv ON kv.keyword = REPLACE(COALESCE(t.keyword, d.title), ' ', '')
       LEFT JOIN (
         SELECT draft_id, COUNT(*) AS checks, SUM(exposed) AS exposed
         FROM search_exposure_checks GROUP BY draft_id
       ) sec ON sec.draft_id = d.id
       WHERE ps.status = 'submitted'
         AND ps.scheduled_at <= datetime('now', ?)`
    )
    .all(`-${minAgeDays} days`) as BacklogRow[];

  return rows
    .map(classifyRewriteCandidate)
    .filter((candidate): candidate is RewriteCandidate => candidate !== null)
    .sort(
      (a, b) =>
        REASON_RANK[a.reason] - REASON_RANK[b.reason] ||
        (b.monthlyTotal ?? 0) - (a.monthlyTotal ?? 0) ||
        a.draftId - b.draftId
    )
    .slice(0, Math.max(1, options.limit ?? DEFAULT_LIMIT));
}

export function summarizeRewriteBacklog(candidates: readonly RewriteCandidate[]): Record<RewriteReason, number> {
  const out: Record<RewriteReason, number> = { "fallback-title": 0, "exposed-low-views": 0, "never-exposed": 0 };
  for (const candidate of candidates) out[candidate.reason]++;
  return out;
}
