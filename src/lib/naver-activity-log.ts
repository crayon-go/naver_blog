// 네이버 접촉 로그 — "언제 어떤 자동화가 네이버를 몇 번 두드렸는가"를 남긴다.
//
// 왜 만들었나(2026-09-05):
//   보호조치가 3일 연속 걸렸는데 operation_logs에는 자동화의 "시작/완료"만 있어서
//   05:40 성과 수집 성공 → 11:15 보호조치 발견 사이가 통째로 공백이었다. 그 사이 네이버를
//   두드린 게 있었는지, 아니면 05:37~05:40 수집 버스트가 마지막 접촉이었는지 구분할 수 없었다.
//   접촉 단위 로그가 없으면 "활동량이 원인"이라는 가설을 검증할 수도, 반증할 수도 없다.
//
// 설계:
//   - Playwright BrowserContext의 response 이벤트를 한 번 붙여 두면 그 컨텍스트의 모든 접촉이
//     자동으로 기록된다. 호출부마다 계측을 심지 않아도 되고, 새 자동화도 attach 한 줄이면 끝난다.
//   - 정적 리소스(이미지·CSS·JS·폰트)와 텔레메트리(nlog·wcs·lcs 등)는 버린다. 남기는 것은
//     문서 네비게이션과 xhr/fetch뿐 — 하루 1,000~3,000행 규모.
//   - 쓰기 행위(하트·댓글·신청·발행)는 경로 패턴으로 kind='write'로 승격한다. 계정 리스크는
//     읽기보다 쓰기 밀도가 좌우하므로 리포트에서 따로 세야 한다.
//   - 실패는 전부 삼킨다. 로그가 본 작업을 막으면 안 된다.

import type { BrowserContext } from "playwright";
import { db } from "./db";

export type NaverTouchKind = "doc" | "api" | "write" | "login" | "other";

export interface NaverTouchInput {
  module: string;
  jobKind?: string | null;
  kind: NaverTouchKind;
  method?: string | null;
  url: string;
  status?: number | null;
  note?: string | null;
}

export interface NaverTouchRow {
  id: number;
  touchedAt: string; // UTC
  module: string;
  jobKind: string | null;
  kind: NaverTouchKind;
  method: string | null;
  host: string;
  path: string;
  url: string;
  status: number | null;
  note: string | null;
}

// 남길 가치가 없는 호스트 — 로그·통계·광고·정적 CDN. 계정 활동 신호와 무관하고 양만 늘린다.
const NOISE_HOST =
  /(^|\.)(nlog|wcs|lcs|siape|veta|nsp|cc|ssl\.pstatic|static|pstatic|naver\.net)\b|googletagmanager|doubleclick/i;

// 쓰기 행위로 보는 경로. 네이버 엔드포인트 실측 기준(하트·댓글·서로이웃·발행).
const WRITE_PATH =
  /(SympathyPost|sympathy|LikeIt|likeItContent|CommentWrite|comment\/(add|write)|BuddyAddForm|buddy\/?add|BuddyMeAdd|PostWriteForm|WriteForm|blogSave|post\/save|Reserve)/i;

const LOGIN_PATH = /nidlogin|nid\.naver\.com/i;

const MAX_URL = 300;

function insert(): import("better-sqlite3").Statement {
  return db().prepare(
    `INSERT INTO naver_activity_log (module, job_kind, kind, method, host, path, url, status, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
}

export function recordNaverTouch(input: NaverTouchInput): void {
  try {
    const parsed = safeUrl(input.url);
    if (!parsed) return;
    insert().run(
      input.module,
      input.jobKind ?? null,
      input.kind,
      input.method ?? null,
      parsed.host,
      parsed.path,
      input.url.slice(0, MAX_URL),
      input.status ?? null,
      input.note ?? null
    );
  } catch (err) {
    console.warn("[naver-activity-log] write failed", err);
  }
}

function safeUrl(raw: string): { host: string; path: string } | null {
  try {
    const u = new URL(raw);
    return { host: u.host, path: `${u.host}${normalizePath(u.pathname)}` };
  } catch {
    return null;
  }
}

// 경로에 박힌 토큰·ID를 ':id'로 접는다. 두 가지 이유:
//   ① 그룹 집계가 가능해진다(/dynamicEcKey/<토큰>이 매번 다른 경로로 세지면 요약이 무의미).
//   ② 세션 토큰이 로그에 그대로 남지 않는다.
function normalizePath(pathname: string): string {
  return pathname
    .split("/")
    .map((seg) => (seg.length > 24 || /^\d{6,}$/.test(seg) ? ":id" : seg))
    .join("/");
}

// 브라우저 없이 fetch()로 네이버를 두드리는 경로(검색 노출 체크·검색 피더 등)용 직접 기록.
export function recordNaverFetch(module: string, url: string, status?: number | null, jobKind?: string | null): void {
  recordNaverTouch({ module, jobKind, kind: classifyPath(url, "api"), method: "GET", url, status });
}

// 판정은 host+pathname만 본다. 쿼리스트링에는 `url=...nidlogin...` 같은 리다이렉트 대상이 실려
// 광고 호출까지 login으로 오분류된다(2026-09-05 자체 점검에서 실측).
function classifyPath(url: string, fallback: NaverTouchKind): NaverTouchKind {
  const parsed = safeUrl(url);
  const target = parsed ? parsed.path : url;
  if (WRITE_PATH.test(target)) return "write";
  if (LOGIN_PATH.test(target)) return "login";
  return fallback;
}

// 컨텍스트에 접촉 로깅을 붙인다. 반환값을 호출하면 떼어낸다(보통 컨텍스트를 닫으면 되므로 생략 가능).
export function attachNaverActivityLog(
  context: BrowserContext,
  opts: { module: string; jobKind?: string | null }
): () => void {
  const onResponse = (res: import("playwright").Response) => {
    try {
      const req = res.request();
      const type = req.resourceType();
      // 문서 네비게이션과 데이터 호출만. 정적 리소스는 계정 활동 신호가 아니다.
      if (type !== "document" && type !== "xhr" && type !== "fetch") return;
      const url = res.url();
      if (!/(^|\.)naver\.com/.test(hostOf(url))) return;
      if (NOISE_HOST.test(hostOf(url))) return;
      recordNaverTouch({
        module: opts.module,
        jobKind: opts.jobKind ?? null,
        kind: classifyPath(url, type === "document" ? "doc" : "api"),
        method: req.method(),
        url,
        status: res.status(),
      });
    } catch {
      // 리스너 예외가 페이지 동작을 흔들지 않게 삼킨다.
    }
  };
  context.on("response", onResponse);
  return () => context.off("response", onResponse);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// ── 조회 ────────────────────────────────────────────────────────────────

export function listNaverActivity(opts: { sinceIso: string; untilIso?: string; limit?: number }): NaverTouchRow[] {
  const rows = db()
    .prepare(
      `SELECT id, touched_at AS touchedAt, module, job_kind AS jobKind, kind, method, host, path, url, status, note
         FROM naver_activity_log
        WHERE touched_at >= ? AND touched_at <= ?
        ORDER BY id DESC
        LIMIT ?`
    )
    .all(sqlTs(opts.sinceIso), sqlTs(opts.untilIso ?? new Date().toISOString()), opts.limit ?? 500) as NaverTouchRow[];
  return rows;
}

export interface ActivityBucket {
  module: string;
  kind: NaverTouchKind;
  count: number;
  firstAt: string;
  lastAt: string;
}

export function summarizeNaverActivity(sinceIso: string, untilIso?: string): ActivityBucket[] {
  return db()
    .prepare(
      `SELECT module, kind, COUNT(*) AS count, MIN(touched_at) AS firstAt, MAX(touched_at) AS lastAt
         FROM naver_activity_log
        WHERE touched_at >= ? AND touched_at <= ?
        GROUP BY module, kind
        ORDER BY count DESC`
    )
    .all(sqlTs(sinceIso), sqlTs(untilIso ?? new Date().toISOString())) as ActivityBucket[];
}

// 분 단위 히스토그램 — "정각에 몰린 버스트"를 눈으로 보기 위한 것.
export interface ActivityMinute {
  minute: string; // 'YYYY-MM-DD HH:MM' (KST)
  count: number;
  writes: number;
  modules: string;
}

export function naverActivityByMinute(sinceIso: string, untilIso?: string): ActivityMinute[] {
  return db()
    .prepare(
      `SELECT strftime('%Y-%m-%d %H:%M', touched_at, '+9 hours') AS minute,
              COUNT(*) AS count,
              SUM(CASE WHEN kind = 'write' THEN 1 ELSE 0 END) AS writes,
              GROUP_CONCAT(DISTINCT module) AS modules
         FROM naver_activity_log
        WHERE touched_at >= ? AND touched_at <= ?
        GROUP BY minute
        ORDER BY minute`
    )
    .all(sqlTs(sinceIso), sqlTs(untilIso ?? new Date().toISOString())) as ActivityMinute[];
}

// touched_at은 CURRENT_TIMESTAMP 형식('YYYY-MM-DD HH:MM:SS', UTC)이라 ISO의 'T'/'Z'를 맞춰준다.
// (operation_logs와 같은 형식 — 여기서 형식이 어긋나면 비교가 조용히 전부 참/거짓이 된다.)
function sqlTs(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z?$/, "").replace("Z", "").slice(0, 19);
}

// 오래된 접촉 로그 삭제. 접촉은 하루 수천 행이라 무한 보관할 이유가 없다.
export function pruneNaverActivity(keepDays = 30): number {
  const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
  const info = db().prepare(`DELETE FROM naver_activity_log WHERE touched_at < ?`).run(sqlTs(cutoff));
  return info.changes;
}
