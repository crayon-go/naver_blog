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
//
// 2026-10-02 수정(보호조치 진단 중 발견):
//   - 그동안 write로 잡힌 것은 전부 폼 화면(BuddyAddForm·PostWriteForm) GET이었고, 진짜 쓰기 —
//     댓글 등록(web_naver_create_json.json)·신청 완료(rego/*CompleteAsync)·발행(RabbitWrite) — 는
//     경로 접기(':id')에 먼저 뭉개지거나 패턴에 없어 0건이었다. 판정을 접기 전 원본 경로로 옮기고
//     패턴을 실측 엔드포인트로 바꿨다.
//   - 공감 API(apis.naver.com/blogserver/like/v1)는 xhr/fetch가 아닌 요청으로 나가 아예 안 남았다.
//     쓰기 경로에 걸리는 요청은 리소스 종류를 가리지 않고 남긴다(종류는 note에 적는다).
//   - 행마다 실행 주체(run_trigger: 수동·자동·CLI, run-trigger.ts)와 작업(job_kind: 네이버 작업 락의
//     owner)을 자동으로 채운다. 호출부가 따로 넘기지 않아도 된다.
//
// 2026-10-06 수정(하루 복기 중 발견):
//   - 공감 수 조회(apis.naver.com/blogserver/like/v1/search/contents, GET)는 글 화면·세션 확인·발행
//     화면을 열 때마다 나가는 읽기인데 공감 API 패턴에 같이 걸려 write로 세졌다. 하트를 하나도 안 누른
//     날도 write의 60%가 이것이었다(10-06 호두방정 230건 중 약 140건). 조회 경로는 쓰기에서 뺀다.

import type { BrowserContext } from "playwright";
import { db } from "./db";
import { currentNaverOperationOwner } from "./naver-operation-lock";
import { currentRunTrigger, type RunTrigger } from "./run-trigger";

export type NaverTouchKind = "doc" | "api" | "write" | "login" | "other";

export interface NaverTouchInput {
  module: string;
  jobKind?: string | null;
  kind: NaverTouchKind;
  method?: string | null;
  url: string;
  status?: number | null;
  note?: string | null;
  // 비우면 현재 컨텍스트(run-trigger ALS)에서 채운다.
  runTrigger?: RunTrigger | null;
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
  runTrigger: RunTrigger | null;
}

// 남길 가치가 없는 호스트 — 로그·통계·광고·정적 CDN. 계정 활동 신호와 무관하고 양만 늘린다.
const NOISE_HOST =
  /(^|\.)(nlog|wcs|lcs|siape|veta|nsp|cc|ssl\.pstatic|static|pstatic|naver\.net)\b|googletagmanager|doubleclick/i;

// 쓰기 행위로 보는 경로 — host+원본 pathname에 대고 본다. 2026-10-02 접촉 로그 실측 기준.
// 폼 화면(BuddyAddForm·PostWriteForm)은 읽기다. 예전엔 이것들만 write로 세고 진짜 쓰기는 놓쳤다.
const WRITE_PATHS: RegExp[] = [
  /^apis\.naver\.com\/commentBox\/cbox\/web_naver_create_json/i, // 댓글 등록
  /^apis\.naver\.com\/blogserver\/like\/v1\/(?!search\/)/i, // 공감(하트) — naver-like-button.ts의 LIKE_API. search/는 공감 수 조회(읽기)
  /\/rego\/(BothBuddyInviteComplete|BuddyAddComplete)Async\.naver/i, // 서로이웃·이웃 신청 완료
  /^blog\.naver\.com\/RabbitWrite\.naver/i, // 글 발행(예약 포함)
  /^admin\.blog\.naver\.com\/BuddyInvite(Multi)?Cancel\.naver/i, // 보낸 서로이웃 신청 취소
  /^admin\.blog\.naver\.com\/BuddyDelete\.naver/i, // 이웃·서로이웃 삭제(활동 없는 이웃 정리)
];

const LOGIN_PATH = /nidlogin|nid\.naver\.com/i;

const MAX_URL = 300;

function insert(): import("better-sqlite3").Statement {
  return db().prepare(
    `INSERT INTO naver_activity_log (module, job_kind, kind, method, host, path, url, status, note, run_trigger)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
}

export function recordNaverTouch(input: NaverTouchInput): void {
  try {
    const parsed = safeUrl(input.url);
    if (!parsed) return;
    insert().run(
      input.module,
      input.jobKind ?? currentNaverOperationOwner(),
      input.kind,
      input.method ?? null,
      parsed.host,
      parsed.path,
      input.url.slice(0, MAX_URL),
      input.status ?? null,
      input.note ?? null,
      input.runTrigger ?? currentRunTrigger()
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
  recordNaverTouch({ module, jobKind, kind: classifyNaverPath(url, "api", "GET"), method: "GET", url, status });
}

// 판정은 host+pathname만 본다. 쿼리스트링에는 `url=...nidlogin...` 같은 리다이렉트 대상이 실려
// 광고 호출까지 login으로 오분류된다(2026-09-05 자체 점검에서 실측).
// ':id' 접기 전 원본 경로로 본다 — 접은 뒤에는 web_naver_create_json.json(25자 초과)이 ':id'가 된다.
export function classifyNaverPath(url: string, fallback: NaverTouchKind, method?: string | null): NaverTouchKind {
  const target = rawTarget(url);
  // CORS 사전 요청은 쓰기가 아니다(같은 쓰기가 두 번 세진다).
  if (method?.toUpperCase() !== "OPTIONS" && isWritePath(target)) return "write";
  if (LOGIN_PATH.test(target)) return "login";
  return fallback;
}

function isWritePath(target: string): boolean {
  return WRITE_PATHS.some((pattern) => pattern.test(target));
}

function rawTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return url;
  }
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
      const url = res.url();
      const method = req.method();
      const isData = type === "document" || type === "xhr" || type === "fetch";
      // 문서 네비게이션과 데이터 호출만. 정적 리소스는 계정 활동 신호가 아니다 — 단, 쓰기 경로는
      // 리소스 종류와 무관하게 남긴다(공감 API는 xhr/fetch가 아니어서 2026-10-02까지 0건이었다).
      const kind = classifyNaverPath(url, type === "document" ? "doc" : "api", method);
      if (!isData && kind !== "write") return;
      if (!/(^|\.)naver\.com/.test(hostOf(url))) return;
      if (NOISE_HOST.test(hostOf(url))) return;
      recordNaverTouch({
        module: opts.module,
        jobKind: opts.jobKind ?? null,
        kind,
        method,
        url,
        status: res.status(),
        note: isData ? null : `resource:${type}`,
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
      `SELECT id, touched_at AS touchedAt, module, job_kind AS jobKind, kind, method, host, path, url, status, note,
              run_trigger AS runTrigger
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
  // 수동·자동·CLI가 섞이면 'manual,schedule'처럼 이어 붙는다. 2026-10-02 이전 행은 비어 있다.
  triggers: string | null;
  count: number;
  firstAt: string;
  lastAt: string;
}

export function summarizeNaverActivity(sinceIso: string, untilIso?: string): ActivityBucket[] {
  return db()
    .prepare(
      `SELECT module, kind, GROUP_CONCAT(DISTINCT run_trigger) AS triggers,
              COUNT(*) AS count, MIN(touched_at) AS firstAt, MAX(touched_at) AS lastAt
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
  triggers: string | null;
}

export function naverActivityByMinute(sinceIso: string, untilIso?: string): ActivityMinute[] {
  return db()
    .prepare(
      `SELECT strftime('%Y-%m-%d %H:%M', touched_at, '+9 hours') AS minute,
              COUNT(*) AS count,
              SUM(CASE WHEN kind = 'write' THEN 1 ELSE 0 END) AS writes,
              GROUP_CONCAT(DISTINCT module) AS modules,
              GROUP_CONCAT(DISTINCT run_trigger) AS triggers
         FROM naver_activity_log
        WHERE touched_at >= ? AND touched_at <= ?
        GROUP BY minute
        ORDER BY minute`
    )
    .all(sqlTs(sinceIso), sqlTs(untilIso ?? new Date().toISOString())) as ActivityMinute[];
}

// touched_at은 CURRENT_TIMESTAMP 형식('YYYY-MM-DD HH:MM:SS', UTC)이라 ISO의 'T'/'Z'를 맞춰준다.
// (operation_logs와 같은 형식 — 여기서 형식이 어긋나면 비교가 조용히 전부 참/거짓이 된다.)
export function sqlTs(iso: string): string {
  return iso.replace("T", " ").replace(/\.\d+Z?$/, "").replace("Z", "").slice(0, 19);
}

// 오래된 접촉 로그 삭제. 접촉은 하루 수천 행이라 무한 보관할 이유가 없다.
export function pruneNaverActivity(keepDays = 30): number {
  const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
  const info = db().prepare(`DELETE FROM naver_activity_log WHERE touched_at < ?`).run(sqlTs(cutoff));
  return info.changes;
}
