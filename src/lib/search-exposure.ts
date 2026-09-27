// 발행 글 검색 노출 체크 — 저품질(검색 누락) 조기 경보.
//
// 발행 24시간 이후의 글을 대상으로 네이버 블로그탭에서 제목으로 검색해
// 내 블로그 글이 결과에 잡히는지 확인한다. 결과를
// search_exposure_checks에 일자별로 기록해 "누락률" 시계열을 만든다.
// 누락률이 오르면 발행량 감축·중복 정리 같은 저품질 대응의 트리거가 된다.
//
// 확인 방식: 블로그탭 HTML에서 blog.naver.com/{내blogId}/{logNo} 링크 존재 여부.
// 제목 완전일치 검색이라 노출 판정이 보수적(누락 오탐 가능) — 제목 검색에서도
// 안 잡히면 일반 키워드에서는 더더욱 노출이 없다고 봐야 하므로 경보 지표로는 충분.

import { db } from "./db";
import { recordNaverFetch } from "./naver-activity-log";
import { DESKTOP_UA_FALLBACK } from "./browser-ua";
import { requireBlogId } from "./blog-identity";
import { logOperation } from "./operation-log";
import { currentAccountKey } from "./account-context";

const SEARCH_TIMEOUT = 8_000;

export interface SearchExposureResult {
  checked: number;
  exposed: number;
  missing: number;
}

function todayLocal(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

interface ExposureTarget {
  draftId: number;
  title: string;
  url: string;
  logNo: string | null;
}

// 발행 24시간 경과 ~ 30일 이내 글 중, 오늘 아직 체크 안 한 글.
// 최근 발행분 우선 — 신규 글의 노출 여부가 가장 중요한 신호다.
function fetchTargets(limit: number): ExposureTarget[] {
  const today = todayLocal();
  const rows = db()
    .prepare(
      `WITH latest_draft AS (
         SELECT topic_id, MAX(id) AS draft_id FROM drafts GROUP BY topic_id
       )
       SELECT ld.draft_id AS draftId, d.title AS title, ps.naver_post_url AS url
       FROM topics t
       JOIN latest_draft ld ON ld.topic_id = t.id
       JOIN drafts d ON d.id = ld.draft_id
       JOIN publish_schedules ps ON ps.draft_id = ld.draft_id
       WHERE t.status = 'published'
         AND ps.naver_post_url IS NOT NULL AND ps.naver_post_url <> ''
         AND ps.submitted_at IS NOT NULL
         AND julianday('now') - julianday(ps.submitted_at) BETWEEN 1 AND 30
         AND NOT EXISTS (
           SELECT 1 FROM search_exposure_checks sec
           WHERE sec.draft_id = ld.draft_id AND sec.checked_date = ?
         )
       ORDER BY ps.submitted_at DESC
       LIMIT ?`
    )
    .all(today, limit) as { draftId: number; title: string; url: string }[];
  return rows.map((r) => ({
    draftId: r.draftId,
    title: r.title,
    url: r.url,
    logNo: r.url.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ?? r.url.match(/[?&]logNo=(\d+)/)?.[1] ?? null,
  }));
}

async function checkOne(target: ExposureTarget): Promise<boolean | null> {
  try {
    const url = `https://search.naver.com/search.naver?where=blog&sm=tab_jum&query=${encodeURIComponent(target.title)}`;
    // Node 기본 UA(undici)로 나가던 요청 — 브라우저 UA·언어 헤더를 갖춰 다른 자동화와 지문을 맞춘다(2026-09-03).
    const res = await fetch(url, {
      headers: {
        "User-Agent": DESKTOP_UA_FALLBACK,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7",
        Referer: "https://www.naver.com/",
      },
      signal: AbortSignal.timeout(SEARCH_TIMEOUT),
    });
    // 브라우저 없이 나가는 요청도 같은 IP·같은 계정 활동으로 집계된다 — 접촉 로그에 남긴다.
    recordNaverFetch("search-exposure", url, res.status);
    if (!res.ok) return null; // 요청 실패는 "누락"이 아니라 "측정 불가" — 기록하지 않는다
    const html = await res.text();
    if (target.logNo && html.includes(`${requireBlogId()}/${target.logNo}`)) return true;
    // logNo 표기가 다른 형태(PostView 쿼리형)로 실릴 수 있어 blogId 단독 매치도 인정
    if (target.logNo && html.includes(`logNo=${target.logNo}`)) return true;
    return html.includes(`blog.naver.com/${requireBlogId()}`);
  } catch {
    return null;
  }
}

// 실행 트리거(2026-07-03 변경): 매일 정시 ticker가 아니라 "대시보드 새로고침 시 +
// 마지막 체크가 REFRESH_GAP_HOURS 이상 지났을 때"만 백그라운드로 돈다
// (maybeCheckSearchExposure). 정시 반복 실행은 패턴이 된다는 사용자 판단.
// 참고: 이 체크는 로그인 세션을 쓰지 않는 익명 검색 요청이라 계정과는 무관하다.
// 2026-09-03: 20 → 36시간, 회당 20 → 12건. 노출 추세는 며칠 단위로 봐도 충분하다.
const REFRESH_GAP_HOURS = 36;
const CHECK_LIMIT = 12;
// 계정별 실행 중 표시 — 체크 대상(내 글)과 이력이 계정 DB마다 따로다.
const exposureRunning = new Set<string>();

function lastCheckedAt(): string | null {
  const row = db()
    .prepare("SELECT MAX(checked_at) AS at FROM search_exposure_checks")
    .get() as { at: string | null };
  return row.at;
}

// 조건 충족 시에만 백그라운드로 노출 체크를 시작한다(fire-and-forget).
// 조건: 마지막 체크로부터 REFRESH_GAP_HOURS 경과(또는 체크 이력 없음) + 미실행 중.
export function maybeCheckSearchExposure(): { started: boolean; reason: string } {
  const account = currentAccountKey();
  if (exposureRunning.has(account)) return { started: false, reason: "이미 실행 중" };
  const last = lastCheckedAt();
  if (last) {
    const elapsedH = (Date.now() - new Date(`${last}Z`).getTime()) / 3_600_000;
    if (elapsedH < REFRESH_GAP_HOURS) {
      return { started: false, reason: `마지막 체크 ${Math.round(elapsedH)}시간 전 (기준 ${REFRESH_GAP_HOURS}시간)` };
    }
  }
  exposureRunning.add(account);
  checkSearchExposure(CHECK_LIMIT)
    .catch((err) => console.warn("[search-exposure] 체크 실패:", err instanceof Error ? err.message : err))
    .finally(() => {
      exposureRunning.delete(account);
    });
  return { started: true, reason: "노출 체크 시작(백그라운드)" };
}

// 요청 간 5~12초 간격.
export async function checkSearchExposure(limit = CHECK_LIMIT): Promise<SearchExposureResult> {
  const targets = fetchTargets(limit);
  const today = todayLocal();
  let exposed = 0;
  let missing = 0;
  const upsert = db().prepare(
    `INSERT INTO search_exposure_checks (draft_id, naver_post_url, query, exposed, checked_date)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(draft_id, checked_date) DO UPDATE SET exposed = excluded.exposed, checked_at = CURRENT_TIMESTAMP`
  );
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const result = await checkOne(target);
    if (result != null) {
      upsert.run(target.draftId, target.url, target.title, result ? 1 : 0, today);
      if (result) exposed++;
      else missing++;
    }
    if (i < targets.length - 1) {
      await new Promise((r) => setTimeout(r, 5000 + Math.floor(Math.random() * 7000)));
    }
  }
  const checked = exposed + missing;
  if (checked > 0) {
    const missRate = Math.round((missing / checked) * 100);
    logOperation({
      kind: "publish",
      status: missRate >= 50 ? "warn" : "success",
      message: `검색 노출 체크: ${checked}건 중 노출 ${exposed}, 누락 ${missing} (누락률 ${missRate}%)`,
      detail: { checked, exposed, missing, missRate },
    });
  }
  return { checked, exposed, missing };
}

// 최근 N일 누락률 요약 — 대시보드/autopilot 판단용.
export function getExposureSummary(days = 7): { checked: number; exposed: number; missing: number; missRate: number | null } {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS checked, SUM(exposed) AS exposed
       FROM search_exposure_checks
       WHERE checked_date >= date('now', ?)`
    )
    .get(`-${days} days`) as { checked: number; exposed: number | null };
  const checked = row.checked;
  const exposed = row.exposed ?? 0;
  const missing = checked - exposed;
  return { checked, exposed, missing, missRate: checked > 0 ? Math.round((missing / checked) * 100) : null };
}
