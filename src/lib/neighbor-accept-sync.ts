// 서로이웃 수락 동기화 — 내 이웃 목록(BuddyList)과 신청 이력을 대조해
// 이웃 목록에 존재하는 신청 건을 accepted로 마킹한다.
//
// 과거에는 /api/neighbors/status POST(수동 버튼)로만 실행 가능해 451건 신청의
// 수락률을 전혀 모르는 상태였다(전부 accepted_at NULL 실측). 지금은 이웃 루틴이
// 완주할 때마다 자동으로 1회 돌아 keywordStats의 신청→수락 전환율이 채워진다.
import { db } from "./db";
import { collectMyBuddyIds } from "./naver-neighbor-comment";
import { logOperation } from "./operation-log";
import { NEIGHBOR_SHARED_GROUP, runNaverOperation } from "./naver-operation-lock";
import { ensureNaverSession } from "./ensure-naver-session";

export async function syncAcceptedNeighbors(): Promise<{ buddies: number; newlyAccepted: number }> {
  // 이웃 공유 그룹 — 신청이 끝난 직후 다른 이웃 자동화가 아직 돌고 있어도 동기화는 막히지 않는다.
  return runNaverOperation("neighbor-accept-sync", "서로이웃 수락 동기화", runSyncAcceptedNeighbors, {
    sharedGroup: NEIGHBOR_SHARED_GROUP,
  });
}

async function runSyncAcceptedNeighbors(): Promise<{ buddies: number; newlyAccepted: number }> {
  // 세션이 이 블로그 계정인지 먼저 본다 — 다른 계정 세션이면 그 계정의 이웃 목록을 읽어 이력에
  // 엉뚱한 수락을 찍는다. 신청 직후 호출은 60초 캐시로 브라우저를 다시 띄우지 않는다.
  const sess = await ensureNaverSession();
  if (!sess.ok) throw new Error(sess.message);
  const buddyIds = await collectMyBuddyIds();
  const result = db()
    .prepare(
      `UPDATE neighbor_request_history
       SET status = 'accepted', accepted_at = datetime('now', 'localtime')
       WHERE status = 'requested'
         AND blog_id IN (${buddyIds.map(() => "?").join(",") || "''"})`
    )
    .run(...buddyIds);
  logOperation({
    kind: "neighbor",
    status: "success",
    message: `수락 동기화 완료: 이웃 ${buddyIds.length}명, 신규 수락 ${result.changes}건`,
    detail: { buddies: buddyIds.length, newlyAccepted: result.changes },
  });
  return { buddies: buddyIds.length, newlyAccepted: result.changes };
}
