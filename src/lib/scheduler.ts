// review_done 초안을 가용 슬롯에 분배해 publish_schedules에 INSERT.
//
// 설계:
//   - 매일 capacity N = daily_publish_count (고정)
//   - 골든타임 창(출근 07:00~09:30 / 점심 11:00~13:00 / 저녁 18:00~22:00)에 우선 배치,
//     각 창 안에서 랜덤 시각 1개 (10분 그리드). capacity가 창 수를 넘으면 N등분 폴백.
//     — 2026-07 감사: 기계적 N등분은 성과와 무관한 낮 시간대에도 균등 배치했다.
//   - 주 1일 휴무: 주차 해시로 정해지는 요일은 발행을 건너뛴다(매일 정속 발행의
//     기계 패턴 완화 — 네이버 AI 양산 탐지 대응). 결정적이라 재실행에도 같은 날이 쉰다.
//   - 예약은 항상 다음날부터 잡는다. 오늘 슬롯은 사용하지 않는다.
//   - "마지막 업로드 이후부터" 채운다: 그날 이미 잡힌 슬롯이 k개면 앞 k개 구간은 건너뛰고
//     k+1번째 구간부터 사용.
//   - 그날 capacity를 다 채우면 나머지는 다음날 capacity로 이월
//
// 분배 흐름:
//   1) review_done 초안 조회 (오래된 순)
//   2) 내일부터 미래로 가며 가용 슬롯 생성. 이미 publish_schedules에 잡힌 슬롯이 있는 날은
//      capacity에서 차감하고, 그만큼 앞 구간을 건너뛴다. 휴무일은 통째로 건너뛴다.
//   3) 슬롯 ↔ 초안 1:1 매칭 → publish_schedules INSERT + topic.status='scheduled'

import { db, type AppSettings, getSettings } from "./db";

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

// 발행 가능 시간 — 7:00 ~ 22:00 (22:00 미포함)
const DAY_START_MIN = 7 * 60; // 420
const DAY_END_MIN = 22 * 60; // 1320
const MINUTE_GRID = 10; // 네이버 예약 10분 단위
const MAX_LOOKAHEAD_DAYS = 30;

// 골든타임 창 — 출근/점심/저녁. 타깃(40~50대)의 모바일 사용이 몰리는 시간대에
// 우선 배치한다. capacity가 창 수를 넘으면 pickSlotsForDay가 N등분으로 폴백.
const GOLDEN_WINDOWS: { startMin: number; endMin: number }[] = [
  { startMin: 7 * 60, endMin: 9 * 60 + 30 },   // 07:00~09:30 출근
  { startMin: 11 * 60, endMin: 13 * 60 },      // 11:00~13:00 점심
  { startMin: 18 * 60, endMin: 22 * 60 },      // 18:00~22:00 저녁
];

// 주 1일 휴무 — ISO 주차 기반 해시로 월~일 중 하루를 결정적으로 고른다.
// 랜덤이 아니라 결정적이어야 스케줄 재계산(재실행) 때 같은 날이 쉬어 이월이 안정적이다.
function isRestDay(day: Date): boolean {
  const oneJan = new Date(day.getFullYear(), 0, 1);
  const week = Math.floor(((day.getTime() - oneJan.getTime()) / 86_400_000 + oneJan.getDay()) / 7);
  // 주차·연도 해시 → 0~6. 주말(토=6,일=0)로 몰리지 않게 단순 mod로 분산.
  const restDow = (week * 31 + day.getFullYear()) % 7;
  return day.getDay() === restDow;
}

export function planAndPersistSchedules(now: Date = new Date()): ScheduleResult {
  const conn = db();
  const settings: AppSettings = getSettings();

  // 1) review_done 초안 (오래된 순으로)
  const drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, t.category
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       WHERE t.status = 'review_done'
       ORDER BY d.id ASC`
    )
    .all() as DraftToSchedule[];

  if (drafts.length === 0) {
    return { scheduled: 0, remaining: 0, startedFrom: now.toISOString() };
  }

  // 2) 가용 슬롯 생성 (내일부터 미래로)
  const slots = collectAvailableSlots(conn, settings, now, drafts.length);

  // 3) 슬롯 < 초안: 일부만 배치. 슬롯 >= 초안: 정확히 초안 수 만큼.
  const usable = slots.slice(0, drafts.length);
  const orderedDrafts = orderDraftsForCategoryDiversity(
    drafts,
    usable,
    existingCategoriesByDay(conn, now)
  );

  // 4) transaction으로 INSERT + UPDATE
  // draft_id에 UNIQUE 제약이 있으므로 재시도 가능한 기존 row를 먼저 정리한다.
  // submitted는 네이버 등록 완료 기록이므로 보존한다.
  const deleteOldPending = conn.prepare(
    `DELETE FROM publish_schedules
     WHERE draft_id = ?
       AND status IN ('pending', 'processing', 'failed', 'submitted_unverified')`
  );
  const insertSchedule = conn.prepare(
    `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status)
     VALUES (?, ?, ?, 'pending')`
  );
  const updateTopic = conn.prepare(
    `UPDATE topics SET status = 'scheduled' WHERE id = ?`
  );

  const tx = conn.transaction((pairs: { draft: DraftToSchedule; slot: AvailableSlot }[]) => {
    for (const { draft, slot } of pairs) {
      deleteOldPending.run(draft.draft_id);
      insertSchedule.run(
        draft.draft_id,
        slot.scheduledAt.toISOString(),
        slot.slotKind
      );
      updateTopic.run(draft.topic_id);
    }
  });

  const pairs = orderedDrafts.slice(0, usable.length).map((d, i) => ({
    draft: d,
    slot: usable[i],
  }));
  tx(pairs);

  return {
    scheduled: pairs.length,
    remaining: drafts.length - pairs.length,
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
    let idx = remaining.findIndex((draft) => !used.has(draft.category));
    if (idx < 0) idx = 0;
    const [draft] = remaining.splice(idx, 1);
    ordered.push(draft);
    used.add(draft.category);
    usedByDay.set(day, used);
  }

  return ordered;
}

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
  needed: number
): AvailableSlot[] {
  const out: AvailableSlot[] = [];

  // 이미 잡힌 슬롯 (앞으로 발행 예정) — 날짜별 개수 (capacity 차감용).
  const existingByDay = new Map<string, number>();
  const existingRows = conn
    .prepare(
      `SELECT scheduled_at FROM publish_schedules
       WHERE status IN ('pending','processing','submitted','submitted_unverified')
         AND scheduled_at >= ?`
    )
    .all(now.toISOString()) as { scheduled_at: string }[];
  for (const row of existingRows) {
    const d = new Date(row.scheduled_at);
    const key = ymd(d);
    existingByDay.set(key, (existingByDay.get(key) ?? 0) + 1);
  }

  for (let dayOffset = 1; dayOffset <= MAX_LOOKAHEAD_DAYS && out.length < needed; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    if (isRestDay(day)) continue; // 주 1일 휴무 — 정속 발행 패턴 완화
    const key = ymd(day);
    const existing = existingByDay.get(key) ?? 0;

    // 이 날의 capacity (고정). 이미 차있는 만큼 차감.
    const cap = settings.daily_publish_count;
    const remaining = Math.max(0, cap - existing);
    if (remaining === 0) continue;

    // capacity N에 맞춰 7:00~22:00을 N등분한 구간 내에서 시각을 뽑는다.
    // 이미 existing개가 잡혀 있으면 앞 existing개 구간은 건너뛰고 그 뒤부터(=마지막 업로드 이후) 채운다.
    const slots = pickSlotsForDay(day, now, cap, existing, remaining);
    for (const s of slots) {
      out.push(s);
      if (out.length >= needed) break;
    }
  }
  return out;
}

// 한 날(day)에 capacity=N개 구간을 만들고, 각 구간에서 랜덤 시각 1개를 뽑는다.
// existing: 이 날 이미 잡힌(=마지막 업로드까지의) 슬롯 수 → 앞 existing개 구간은 건너뛴다.
// 오늘이면 현재 시각이 이미 지난 구간도 추가로 건너뛴다.
// remaining: 이 날 새로 채울 수 있는 최대 개수(= capacity - existing).
function pickSlotsForDay(
  day: Date,
  now: Date,
  capacity: number,
  existing: number,
  remaining: number
): AvailableSlot[] {
  if (capacity <= 0 || remaining <= 0) return [];

  // capacity ≤ 골든타임 창 수: 골든타임 창을 구간으로 사용.
  //   1건이면 출근 창, 2건이면 출근+저녁(간격 최대), 3건이면 세 창 모두.
  // capacity 초과: 하루를 N등분하는 기존 방식으로 폴백.
  let intervals: { startMin: number; endMin: number }[];
  if (capacity === 1) {
    intervals = [GOLDEN_WINDOWS[0]];
  } else if (capacity === 2) {
    intervals = [GOLDEN_WINDOWS[0], GOLDEN_WINDOWS[2]];
  } else if (capacity <= GOLDEN_WINDOWS.length) {
    intervals = GOLDEN_WINDOWS.slice(0, capacity);
  } else {
    const total = DAY_END_MIN - DAY_START_MIN; // 900
    const span = total / capacity; // 분 단위, 소수점 가능
    intervals = [];
    for (let i = 0; i < capacity; i++) {
      intervals.push({
        startMin: DAY_START_MIN + i * span,
        endMin: DAY_START_MIN + (i + 1) * span,
      });
    }
  }

  // 마지막 업로드 이후부터: 이미 잡힌 existing개 구간은 건너뛴다.
  let candidates = intervals.slice(existing);

  // 오늘이면 현재 시각이 이미 지난(=구간 시작이 now 이전인) 구간도 건너뛴다.
  const isToday = ymd(day) === ymd(now);
  if (isToday) {
    const nowMin = now.getHours() * 60 + now.getMinutes();
    candidates = candidates.filter((iv) => nowMin < iv.startMin);
  }

  // 앞에서부터 remaining개만 채택
  const picked = candidates.slice(0, remaining);

  const out: AvailableSlot[] = [];
  for (const iv of picked) {
    const t = pickRandomTimeInInterval(day, iv.startMin, iv.endMin);
    if (!t) continue; // 구간이 너무 좁아 10분 그리드 후보가 없을 때
    out.push({
      scheduledAt: t,
      slotKind: t.getHours() < 12 ? "morning" : "evening",
    });
  }
  return out;
}

export function __testPickSlotsForDay(
  day: Date,
  now: Date,
  capacity: number,
  existing: number,
  remaining: number
): AvailableSlot[] {
  return pickSlotsForDay(day, now, capacity, existing, remaining);
}

// [startMin, endMin) 구간에서 10분 그리드의 시각 후보를 만들어 랜덤 1개.
// startMin은 ceil로 그리드에 맞추고, endMin은 미포함.
function pickRandomTimeInInterval(
  day: Date,
  startMin: number,
  endMin: number
): Date | null {
  // 그리드 후보 수집
  const firstGrid = Math.ceil(startMin / MINUTE_GRID) * MINUTE_GRID;
  const candidates: number[] = [];
  for (let m = firstGrid; m < endMin; m += MINUTE_GRID) {
    candidates.push(m);
  }
  if (candidates.length === 0) return null;
  const chosen = candidates[Math.floor(Math.random() * candidates.length)];
  return new Date(
    day.getFullYear(),
    day.getMonth(),
    day.getDate(),
    Math.floor(chosen / 60),
    chosen % 60,
    0,
    0
  );
}

function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
