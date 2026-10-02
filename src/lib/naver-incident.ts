// 보호조치·캡차·세션 만료가 감지된 순간을 증거와 함께 얼려 두는 모듈.
//
// 왜 만들었나(2026-09-05):
//   보호조치가 07-21·07-24·07-25·09-03·09-04·09-05 여섯 번 걸렸는데, 매번 남은 것은
//   "자동 재로그인 실패" 한 줄뿐이었다. 어떤 화면이 떴는지(문구·URL), 그 직전 몇 시간 동안
//   계정이 무엇을 했는지가 남지 않아 원인을 좁히는 데 매번 며칠씩 걸렸고,
//   고객센터에 낼 근거도 없었다.
//
// 남기는 것:
//   1) data/incidents/<타임스탬프>/ 에 screenshot.png · page.html · body.txt · url.txt
//      → 네이버가 실제로 보여준 문구. 문의 근거이자 PROTECTION_PATTERN 보강 재료.
//   2) naver_incidents 행에 그 시점 활동 스냅샷(24시간 접촉 요약 + 6시간 분단위 + 쓰기 건수
//      + 자동화 설정 + 최근 operation_logs)을 JSON으로 얼려 둔다. 나중에 DB가 흘러가도
//      "그때 무슨 일이 있었나"가 보존된다.
//   3) operation_logs에도 한 줄 — 대시보드 현황 패널에서 바로 보이게.
//
// 보안: 저장 직전 자격증명(아이디·비밀번호) 문자열을 마스킹한다. 로그인 페이지 HTML에는
//   보통 값이 실리지 않지만, 증거 파일이 곧 유출 경로가 되는 일은 없어야 한다.

import fs from "node:fs";
import path from "node:path";
import type { Page } from "playwright";
import { dataPath } from "./data-path";
import { db } from "./db";
import { logOperation } from "./operation-log";
import { naverActivityByMinute, summarizeNaverActivity } from "./naver-activity-log";
import { getCredentials } from "./naver-credentials";
import { currentAccountKeyOrNull, listAccounts, runWithAccount } from "./account-context";
import { countNaverWrites, listNaverWriteEvents, type NaverWriteType } from "./naver-write-events";

export type NaverIncidentCode =
  | "protected" // 아이디 보호조치·이용 제한
  | "captcha" // 캡차·2FA·신규기기
  | "bad-credentials"
  | "account-mismatch" // 이 블로그가 아닌 네이버 계정으로 로그인된 세션
  | "session-expired" // 살아 있던 세션이 끊김 — 보호조치의 첫 신호인 경우가 많다
  | "rate-limited" // 네이버가 "제한된 개수" 류로 거절
  | "unknown";

export interface NaverIncidentInput {
  code: NaverIncidentCode;
  detector: string; // 감지 지점 (예: "auto-login/classifyPostLogin")
  message: string;
  jobKind?: string | null;
  page?: Page | null;
  url?: string | null;
}

export interface NaverIncidentRecord {
  id: number;
  occurredAt: string;
  code: NaverIncidentCode;
  detector: string;
  jobKind: string | null;
  message: string;
  url: string | null;
  evidenceDir: string | null;
}

// 같은 사건이 자동화 5종에서 연달아 감지되면 증거 폴더가 5개 생긴다. 짧은 창 안의
// 같은 code는 한 번만 기록한다(첫 감지가 가장 정보량이 많다).
const DEDUPE_WINDOW_MS = 30 * 60 * 1000;

export async function recordNaverIncident(input: NaverIncidentInput): Promise<NaverIncidentRecord | null> {
  try {
    if (recentlyRecorded(input.code)) return null;

    const occurredAt = new Date();
    const stamp = occurredAt.toISOString().replace(/[:.]/g, "-");
    const evidenceDir = dataPath("incidents", `${stamp}_${input.code}`);
    const url = input.url ?? safePageUrl(input.page);

    let savedDir: string | null = null;
    if (input.page) {
      savedDir = await captureEvidence(input.page, evidenceDir);
    }

    const snapshot = buildSnapshot(occurredAt);
    const info = db()
      .prepare(
        `INSERT INTO naver_incidents (code, detector, job_kind, message, url, evidence_dir, snapshot)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.code,
        input.detector,
        input.jobKind ?? null,
        input.message.slice(0, 2000),
        url,
        savedDir,
        JSON.stringify(snapshot)
      );

    logOperation({
      kind: "publish",
      status: "failed",
      message:
        `[네이버 이상 감지: ${input.code}] ${input.detector} — ${input.message.slice(0, 200)}` +
        (savedDir ? ` (증거: ${path.relative(process.cwd(), savedDir)})` : ""),
      detail: {
        incidentId: info.lastInsertRowid,
        code: input.code,
        detector: input.detector,
        url,
        evidenceDir: savedDir,
        // 직전 6시간 접촉 요약만 로그에 — 전체 스냅샷은 naver_incidents.snapshot에 있다.
        recentActivity: snapshot.activity6h,
      },
    });

    return {
      id: Number(info.lastInsertRowid),
      occurredAt: occurredAt.toISOString(),
      code: input.code,
      detector: input.detector,
      jobKind: input.jobKind ?? null,
      message: input.message,
      url,
      evidenceDir: savedDir,
    };
  } catch (err) {
    // 사건 기록 실패가 원래의 실패 처리를 덮으면 안 된다.
    console.warn("[naver-incident] 기록 실패", err);
    return null;
  }
}

function recentlyRecorded(code: NaverIncidentCode): boolean {
  const cutoff = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString().replace("T", " ").slice(0, 19);
  const row = db()
    .prepare(`SELECT 1 FROM naver_incidents WHERE code = ? AND occurred_at >= ? LIMIT 1`)
    .get(code, cutoff);
  return row != null;
}

function safePageUrl(page?: Page | null): string | null {
  try {
    return page ? page.url() : null;
  } catch {
    return null;
  }
}

async function captureEvidence(page: Page, dir: string): Promise<string | null> {
  try {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, "screenshot.png"), fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => "");
    const body = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
    fs.writeFileSync(path.join(dir, "page.html"), redactSecrets(html), "utf8");
    fs.writeFileSync(path.join(dir, "body.txt"), redactSecrets(body), "utf8");
    fs.writeFileSync(path.join(dir, "url.txt"), `${page.url()}\n`, "utf8");
    return dir;
  } catch (err) {
    console.warn("[naver-incident] 증거 저장 실패", err);
    return null;
  }
}

// 증거 파일에 자격증명이 섞여 나가지 않게 마스킹. 복호화 실패는 무시(마스킹 없이 저장).
function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  try {
    const creds = getCredentials();
    if (creds?.password) out = out.split(creds.password).join("***REDACTED***");
    if (creds?.id) out = out.split(creds.id).join("***ID***");
  } catch {
    // 자격증명을 못 읽으면 마스킹 대상도 없다.
  }
  return out;
}

// ── 활동 스냅샷 ─────────────────────────────────────────────────────────

export interface IncidentSnapshot {
  occurredAt: string;
  activity24h: ReturnType<typeof summarizeNaverActivity>;
  activity6h: ReturnType<typeof naverActivityByMinute>;
  writeCounts48h: Record<string, number>;
  automationSchedules: Record<string, unknown>;
  recentOperations: { at: string; kind: string; status: string; message: string }[];
  lastSuccessfulTouch: { at: string; module: string; path: string } | null;
  // 2026-10-02 추가 — 옛 스냅샷에는 없다.
  // 이웃 작업 직후 세션 확인(naver-session.ts checkNaverSessionAfterJob) 최근 기록. "마지막으로 살아 있던
  // 확인"과 "처음 끊긴 확인" 사이가 잠금 시점이다.
  afterJobChecks?: { at: string; module: string; state: string }[];
  // 같은 기기·IP의 다른 계정 24시간 활동 — 계정 간 동시·연속 활동이 위험 요인이었다(09-03 진단).
  otherAccounts24h?: OtherAccountActivity[];
}

export interface OtherAccountActivity {
  key: string;
  touches: number;
  writes: Record<NaverWriteType, number>;
  firstWriteAt: string | null; // KST
  lastWriteAt: string | null; // KST
}

function buildSnapshot(occurredAt: Date): IncidentSnapshot {
  const untilIso = occurredAt.toISOString();
  const since24 = new Date(occurredAt.getTime() - 24 * 3600_000).toISOString();
  const since6 = new Date(occurredAt.getTime() - 6 * 3600_000).toISOString();
  const since48 = new Date(occurredAt.getTime() - 48 * 3600_000).toISOString();

  // 이력 테이블마다 KST/UTC가 달라 naver-write-events가 맞춰 센다(예전엔 전부 UTC로 잘라 9시간 어긋났다).
  const writes = countNaverWrites(listNaverWriteEvents(since48, untilIso));
  const attempts = (() => {
    try {
      const kstSince = new Date(Date.parse(since48) + 9 * 3600_000).toISOString().replace("T", " ").slice(0, 19);
      const row = db()
        .prepare(`SELECT COUNT(*) n FROM neighbor_comment_attempt_history WHERE attempted_at >= ?`)
        .get(kstSince) as { n: number } | undefined;
      return row?.n ?? 0;
    } catch {
      return 0;
    }
  })();

  return {
    occurredAt: untilIso,
    activity24h: summarizeNaverActivity(since24, untilIso),
    activity6h: naverActivityByMinute(since6, untilIso),
    writeCounts48h: {
      likes: writes["search-like"] + writes["feed-like"],
      searchLikes: writes["search-like"],
      feedLikes: writes["feed-like"],
      neighborComments: writes["neighbor-comment"],
      searchComments: writes["search-comment"],
      requests: writes.request,
      commentAttempts: attempts,
      publishes: writes.publish,
    },
    automationSchedules: readAutomationSchedules(),
    recentOperations: readRecentOperations(),
    lastSuccessfulTouch: readLastSuccessfulTouch(),
    afterJobChecks: readAfterJobChecks(),
    otherAccounts24h: readOtherAccounts(since24, untilIso),
  };
}

function readAfterJobChecks(): { at: string; module: string; state: string }[] {
  try {
    return (
      db()
        .prepare(
          `SELECT touched_at AS at, module, note FROM naver_activity_log
            WHERE note LIKE 'after-job:%' ORDER BY id DESC LIMIT 10`
        )
        .all() as { at: string; module: string; note: string }[]
    ).map((row) => ({ at: row.at, module: row.module, state: row.note.slice("after-job:".length) }));
  } catch {
    return [];
  }
}

function readOtherAccounts(sinceIso: string, untilIso: string): OtherAccountActivity[] {
  const self = currentAccountKeyOrNull();
  const out: OtherAccountActivity[] = [];
  try {
    for (const account of listAccounts()) {
      if (account.key === self) continue;
      try {
        out.push(
          runWithAccount(account, () => {
            const events = listNaverWriteEvents(sinceIso, untilIso);
            const touches = summarizeNaverActivity(sinceIso, untilIso).reduce((sum, b) => sum + b.count, 0);
            return {
              key: account.key,
              touches,
              writes: countNaverWrites(events),
              firstWriteAt: events[0]?.at ?? null,
              lastWriteAt: events.at(-1)?.at ?? null,
            };
          })
        );
      } catch {
        // 그 계정 DB를 못 열면 건너뛴다.
      }
    }
  } catch {
    // 계정 레지스트리를 못 읽으면 다른 계정 정보 없이 남긴다.
  }
  return out;
}

function readAutomationSchedules(): Record<string, unknown> {
  try {
    const rows = db()
      .prepare(`SELECT key, value FROM settings WHERE key LIKE 'automation_schedule_%' OR key LIKE 'autopilot_%'`)
      .all() as { key: string; value: string }[];
    const out: Record<string, unknown> = {};
    for (const row of rows) {
      try {
        out[row.key] = JSON.parse(row.value);
      } catch {
        out[row.key] = row.value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function readRecentOperations(): { at: string; kind: string; status: string; message: string }[] {
  try {
    return db()
      .prepare(
        `SELECT created_at AS at, kind, status, substr(message, 1, 200) AS message
           FROM operation_logs ORDER BY id DESC LIMIT 60`
      )
      .all() as { at: string; kind: string; status: string; message: string }[];
  } catch {
    return [];
  }
}

// 보호조치 진단의 핵심 질문 — "세션이 마지막으로 살아 있던 순간이 언제인가".
function readLastSuccessfulTouch(): { at: string; module: string; path: string } | null {
  try {
    const row = db()
      .prepare(
        `SELECT touched_at AS at, module, path
           FROM naver_activity_log
          WHERE status BETWEEN 200 AND 299 AND kind <> 'login'
          ORDER BY id DESC LIMIT 1`
      )
      .get() as { at: string; module: string; path: string } | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

// ── 조회 ────────────────────────────────────────────────────────────────

export function listNaverIncidents(limit = 20): (NaverIncidentRecord & { snapshot: IncidentSnapshot | null })[] {
  const rows = db()
    .prepare(
      `SELECT id, occurred_at AS occurredAt, code, detector, job_kind AS jobKind, message, url,
              evidence_dir AS evidenceDir, snapshot
         FROM naver_incidents ORDER BY id DESC LIMIT ?`
    )
    .all(limit) as (NaverIncidentRecord & { snapshot: string | null })[];
  return rows.map((row) => ({
    ...row,
    snapshot: row.snapshot ? (JSON.parse(row.snapshot) as IncidentSnapshot) : null,
  }));
}
