// 계정 간 댓글 문구 중복 차단(2026-09-29).
//
// 09-29 '블로그어뷰징(댓글)' 보호조치의 재료는 "같은 문장을 같은 IP의 여러 계정이 수백 번"이었다.
// AI 댓글은 글마다 다르게 쓰지만, 말투가 고정돼 있어 짧은 칭찬이 거의 같은 문장으로 나올 수 있다.
// 그래서 등록 직전 문구를 이 서버의 모든 계정(과 COMMENT_DEDUPE_EXTRA_DBS로 지정한 다른 프로젝트 DB)이
// 최근에 단 댓글과 비교해, 겹치면 겹친 문장을 알려주고 다시 만든다(naver-comment-ai.ts composeAiComment).

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { listAccounts, runWithAccount } from "./account-context";
import { db } from "./db";

/** 비교 대상 기간. 네이버가 보는 반복은 몇 주 단위라 넉넉히 잡는다. */
export const COMMENT_DEDUPE_DAYS = 60;
/**
 * 글자 바이그램 Dice 유사도가 이 이상이면 겹치는 문구로 보고 다시 만든다. 사실상 같은 문장(어미·부호만 다름)만
 * 잡도록 매우 느슨하게 둔다(2026-09-29 사용자 결정). 07월 AI 댓글 270건 실측: 0.85 이상은 1쌍(0.87, 같은 글에
 * 단 "눈 밑 떨림이 마그네슘 부족…" 거의 같은 문장)뿐, 같은 소재로 틀만 비슷한 문장(0.5~0.6)은 통과한다.
 */
export const COMMENT_SIMILARITY_THRESHOLD = 0.85;

const RECENT_SQL = `SELECT comment_text FROM neighbor_comment_attempt_history
  WHERE status = 'commented' AND comment_text IS NOT NULL
    AND attempted_at >= datetime('now', 'localtime', ?)`;

/** 공백·문장부호·이모지를 빼고 비교한다 — 마침표 하나 바꾼 문장도 같은 문장이다. */
export function normalizeCommentText(text: string): string {
  return text.toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
}

function bigrams(text: string): Map<string, number> {
  const grams = new Map<string, number>();
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) ?? 0) + 1);
  }
  return grams;
}

/** 글자 바이그램 Dice 계수(0~1). 정규화한 문장끼리 비교한다. */
export function commentSimilarity(a: string, b: string): number {
  const x = normalizeCommentText(a);
  const y = normalizeCommentText(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const gx = bigrams(x);
  const gy = bigrams(y);
  let overlap = 0;
  for (const [gram, count] of gx) overlap += Math.min(count, gy.get(gram) ?? 0);
  const total = Math.max(x.length - 1, 0) + Math.max(y.length - 1, 0);
  return total === 0 ? 0 : (2 * overlap) / total;
}

export interface SimilarComment {
  /** 그 댓글을 단 곳 — 계정 key 또는 외부 DB 파일 이름. */
  source: string;
  text: string;
  similarity: number;
}

function extraDbPaths(): string[] {
  return (process.env.COMMENT_DEDUPE_EXTRA_DBS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => path.resolve(item));
}

function recentTexts(): { source: string; texts: string[] }[] {
  const since = `-${COMMENT_DEDUPE_DAYS} days`;
  const out: { source: string; texts: string[] }[] = [];
  for (const account of listAccounts()) {
    const rows = runWithAccount(account, () => db().prepare(RECENT_SQL).all(since)) as { comment_text: string }[];
    out.push({ source: account.key, texts: rows.map((row) => row.comment_text) });
  }
  // 같은 기기에서 도는 다른 프로젝트(별도 DB). 읽기만 하고, 못 열면 그 DB만 빼고 비교한다.
  for (const file of extraDbPaths()) {
    if (!fs.existsSync(file)) continue;
    let conn: Database.Database | null = null;
    try {
      conn = new Database(file, { readonly: true, fileMustExist: true });
      const rows = conn.prepare(RECENT_SQL).all(since) as { comment_text: string }[];
      out.push({ source: path.basename(path.dirname(path.dirname(file))) || file, texts: rows.map((row) => row.comment_text) });
    } catch (error) {
      console.warn(`[comment-dedupe] ${file} 읽기 실패:`, error instanceof Error ? error.message : error);
    } finally {
      conn?.close();
    }
  }
  return out;
}

/** 최근 모든 계정 댓글 중 가장 비슷한 것. 기준 미만이면 null. */
export function findSimilarComment(text: string, threshold = COMMENT_SIMILARITY_THRESHOLD): SimilarComment | null {
  let best: SimilarComment | null = null;
  for (const { source, texts } of recentTexts()) {
    for (const previous of texts) {
      const similarity = commentSimilarity(text, previous);
      if (similarity >= threshold && (!best || similarity > best.similarity)) best = { source, text: previous, similarity };
    }
  }
  return best;
}
