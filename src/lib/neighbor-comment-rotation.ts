// 서로이웃 댓글 "전체 순회(rotation)" 상태 관리.
//
// 왜 필요한가 (2026-08-25 실측):
//   이웃 2,346명인데 댓글 자동화는 목록 상단부터 하루 50명만 돌았다. 목록 정렬이
//   업데이트순이든 이웃추가순이든 매번 같은 상단 집단이 잡혀서, 실제로 댓글을 받은
//   이웃은 1,160명(전체의 49%)뿐이고 그 중 484명은 딱 1번, 어떤 이웃은 15번 받았다.
//   품앗이 관점에서 최악의 배분이다.
//
// 해결: 매 실행마다 이웃 명부 전체를 모아 "가장 오래 안 간 순서"로 세운다.
//   하루 50개면 2,346명 ÷ 50 ≈ 47일에 한 바퀴가 돌고, 같은 사람이 두 바퀴 안에
//   두 번 잡히는 일이 구조적으로 사라진다.
//
// 큐를 두 갈래로 나눠 섞는 이유 (2026-08-26):
//   미방문을 그냥 명부 순서(이웃추가순 = 최신 먼저)로 두면 신규 이웃이 항상 큐
//   맨 앞을 차지한다. 서로이웃 신청 자동화가 하루 70~80건, 수락률 26%라 신규
//   이웃이 하루 약 21명 늘어난다 — 목표가 20~30개면 신규만으로 예산이 소진되고
//   오래된 미방문 1,188명은 영구 대기한다(한 바퀴가 안 돈다).
//   그래서 예산을 나눈다: 신규 몫(기본 30%)은 최근 이웃이 된 미방문에게,
//   나머지(70%)는 오래된 미방문 → 방문이 오래된 순으로 간다. 신규 답례 인사의
//   적시성과 백로그 청산을 동시에 잡는다.
//
// 방문 이력의 단일 진실 원천은 neighbor_comment_attempt_history다. 댓글 성공만이
// 아니라 '새 글 없음'·'건너뜀'·'실패'도 방문으로 취급한다 — 그러지 않으면 댓글을
// 못 단 이웃이 큐 앞에 영구히 남아 순회가 그 자리에서 멈춘다.

import { db, setSetting } from "./db";

const ROSTER_SETTING_KEY = "neighbor_buddy_roster";

export interface BuddyRosterCache {
  fetchedAt: string;
  /** 네이버 이웃목록 화면이 표시한 총원(파싱 실패 시 null). */
  total: number | null;
  blogIds: string[];
}

export function loadBuddyRoster(): BuddyRosterCache | null {
  const row = db().prepare("SELECT value FROM settings WHERE key = ?").get(ROSTER_SETTING_KEY) as
    | { value: string }
    | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as BuddyRosterCache;
    if (!Array.isArray(parsed.blogIds)) return null;
    return { fetchedAt: parsed.fetchedAt, total: parsed.total ?? null, blogIds: parsed.blogIds };
  } catch {
    return null;
  }
}

export function saveBuddyRoster(blogIds: string[], total: number | null): void {
  const payload: BuddyRosterCache = {
    fetchedAt: new Date().toISOString(),
    total,
    blogIds,
  };
  setSetting(ROSTER_SETTING_KEY, JSON.stringify(payload));
}

/** blogId → 마지막 서로이웃 댓글 방문 시각(로컬 문자열). 정렬 비교는 문자열 사전순으로 충분하다. */
export function lastNeighborVisitMap(): Map<string, string> {
  const rows = db()
    .prepare(
      `SELECT blog_id, MAX(attempted_at) AS last_at
       FROM neighbor_comment_attempt_history
       WHERE source = 'neighbor'
       GROUP BY blog_id`
    )
    .all() as { blog_id: string; last_at: string }[];
  return new Map(rows.map((r) => [r.blog_id, r.last_at]));
}

/** 신규 이웃(최근에 이웃이 된 미방문)에게 배정하는 기본 예산 비율. */
export const DEFAULT_FRESH_SHARE = 0.3;

export function normalizeFreshShare(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_FRESH_SHARE;
  return Math.min(1, Math.max(0, n));
}

/**
 * 순회 순서로 재정렬. 두 큐를 freshShare 비율로 번갈아 뽑는다.
 *   신규 큐  : 미방문 중 최근에 이웃이 된 순 (입력이 이웃추가순=최신 먼저라는 전제)
 *   백로그 큐: 미방문 중 오래 전에 이웃이 된 순 → 그 다음 마지막 방문이 오래된 순
 * 두 큐는 같은 미방문 집합을 양끝에서 당기므로 중간에서 만나 자연히 소진된다.
 * freshShare=0이면 전부 백로그 순서(=오래된 순), 1이면 종전처럼 신규 우선이 된다.
 */
export function orderByRotation(
  blogIds: string[],
  lastVisit: Map<string, string>,
  freshShare: number = DEFAULT_FRESH_SHARE
): string[] {
  const never: string[] = [];
  const visited: { blogId: string; at: string }[] = [];
  for (const blogId of blogIds) {
    const at = lastVisit.get(blogId);
    if (at) visited.push({ blogId, at });
    else never.push(blogId);
  }
  visited.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  const share = normalizeFreshShare(freshShare);
  const fresh = never;
  const backlog = [...never].reverse().concat(visited.map((v) => v.blogId));
  const total = never.length + visited.length;

  const out: string[] = [];
  const used = new Set<string>();
  let fi = 0;
  let bi = 0;
  let credit = 0;
  const nextUnused = (list: string[], from: number) => {
    let i = from;
    while (i < list.length && used.has(list[i])) i++;
    return i;
  };

  while (out.length < total) {
    credit += share;
    if (credit >= 1) {
      fi = nextUnused(fresh, fi);
      if (fi < fresh.length) {
        out.push(fresh[fi]);
        used.add(fresh[fi]);
        fi++;
        credit -= 1;
        continue;
      }
      credit = 0; // 신규 큐 소진 — 빚을 쌓아둘 이유가 없다.
    }
    bi = nextUnused(backlog, bi);
    if (bi >= backlog.length) break; // 백로그 소진 = 남은 미방문도 없음(양끝에서 만났다)
    out.push(backlog[bi]);
    used.add(backlog[bi]);
    bi++;
  }
  return out;
}

/**
 * 이 글에 이미 댓글을 단 적이 있는지. 같은 글 재댓글 방지의 최종 판정.
 *
 * neighbor_comment_history(블로그당 1행, 최신 댓글만)는 덮어쓰기 구조라
 * 이전 바퀴에 단 글이 기억에서 사라진다. 이 표는 모든 시도를 남기므로
 * "며칠 전 그 글에 이미 달았다"를 몇 바퀴가 지나도 알 수 있다.
 * source를 가리지 않는 이유: 검색 댓글로 이미 단 글에 또 다는 것도 막아야 한다.
 */
export function hasCommentedOnPost(blogId: string, logNo: string): boolean {
  const row = db()
    .prepare(
      `SELECT 1 FROM neighbor_comment_attempt_history
       WHERE blog_id = ? AND log_no = ? AND status = 'commented'
       LIMIT 1`
    )
    .get(blogId, logNo);
  return Boolean(row);
}

export interface NeighborRotationStatus {
  /** 마지막으로 수집한 이웃 명부 크기. */
  roster: number;
  /** 네이버 화면이 표시한 총원(참고용). */
  rosterTotal: number | null;
  rosterFetchedAt: string | null;
  /** 명부 중 한 번도 댓글 방문을 받지 않은 이웃 수. */
  neverVisited: number;
  /** 최근 30일 안에 방문한 이웃 수. */
  visited30d: number;
  /** 명부 중 방문 이력이 있는 이웃의 가장 오래된 마지막 방문 시각. */
  oldestVisitAt: string | null;
}

/** UI 표시용 순회 현황. 브라우저를 띄우지 않고 캐시된 명부 + 방문 이력만 본다. */
export function neighborRotationStatus(): NeighborRotationStatus {
  const cache = loadBuddyRoster();
  const lastVisit = lastNeighborVisitMap();
  if (!cache) {
    return { roster: 0, rosterTotal: null, rosterFetchedAt: null, neverVisited: 0, visited30d: 0, oldestVisitAt: null };
  }
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  let neverVisited = 0;
  let visited30d = 0;
  let oldestVisitAt: string | null = null;
  for (const blogId of cache.blogIds) {
    const at = lastVisit.get(blogId);
    if (!at) {
      neverVisited++;
      continue;
    }
    if (at.slice(0, 10) >= cutoff) visited30d++;
    if (!oldestVisitAt || at < oldestVisitAt) oldestVisitAt = at;
  }
  return {
    roster: cache.blogIds.length,
    rosterTotal: cache.total,
    rosterFetchedAt: cache.fetchedAt,
    neverVisited,
    visited30d,
    oldestVisitAt,
  };
}
