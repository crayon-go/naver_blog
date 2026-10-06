// 최근 쓴 이웃 검색어 — 계정·자동화 간 검색어 중복 차단(2026-10-06).
//
// 검색 글 댓글·검색 하트·서로이웃 신청은 실행마다 키워드 풀에서 검색어를 뽑는다. 세 계정의 풀이 같은
// 카테고리·같은 외부 소스에서 나와 거의 겹치는데, 직전까지는 "같은 자동화의 어제 키워드"만 뺐다.
// 그래서 10-04 호두방정과 10-05 소담이가 둘 다 '생강 효능'으로 서로이웃 신청을 돌았다 — 같은 IP의
// 여러 계정이 같은 검색 결과의 같은 블로거들을 연달아 찾아가는 모양이다.
// 이제 이 서버의 모든 계정이 최근 N일 안에 쓴 검색어(자동실행 선정분 + 실제로 글을 찾은 검색어)를 모아
// 키워드 선정·대체 검색어에서 뺀다. 같은 계정의 다른 자동화끼리도 마찬가지다.
//
// 상대 DB를 못 읽으면 조용히 건너뛴다 — 보조 안전장치라 이것 때문에 자동실행이 멈추면 안 된다.

import { listAccounts, runWithAccount } from "./account-context";
import { db } from "./db";
import { compactKeyword } from "./keyword-filters";

/** 이 기간 안에 어느 계정·자동화에서든 쓴 검색어는 다시 쓰지 않는다. 하루 최대 9개(3계정×3종)라 2주면 ~130개. */
export const SEARCH_KEYWORD_REUSE_DAYS = 14;

// 실제로 검색해 글을 찾은 기록 — 수동 실행·대체 검색어도 여기 남는다.
const HISTORY_SQL = [
  `SELECT DISTINCT keyword FROM neighbor_comment_attempt_history
    WHERE source = 'search' AND keyword IS NOT NULL AND attempted_at >= datetime('now', 'localtime', ?)`,
  `SELECT DISTINCT keyword FROM neighbor_like_history
    WHERE source = 'search' AND keyword IS NOT NULL AND liked_at >= datetime('now', 'localtime', ?)`,
  `SELECT DISTINCT keyword FROM neighbor_request_history
    WHERE keyword IS NOT NULL AND requested_at >= datetime('now', 'localtime', ?)`,
];

/** 비교 키 — 띄어쓰기·대소문자만 다른 검색어는 같은 검색어다('생강 효능' = '생강효능'). */
export function searchKeywordKey(keyword: string): string {
  return compactKeyword(keyword);
}

export function recentlyUsedSearchKeywords(days = SEARCH_KEYWORD_REUSE_DAYS): Set<string> {
  const used = new Set<string>();
  const add = (keyword: unknown) => {
    if (typeof keyword === "string" && keyword.trim()) used.add(searchKeywordKey(keyword));
  };
  const since = `-${days} days`;
  const sinceMs = Date.now() - days * 24 * 60 * 60 * 1000;
  for (const account of listAccounts()) {
    try {
      runWithAccount(account, () => {
        for (const sql of HISTORY_SQL) {
          for (const row of db().prepare(sql).all(since) as { keyword: string }[]) add(row.keyword);
        }
        // 자동실행이 뽑았지만 결과가 없어 기록이 안 남은 검색어도 뺀다.
        const schedules = db()
          .prepare("SELECT value FROM settings WHERE key LIKE 'automation_schedule_%'")
          .all() as { value: string }[];
        for (const row of schedules) {
          let parsed: { lastKeyword?: unknown; lastKeywordAt?: unknown };
          try {
            parsed = JSON.parse(row.value);
          } catch {
            continue;
          }
          const at = typeof parsed.lastKeywordAt === "string" ? Date.parse(parsed.lastKeywordAt) : NaN;
          if (Number.isFinite(at) && at >= sinceMs) add(parsed.lastKeyword);
        }
      });
    } catch (error) {
      console.warn(`[search-keyword-usage] ${account.key} 검색어 이력을 못 읽었습니다: ${String(error)}`);
    }
  }
  return used;
}
