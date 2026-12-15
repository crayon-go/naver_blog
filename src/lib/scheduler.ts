// review_done 초안을 가용 슬롯에 분배해 publish_schedules에 INSERT.
//
// 설계:
//   - 매일 capacity N = daily_publish_count (고정)
//   - 시간 창(출근 06:30~09:30 / 점심 11:00~13:00 / 낮 14:00~17:00 / 저녁 18:00~22:00)에
//     WINDOW_FILL_ORDER 순서로 배정하고, 같은 창에 2건 이상이면 창을 등분해 벌린다.
//     각 구간에서 10분 그리드 랜덤 1개. 하루 8건 = 출근3·점심2·저녁2·낮1.
//   - 같은 날 두 글은 최소 MIN_GAP_MIN 떨어진다.
//   - 주 1일 휴무: 주차 해시로 정해지는 요일은 발행을 건너뛴다(매일 정속 발행의
//     기계 패턴 완화 — 네이버 AI 양산 탐지 대응). 결정적이라 재실행에도 같은 날이 쉰다.
//     계정마다 요일을 다르게 민다(2026-10-06) — 같은 IP의 계정들이 같은 날 함께 쉬지 않게.
//   - 다른 계정의 예약 시각에서 CROSS_ACCOUNT_GAP_MIN 이상 떨어진 시각을 우선 고른다(2026-10-06).
//     계정마다 따로 고르다 보니 11일간 6번 두 계정이 같은 분에 발행됐다. 피할 자리가 없으면
//     가장 먼 시각을 쓴다 — 이것 때문에 발행 건수가 줄면 안 된다.
//   - 예약은 항상 다음날부터 잡는다. 오늘 슬롯은 사용하지 않는다.
//   - 그날 이미 잡힌 예약은 '실제 시각'을 점유로 보고 그 근처를 비운다.
//     2026-09-10까지는 개수만 세어 앞 k개 구간을 버렸는데, 기존 예약이 늦은 시간에
//     있으면 남은 건을 그 위에 겹쳐 쌓았다(9/10 예약 6건이 14:50~20:20에 몰린 원인).
//   - 그날 capacity를 다 채우면 나머지는 다음날 capacity로 이월
//
// 분배 흐름:
//   1) review_done 초안 조회 (오래된 순)
//   2) 내일부터 미래로 가며 가용 슬롯 생성. 이미 publish_schedules에 잡힌 슬롯이 있는 날은
//      capacity에서 차감하고, 그만큼 앞 구간을 건너뛴다. 휴무일은 통째로 건너뛴다.
//   3) 슬롯 ↔ 초안 1:1 매칭 → publish_schedules INSERT + topic.status='scheduled'

import { currentAccountKeyOrNull, listAccounts, runWithAccount } from "./account-context";
import { db, type AppSettings, getSettings } from "./db";
import { PUBLISH_LEAD_TIME_MS, publishDayBounds, publishDayBudget, type PublishScope } from "./publish-scope";

interface AvailableSlot {
  scheduledAt: Date;
  slotKind: "morning" | "evening";
}

interface DraftToSchedule {
  draft_id: number;
  topic_id: number;
  category: string;
}

interface DraftToPreview extends DraftToSchedule {
  title: string;
}

export interface ScheduleResult {
  scheduled: number;
  remaining: number;
  startedFrom: string; // ISO
}

export interface SchedulePreviewItem {
  draft_id: number;
  topic_id: number;
  title: string;
  scheduled_at: string;
  slot_kind: "morning" | "evening";
}

export interface SchedulePreviewResult {
  scheduled: SchedulePreviewItem[];
  remaining: number;
  startedFrom: string;
}

const MINUTE_GRID = 10; // 네이버 예약 10분 단위
const MAX_LOOKAHEAD_DAYS = 30;

// 발행 시간 창 — 타깃(40~50대)의 모바일 사용이 몰리는 시간대.
// 창끼리 60분 이상 벌어져 있어(MIN_GAP_MIN 40분보다 넓다) 창을 넘는 인접(09:30·10:00 같은 배치)이 구조적으로 안 생긴다.
const PUBLISH_WINDOWS: { label: string; startMin: number; endMin: number }[] = [
  // 06:30 시작(2026-11-04): 출근 3건을 넉넉히 띄우려고 창을 3시간으로 넓혔다(3등분 구간 60분, 글 간격 최소 40분).
  { label: "출근", startMin: 6 * 60 + 30, endMin: 9 * 60 + 30 },
  { label: "점심", startMin: 11 * 60, endMin: 13 * 60 },
  { label: "낮", startMin: 14 * 60, endMin: 17 * 60 },
  { label: "저녁", startMin: 18 * 60, endMin: 22 * 60 },
];

// Leave an hour for generation/registration before the final publishing window closes.
export function publishingRecoveryDeadline(targetDate: string): Date {
  const day = new Date(`${targetDate}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate) || !Number.isFinite(day.getTime()) || ymd(day) !== targetDate) return new Date(NaN);
  day.setMinutes(Math.max(...PUBLISH_WINDOWS.map((window) => window.endMin)) - 60);
  return day;
}

// capacity가 늘어날 때 어느 창에 한 건씩 더 얹을지의 순서(PUBLISH_WINDOWS 인덱스: 0출근 1점심 2낮 3저녁).
// 2026-11-04 사용자 결정: 출근 비중을 높이고 우선순위는 출근 > 점심 > 저녁 > 낮.
// 6건 = 출근2·점심2·저녁1·낮1, 8건 = 출근3·점심2·저녁2·낮1, 10건 = 출근3·점심2·저녁3·낮2.
// 점심·출근 건수는 이 순서가 정한다(간격 40분이면 점심 3건도 들어가지만 순서상 2건까지만 둔다).
// capacity가 이 길이를 넘으면 순서를 처음부터 다시 돈다.
const WINDOW_FILL_ORDER = [0, 1, 3, 2, 0, 1, 3, 0, 3, 2];

// 같은 날 두 글 사이 최소 간격. 09:00·09:30처럼 붙으면 한 번에 몰아 쓴 티가 난다.
const MIN_GAP_MIN = 40; // 2026-11-04 사용자 결정 60 → 40분

// 다른 계정 예약과 이만큼은 떨어뜨린다. 같은 계정 안의 간격(MIN_GAP_MIN)보다 느슨한 선호 기준이다.
const CROSS_ACCOUNT_GAP_MIN = 30;

// 주 1일 휴무 — ISO 주차 기반 해시로 월~일 중 하루를 결정적으로 고른다.
// 랜덤이 아니라 결정적이어야 스케줄 재계산(재실행) 때 같은 날이 쉬어 이월이 안정적이다.
// 계정 순서(listAccounts, 기본 계정 0)만큼 3일씩 민다 — 3과 7이 서로소라 7계정까지 요일이 안 겹친다.
export function isRestDay(day: Date): boolean {
  const oneJan = new Date(day.getFullYear(), 0, 1);
  const week = Math.floor(((day.getTime() - oneJan.getTime()) / 86_400_000 + oneJan.getDay()) / 7);
  // 주차·연도 해시 → 0~6. 주말(토=6,일=0)로 몰리지 않게 단순 mod로 분산.
  const restDow = (week * 31 + day.getFullYear() + restDayShift()) % 7;
  return day.getDay() === restDow;
}

function restDayShift(): number {
  const key = currentAccountKeyOrNull();
  const index = key ? listAccounts().findIndex((account) => account.key === key) : 0;
  return Math.max(0, index) * 3;
}

// 이 서버의 다른 계정들이 잡아 둔 예약 — 날짜별 실제 시각(분). 상대 DB를 못 읽으면 그 계정은 건너뛴다.
function otherAccountMinutesByDay(since: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const self = currentAccountKeyOrNull();
  for (const account of listAccounts()) {
    if (account.key === self) continue;
    try {
      const rows = runWithAccount(account, () =>
        db()
          .prepare(
            `SELECT scheduled_at FROM publish_schedules
             WHERE status IN ('pending','processing','submitted','submitted_unverified')
               AND scheduled_at >= ?`
          )
          .all(since) as { scheduled_at: string }[]
      );
      for (const row of rows) {
        const d = new Date(row.scheduled_at);
        const minutes = out.get(ymd(d)) ?? [];
        minutes.push(d.getHours() * 60 + d.getMinutes());
        out.set(ymd(d), minutes);
      }
    } catch (error) {
      console.warn(`[scheduler] ${account.key} 예약 시각을 못 읽었습니다: ${String(error)}`);
    }
  }
  return out;
}

export function nextPublishingDate(now: Date = new Date()): string {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  while (isRestDay(day)) day.setDate(day.getDate() + 1);
  return ymd(day);
}

// 오늘부터 days일 안의 이 계정 휴무일 — 예약이 0건인 날이 휴무 때문인지 로그·패널에서 보이게 한다.
export function restDaysAhead(now: Date = new Date(), days = 14): string[] {
  const out: string[] = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    if (isRestDay(day)) out.push(ymd(day));
  }
  return out;
}

// 내일부터 휴무일을 건너뛴 발행일 count개 — 첫 항목은 nextPublishingDate와 같다.
export function upcomingPublishingDates(now: Date = new Date(), count = 14): string[] {
  const dates: string[] = [];
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  while (dates.length < count) {
    if (!isRestDay(day)) dates.push(ymd(day));
    day.setDate(day.getDate() + 1);
  }
  return dates;
}

export function planAndPersistSchedules(now: Date = new Date(), scope?: PublishScope): ScheduleResult {
  const conn = db();
  const settings: AppSettings = getSettings();

  // 1) review_done 초안 (오래된 순으로)
  let drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, t.category
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'review_done'
         AND d.id = (SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id = t.id)
         AND NOT EXISTS (
           SELECT 1 FROM publish_schedules ps JOIN drafts previous ON previous.id = ps.draft_id
           WHERE previous.topic_id = t.id AND ps.status <> 'failed' AND (? = 1 OR ps.status <> 'pending')
         )
       ORDER BY d.id ASC`
    )
    .all(scope ? 1 : 0) as DraftToSchedule[];
  if (scope) {
    const selected = new Set(scope.topicIds);
    drafts = drafts.filter((draft) => selected.has(draft.topic_id));
  }

  if (drafts.length === 0) {
    return { scheduled: 0, remaining: 0, startedFrom: now.toISOString() };
  }

  // 2) 가용 슬롯 생성 (내일부터 미래로)
  const slots = collectAvailableSlots(conn, settings, now, drafts.length, scope);

  // 3) 슬롯 < 초안: 일부만 배치. 슬롯 >= 초안: 정확히 초안 수 만큼.
  const usable = slots.slice(0, drafts.length);
  const orderedDrafts = orderDraftsForCategoryDiversity(
    drafts,
    usable,
    existingCategoriesByDay(conn, scope ? new Date(publishDayBounds(scope)[0]) : now)
  );

  // 4) transaction으로 INSERT + UPDATE
  // Keep every attempted submission; only unsent slots can be replaced.
  const deleteOldPending = conn.prepare(
    `DELETE FROM publish_schedules
     WHERE draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)
       AND status = 'pending'`
  );
  // 'failed'는 발행 버튼을 누르기 전에 멈춘 기록(네이버에 없음)이라 배정을 막지 않고, 새로 배정할 때 지운다.
  // draft_id가 UNIQUE라 남겨 두면 같은 초안을 다시 넣을 수 없다. 실패 내역은 operation_logs에 남아 있다.
  const deleteFailed = conn.prepare(
    `DELETE FROM publish_schedules
     WHERE draft_id IN (SELECT id FROM drafts WHERE topic_id = ?)
       AND status = 'failed'`
  );
  const insertSchedule = conn.prepare(
    `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status)
     VALUES (?, ?, ?, 'pending')`
  );
  const updateTopic = conn.prepare(
    `UPDATE topics SET status = 'scheduled' WHERE id = ?`
  );
  const canSchedule = conn.prepare(
    `SELECT id FROM topics t WHERE id = ? AND status = 'review_done'
     AND ? = (SELECT MAX(d.id) FROM drafts d WHERE d.topic_id = t.id)
     AND NOT EXISTS (
       SELECT 1 FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id
       WHERE d.topic_id = t.id AND ps.status <> 'failed' AND (? = 1 OR ps.status <> 'pending')
     )`
  );

  const tx = conn.transaction((pairs: { draft: DraftToSchedule; slot: AvailableSlot }[]) => {
    let scheduled = 0;
    for (const { draft, slot } of pairs) {
      if (scope && publishDayBudget(scope).newRemaining === 0) break;
      if (!canSchedule.get(draft.topic_id, draft.draft_id, scope ? 1 : 0)) continue;
      if (!scope) deleteOldPending.run(draft.topic_id);
      deleteFailed.run(draft.topic_id);
      insertSchedule.run(
        draft.draft_id,
        slot.scheduledAt.toISOString(),
        slot.slotKind
      );
      updateTopic.run(draft.topic_id);
      scheduled++;
    }
    return scheduled;
  });

  const pairs = orderedDrafts.slice(0, usable.length).map((d, i) => ({
    draft: d,
    slot: usable[i],
  }));
  const scheduled = tx.immediate(pairs);

  return {
    scheduled,
    remaining: drafts.length - scheduled,
    startedFrom: now.toISOString(),
  };
}

export function previewSchedules(now: Date = new Date()): SchedulePreviewResult {
  const conn = db();
  const settings: AppSettings = getSettings();
  const drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, d.title, t.category
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'review_done'
         AND d.id = (SELECT MAX(latest.id) FROM drafts latest WHERE latest.topic_id = t.id)
         AND NOT EXISTS (
           SELECT 1 FROM publish_schedules ps JOIN drafts previous ON previous.id = ps.draft_id
           WHERE previous.topic_id = t.id AND ps.status NOT IN ('pending', 'failed')
         )
       ORDER BY d.id ASC`
    )
    .all() as DraftToPreview[];

  if (drafts.length === 0) {
    return { scheduled: [], remaining: 0, startedFrom: now.toISOString() };
  }

  const slots = collectAvailableSlots(conn, settings, now, drafts.length);
  const usable = slots.slice(0, drafts.length);
  const orderedDrafts = orderDraftsForCategoryDiversity(
    drafts,
    usable,
    existingCategoriesByDay(conn, now)
  );
  return {
    scheduled: orderedDrafts.slice(0, usable.length).map((draft, i) => ({
      draft_id: draft.draft_id,
      topic_id: draft.topic_id,
      title: draft.title,
      scheduled_at: usable[i].scheduledAt.toISOString(),
      slot_kind: usable[i].slotKind,
    })),
    remaining: drafts.length - usable.length,
    startedFrom: now.toISOString(),
  };
}

function orderDraftsForCategoryDiversity<T extends DraftToSchedule>(
  drafts: T[],
  slots: AvailableSlot[],
  initialByDay: Map<string, Set<string>>
): T[] {
  const remaining = [...drafts];
  const ordered: T[] = [];
  const usedByDay = new Map<string, Set<string>>(
    [...initialByDay.entries()].map(([day, categories]) => [day, new Set(categories)])
  );

  for (const slot of slots) {
    if (remaining.length === 0) break;
    const day = ymd(slot.scheduledAt);
    const used = usedByDay.get(day) ?? new Set<string>();
    // 그날 안 쓴 카테고리 중 남은 글이 가장 많은 카테고리의 가장 오래된 글. 동률이면 더 오래된 글.
    // 예전엔 '안 쓴 카테고리 중 가장 오래된 글'이라 먼저 만든 카테고리가 앞 날짜를 다 가져가고,
    // 뒤 날짜엔 남은 한두 카테고리끼리 같은 날 겹쳤다(2026-09-27 카테고리별 3건 준비 도입 후 드러남).
    const left = new Map<string, number>();
    for (const draft of remaining) left.set(draft.category, (left.get(draft.category) ?? 0) + 1);
    let idx = -1;
    for (let i = 0; i < remaining.length; i++) {
      const category = remaining[i].category;
      if (used.has(category)) continue;
      if (idx < 0 || left.get(category)! > left.get(remaining[idx].category)!) idx = i;
    }
    if (idx < 0) idx = 0;
    const [draft] = remaining.splice(idx, 1);
    ordered.push(draft);
    used.add(draft.category);
    usedByDay.set(day, used);
  }

  return ordered;
}

export const __testOrderDraftsForCategoryDiversity = orderDraftsForCategoryDiversity;

function existingCategoriesByDay(conn: ReturnType<typeof db>, now: Date): Map<string, Set<string>> {
  const rows = conn
    .prepare(
      `SELECT ps.scheduled_at, t.category
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       WHERE ps.status IN ('pending','processing','submitted','submitted_unverified')
         AND ps.scheduled_at >= ?`
    )
    .all(now.toISOString()) as { scheduled_at: string; category: string }[];

  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    const day = ymd(new Date(row.scheduled_at));
    const set = map.get(day) ?? new Set<string>();
    set.add(row.category);
    map.set(day, set);
  }
  return map;
}

// 내일부터 미래로 가며 가용 슬롯을 시간순으로 반환.
function collectAvailableSlots(
  conn: ReturnType<typeof db>,
  settings: AppSettings,
  now: Date,
  needed: number,
  scope?: PublishScope
): AvailableSlot[] {
  const out: AvailableSlot[] = [];

  // 이미 잡힌 슬롯 (앞으로 발행 예정) — 날짜별 '실제 시각'(분). capacity 차감 + 간격 확보용.
  const existingByDay = new Map<string, number[]>();
  const since = scope ? publishDayBounds(scope)[0] : now.toISOString();
  const existingRows = conn
    .prepare(
      `SELECT scheduled_at FROM publish_schedules
       WHERE status IN ('pending','processing','submitted','submitted_unverified')
         AND scheduled_at >= ?`
    )
    .all(since) as { scheduled_at: string }[];
  const othersByDay = otherAccountMinutesByDay(since);
  for (const row of existingRows) {
    const d = new Date(row.scheduled_at);
    const key = ymd(d);
    const minutes = existingByDay.get(key) ?? [];
    minutes.push(d.getHours() * 60 + d.getMinutes());
    existingByDay.set(key, minutes);
  }

  if (scope) {
    const [start] = publishDayBounds(scope);
    const day = new Date(start);
    if (scope.targetDate < ymd(now) || isRestDay(day)) return [];
    const cap = Math.min(settings.daily_publish_count, scope.dailyLimit);
    const existing = existingByDay.get(scope.targetDate) ?? [];
    const cutoff = new Date(now.getTime() + PUBLISH_LEAD_TIME_MS);
    if (scope.targetDate < ymd(cutoff)) return [];
    // Strictly beyond the worker's cutoff, including when it lands on a grid point.
    const earliestMinute = scope.targetDate === ymd(cutoff)
      ? (Math.floor((cutoff.getHours() * 60 + cutoff.getMinutes()) / MINUTE_GRID) + 1) * MINUTE_GRID
      : 0;
    return pickSlotsForDay(day, now, cap, existing, Math.min(needed, Math.max(0, cap - existing.length)), earliestMinute, othersByDay.get(scope.targetDate));
  }

  for (let dayOffset = 1; dayOffset <= MAX_LOOKAHEAD_DAYS && out.length < needed; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    if (isRestDay(day)) continue; // 주 1일 휴무 — 정속 발행 패턴 완화
    const key = ymd(day);
    const existing = existingByDay.get(key) ?? [];

    // 이 날의 capacity (고정). 이미 차있는 만큼 차감.
    const cap = settings.daily_publish_count;
    const remaining = Math.max(0, cap - existing.length);
    if (remaining === 0) continue;

    const slots = pickSlotsForDay(day, now, cap, existing, remaining, undefined, othersByDay.get(key));
    for (const s of slots) {
      out.push(s);
      if (out.length >= needed) break;
    }
  }
  return out;
}

// 한 날(day)에 capacity개 구간을 만들고, 각 구간에서 랜덤 시각 1개를 뽑는다.
// existingMinutes: 이 날 이미 잡힌 예약의 실제 시각(분) — 그 근처는 비운다.
// remaining: 이 날 새로 채울 수 있는 최대 개수(= capacity - existingMinutes.length).
// 오늘이면 현재 시각이 이미 지난 구간도 건너뛴다.
// otherAccountMinutes: 다른 계정의 이 날 예약 시각(분) — 가능하면 CROSS_ACCOUNT_GAP_MIN 밖에서 고른다.
function pickSlotsForDay(
  day: Date,
  now: Date,
  capacity: number,
  existingMinutes: number[],
  remaining: number,
  earliestMinute?: number,
  otherAccountMinutes: number[] = []
): AvailableSlot[] {
  if (capacity <= 0 || remaining <= 0) return [];

  // 1) capacity를 창별 배정 수로 나눈다.
  const perWindow = new Array<number>(PUBLISH_WINDOWS.length).fill(0);
  for (let i = 0; i < capacity; i++) {
    perWindow[WINDOW_FILL_ORDER[i % WINDOW_FILL_ORDER.length]]++;
  }

  // 2) 한 창에 2건 이상이면 창을 등분해 같은 창 안에서도 벌어지게 한다.
  const intervals: { startMin: number; endMin: number }[] = [];
  PUBLISH_WINDOWS.forEach((win, wi) => {
    const count = perWindow[wi];
    if (count === 0) return;
    const span = (win.endMin - win.startMin) / count;
    for (let i = 0; i < count; i++) {
      intervals.push({ startMin: win.startMin + i * span, endMin: win.startMin + (i + 1) * span });
    }
  });
  intervals.sort((a, b) => a.startMin - b.startMin);

  // AUTO clips ongoing windows to its cutoff; manual calls keep the old interval rule.
  const isToday = ymd(day) === ymd(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const candidates = earliestMinute !== undefined
    ? intervals.map((iv) => ({ ...iv, startMin: Math.max(iv.startMin, earliestMinute) })).filter((iv) => iv.startMin < iv.endMin)
    : isToday ? intervals.filter((iv) => nowMin < iv.startMin) : intervals;

  // 4) 기존 예약·이번에 뽑은 시각 모두에서 MIN_GAP_MIN 이상 떨어진 시각만 채택.
  //    기존 예약이 늦은 시간에 있으면 그 구간은 자연히 비고 빈 앞 구간이 채워진다.
  const taken = [...existingMinutes];
  const out: AvailableSlot[] = [];
  for (const iv of candidates) {
    if (out.length >= remaining) break;
    const minute = pickMinuteInInterval(iv.startMin, iv.endMin, taken, otherAccountMinutes);
    if (minute === null) continue; // 기존 예약과 너무 가까워 이 구간은 비운다
    taken.push(minute);
    const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minute / 60), minute % 60, 0, 0);
    out.push({ scheduledAt: t, slotKind: t.getHours() < 12 ? "morning" : "evening" });
  }
  return out;
}

// [startMin, endMin) 안의 10분 그리드 중 taken 전부와 MIN_GAP_MIN 이상 떨어진 시각 하나를 랜덤 선택.
// avoid(다른 계정 예약)는 선호 기준이다 — CROSS_ACCOUNT_GAP_MIN 밖의 시각이 있으면 그중에서,
// 없으면 avoid에서 가장 먼 시각들 중에서 고른다. avoid 때문에 null이 되지는 않는다.
function pickMinuteInInterval(startMin: number, endMin: number, taken: number[], avoid: number[] = []): number | null {
  const first = Math.ceil(startMin / MINUTE_GRID) * MINUTE_GRID;
  const candidates: number[] = [];
  for (let m = first; m < endMin; m += MINUTE_GRID) {
    if (taken.every((t) => Math.abs(m - t) >= MIN_GAP_MIN)) candidates.push(m);
  }
  if (candidates.length === 0) return null;
  const distance = (m: number) => Math.min(Infinity, ...avoid.map((a) => Math.abs(m - a)));
  const bar = Math.min(CROSS_ACCOUNT_GAP_MIN, Math.max(...candidates.map(distance)));
  const preferred = candidates.filter((m) => distance(m) >= bar);
  return preferred[Math.floor(Math.random() * preferred.length)];
}

export function __testPickSlotsForDay(
  day: Date,
  now: Date,
  capacity: number,
  existingMinutes: number[],
  remaining: number,
  otherAccountMinutes: number[] = []
): AvailableSlot[] {
  return pickSlotsForDay(day, now, capacity, existingMinutes, remaining, undefined, otherAccountMinutes);
}

function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
