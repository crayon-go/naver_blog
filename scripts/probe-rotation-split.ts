// 순회 큐의 신규/백로그 예산 분할을 실제 명부·방문 이력으로 검증하는 읽기 전용 probe.
// 브라우저를 띄우지 않고 캐시된 명부 + DB 이력만 본다.
// 실행: npx tsx --env-file=.env.local scripts/probe-rotation-split.ts
import "./_account-arg";
import { db } from "../src/lib/db";
import {
  lastNeighborVisitMap,
  loadBuddyRoster,
  orderByRotation,
} from "../src/lib/neighbor-comment-rotation";

const roster = loadBuddyRoster()?.blogIds ?? [];
const lastVisit = lastNeighborVisitMap();
const never = roster.filter((id) => !lastVisit.has(id));
console.log(`명부 ${roster.length}명 (미방문 ${never.length}, 방문 이력 ${roster.length - never.length})`);
console.log(`명부 순서 = 이웃추가순(최신 먼저) 가정 — 앞 3: ${roster.slice(0, 3).join(", ")}`);

// 신규 여부 판정용: 서로이웃 신청 이력의 requested_at을 "이웃이 된 시점"의 대리 지표로 쓴다.
const reqAt = new Map(
  (db().prepare("SELECT blog_id, substr(requested_at,1,10) d FROM neighbor_request_history").all() as {
    blog_id: string;
    d: string;
  }[]).map((r) => [r.blog_id, r.d])
);

for (const percent of [0, 30, 100]) {
  const q = orderByRotation(roster, lastVisit, percent / 100);
  const dupes = q.length - new Set(q).size;
  const head = q.slice(0, 50);
  // 앞 50개 중 명부 앞쪽(신규)에서 온 비율 — 의도한 비율과 맞아야 한다.
  const rosterPos = new Map(roster.map((id, i) => [id, i]));
  const fromFront = head.filter((id) => (rosterPos.get(id) ?? 0) < never.length / 2).length;
  const withReq = head.filter((id) => reqAt.has(id));
  console.log(
    `\n--- 신규 몫 ${percent}% ---\n` +
      `큐 ${q.length}개, 중복 ${dupes}개, 누락 ${roster.length - q.length}개\n` +
      `앞 50개 중 신규(명부 앞쪽) ${fromFront}개 = ${Math.round((fromFront / head.length) * 100)}%\n` +
      `앞 10개: ${head
        .slice(0, 10)
        .map((id) => `${(rosterPos.get(id) ?? 0) + 1}위${lastVisit.has(id) ? "(방문)" : ""}`)
        .join(" ")}\n` +
      `앞 50개 신청일 범위: ${
        withReq.length
          ? `${withReq.map((id) => reqAt.get(id)!).sort()[0]} ~ ${withReq.map((id) => reqAt.get(id)!).sort().at(-1)}`
          : "이력 없음"
      }`
  );
}
