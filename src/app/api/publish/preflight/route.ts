import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db, type BodyImagesPayload } from "@/lib/db";
import { bodyImageHeadings, type ProductSlotOptions } from "@/lib/markdown";
import { draftImageSlots } from "@/lib/content-track-store";
import { previewSchedules } from "@/lib/scheduler";
import { resolveNaverCategoryNo } from "@/lib/naver-categories";
import { ensureNaverSession } from "@/lib/ensure-naver-session";
import { autoLoginLockReason, stripUnlockHint } from "@/lib/naver-auto-login";
import { reviewCompletionIssues } from "@/lib/topic-state";
import { startImageGeneration } from "@/lib/image-generation";
import {
  naverConflictLabel,
  releaseNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
  type NaverOperationLease,
} from "@/lib/naver-operation-lock";

type CheckStatus = "ok" | "warn" | "down";

interface CheckPost {
  draft_id: number;
  title: string;
  reason?: string;
}

interface CheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  // 화면이 "어느 글이, 어떻게 하면 되는지"를 보여줄 수 있게 함께 싣는다(2026-10-02).
  // 전엔 checks를 받아 놓고 '점검 실패 항목을 해결해주세요'만 띄워 무엇이 막혔는지 알 수 없었다.
  posts?: CheckPost[];
  action?: string;
  // unlock-login: 자동 로그인 잠금 — 화면이 "해제됐습니까?" 확인을 받아 잠금을 풀고 다시 시도한다.
  fix?: "unlock-login";
  confirm?: string;
}

interface DraftCheckRow {
  draft_id: number;
  topic_id: number;
  title: string;
  body_md: string | null;
  category: string;
  body_images_payload: string | null;
}

async function handlePOST() {
  const lease = tryAcquireNaverOperation("publish-preflight", "발행 사전 점검");
  if (!lease) {
    return NextResponse.json(
      { error: `다른 네이버 작업(${naverConflictLabel()})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  // 아래 DB 조회·자동 조치에서 예외가 나면 잠금이 2시간 동안 남아 모든 네이버 작업이 막힌다.
  // runWithNaverOperation에 넘기기 전까지는 여기서 직접 풀어 준다.
  try {
    return await runPreflight(lease);
  } catch (err) {
    releaseNaverOperation(lease);
    throw err;
  }
}

async function runPreflight(lease: NaverOperationLease) {
  const conn = db();
  const reviewDoneDrafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, d.title, d.body_md,
              t.category,
              dbi.payload as body_images_payload
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
       WHERE t.status = 'review_done'
         AND d.id = (SELECT MAX(id) FROM drafts WHERE topic_id = d.topic_id)
       ORDER BY d.id ASC`
    )
    .all() as DraftCheckRow[];

  // 검토 완료인데 발행 조건(제목·본문·이미지 파일)이 깨진 글은 배치 전체를 막지 않는다.
  // 이 글만 검토로 내리고 이미지는 빠진 것만 다시 만든다 — 다 채워지면 검토 완료로 자동 복귀하고
  // 다음 예약 등록(또는 자동 운전)에 실린다. 나머지 글은 그대로 진행한다(2026-10-02).
  const autoFixed: CheckPost[] = [];
  const drafts = reviewDoneDrafts.filter((draft) => {
    const issues = reviewCompletionIssues(draft.topic_id);
    if (issues.length === 0) return true;
    const contentMissing = issues.some((issue) => issue.startsWith("초안 제목") || issue.startsWith("초안 본문"));
    if (contentMissing) {
      conn.prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status = 'review_done'").run(draft.topic_id);
      autoFixed.push({ draft_id: draft.draft_id, title: draft.title, reason: `${issues.join(" ")} 검토로 되돌렸습니다 — 초안을 열어 채워주세요.` });
      return false;
    }
    const started = startImageGeneration(draft.draft_id, { onlyMissing: true, restoreReviewDone: true });
    conn.prepare("UPDATE topics SET status = 'review' WHERE id = ? AND status = 'review_done'").run(draft.topic_id);
    autoFixed.push({
      draft_id: draft.draft_id,
      title: draft.title,
      reason: started.ok
        ? `${issues.join(" ")} 빠진 이미지를 자동으로 다시 만드는 중 — 끝나면 검토 완료로 자동 복귀합니다.`
        : `${issues.join(" ")} 이미지 자동 재생성을 시작하지 못했습니다(${started.error}) — 초안을 열어 이미지를 생성해주세요.`,
    });
    return false;
  });

  const pending = conn
    .prepare(
      `SELECT COUNT(*) AS count
       FROM publish_schedules
       WHERE status IN ('pending', 'processing')`
    )
    .get() as { count: number };
  const pendingCount = pending.count;
  const pendingTopics = conn
    .prepare(
      `SELECT DISTINCT d.topic_id, d.title
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       WHERE ps.status IN ('pending', 'processing')`
    )
    .all() as { topic_id: number; title: string }[];

  const checks: CheckItem[] = [];
  // 만료됐으면 이 자리에서 저장된 자격증명으로 1회 자동 재로그인까지 시도한다.
  // (실제 발행 job도 ensureNaverSession을 쓰므로 사전 점검 기준을 동일하게 맞춘다.
  //  verifyNaverLogin만 쓰면 재로그인 가능한 상황인데도 점검이 실패로 막혔다.)
  const login = await runWithNaverOperation(lease, () => ensureNaverSession());
  const lockReason = login.ok ? null : autoLoginLockReason();
  const protectedLock = Boolean(lockReason && /보호조치|이용 제한|세션이 회수/.test(lockReason));
  checks.push({
    id: "naver-session",
    label: "네이버 로그인",
    status: login.ok ? "ok" : "down",
    detail: login.reloggedIn
      ? `자동 재로그인 완료 — ${login.message}`
      : lockReason ? `자동 로그인 잠김 — ${stripUnlockHint(lockReason)}` : login.message,
    // 보호조치는 네이버 고객센터로만 풀린다 — 여기선 사유를 보여 주고, 사용자가 해제됐다고 확인하면
    // 우리 쪽 잠금만 지우고 다시 시도한다(2026-10-02 사용자 지시).
    ...(login.ok ? {} : lockReason ? {
      fix: "unlock-login" as const,
      confirm: protectedLock
        ? "네이버 보호조치가 해제되었습니까?\n확인을 누르면 자동 로그인 잠금을 풀고 예약 등록을 다시 시도합니다."
        : "자동 로그인 잠금을 해제하겠습니까?\n확인을 누르면 잠금을 풀고 예약 등록을 다시 시도합니다.",
      action: protectedLock
        ? "네이버 고객센터를 통해 보호조치를 해제한 뒤 '보호조치 해제됨'을 눌러주세요. 잠금을 풀고 자동 로그인부터 다시 이어 갑니다."
        : "원인을 해결한 뒤 '잠금 해제'를 눌러주세요. 잠금을 풀고 자동 로그인부터 다시 이어 갑니다.",
    } : {
      action: "상단 '네이버 세션' 메뉴에서 자격증명을 확인하고 '지금 재로그인'을 눌러주세요.",
    }),
  });

  const reviewIssues = drafts.flatMap((draft) =>
    reviewCompletionIssues(draft.topic_id).map((reason) => `${draft.title}: ${reason}`)
  );
  for (const pendingTopic of pendingTopics) {
    if (drafts.some((draft) => draft.topic_id === pendingTopic.topic_id)) continue;
    reviewIssues.push(
      ...reviewCompletionIssues(pendingTopic.topic_id).map((reason) => `${pendingTopic.title}: ${reason}`)
    );
  }
  checks.push({
    id: "review-quality",
    label: "검토 완료 조건",
    status: reviewIssues.length > 0 ? "down" : autoFixed.length > 0 ? "warn" : "ok",
    detail: reviewIssues.length > 0
      ? reviewIssues.slice(0, 3).join(" / ")
      : autoFixed.length > 0
        ? `조건이 깨진 ${autoFixed.length}개는 자동 조치하고 이번 등록에서 뺐습니다. 나머지는 그대로 진행합니다.`
        : drafts.length > 0 ? "모든 대상이 검토 완료 조건을 충족합니다." : "신규 검토 대상 없음",
    ...(reviewIssues.length > 0 ? {
      action: "이미 예약 대기(미등록)로 잡힌 글이라 자동으로 내릴 수 없습니다. 글 카드의 '예약 대기 취소'로 되돌린 뒤 초안을 열어 고쳐주세요.",
    } : {}),
    ...(autoFixed.length > 0 ? { posts: autoFixed } : {}),
  });

  checks.push({
    id: "drafts",
    label: "발행 대상",
    status: drafts.length > 0 || pendingCount > 0 ? "ok" : "down",
    detail: drafts.length > 0
      ? `검토 완료 ${drafts.length}개${pendingCount > 0 ? `, 미처리 예약 ${pendingCount}개` : ""}`
      : pendingCount > 0
        ? `미처리 예약 ${pendingCount}개 재개 가능`
        : autoFixed.length > 0
          ? "자동 조치한 글을 빼고 나니 지금 등록할 글이 없습니다. 이미지가 다 만들어지면 다시 눌러주세요."
          : "검토 완료 상태 초안이나 미처리 예약이 없습니다.",
  });

  let categoryMapOk = true;
  const items = drafts.map((draft) => {
    let category: { categoryNo: number | null; matched: boolean; reason: string };
    try {
      const resolved = resolveNaverCategoryNo(draft.category);
      category = {
        categoryNo: resolved.categoryNo,
        matched: resolved.matched,
        reason: resolved.reason,
      };
    } catch (err) {
      categoryMapOk = false;
      category = {
        categoryNo: null,
        matched: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    const image = inspectImages(draft.body_md ?? "", draft.body_images_payload, draftImageSlots(draft.draft_id));
    return {
      draft_id: draft.draft_id,
      topic_id: draft.topic_id,
      title: draft.title,
      category: draft.category,
      categoryNo: category.categoryNo,
      categoryMatched: category.matched,
      categoryReason: category.reason,
      images: image,
    };
  });

  // 매핑 실패는 down — worker가 발행을 중단하므로(잘못된 카테고리에 쌓이는 걸 막음) 경고가 아니다.
  const unmatched = items.filter((item) => !item.categoryMatched);
  checks.push({
    id: "category-map",
    label: "카테고리 매핑",
    status: !categoryMapOk || unmatched.length > 0 ? "down" : "ok",
    detail: !categoryMapOk
      ? "카테고리 매핑 파일을 읽을 수 없습니다. npm run naver:categories 실행 필요"
      : unmatched.length > 0
        ? `매핑 없는 카테고리 ${unmatched.length}개(${[...new Set(unmatched.map((i) => i.category))].join(", ")})`
        : "모든 대상 카테고리 매핑 확인됨",
    ...(!categoryMapOk || unmatched.length > 0 ? {
      action: "네이버 블로그 관리에서 이 카테고리를 만든 뒤 터미널에서 npm run naver:categories를 실행하세요. 엉뚱한 카테고리에 올라가지 않게 자동 진행하지 않습니다.",
      posts: unmatched.map((item) => ({ draft_id: item.draft_id, title: item.title, reason: item.category })),
    } : {}),
  });

  const missingRepresentative = items.filter((item) => !item.images.representativeReady).length;
  const missingBody = items.reduce((sum, item) => sum + item.images.missingBody, 0);
  const failedImages = items.reduce((sum, item) => sum + item.images.failed, 0);
  checks.push({
    id: "images",
    label: "이미지 준비",
    status: missingRepresentative > 0 || missingBody > 0 || failedImages > 0 ? "down" : "ok",
    detail: missingRepresentative > 0
      ? `대표 이미지 누락 ${missingRepresentative}개`
      : missingBody > 0 || failedImages > 0
        ? `본문 누락 ${missingBody}개, 실패 ${failedImages}개`
        : "대표/본문 이미지 준비됨",
  });

  const preview = previewSchedules(new Date());
  checks.push({
    id: "schedule-slots",
    label: "예약 슬롯",
    status: preview.scheduled.length > 0 ? "ok" : drafts.length > 0 ? "down" : pendingCount > 0 ? "ok" : "warn",
    detail: preview.scheduled.length > 0
      ? `${preview.scheduled.length}개 예약 가능${preview.remaining > 0 ? `, ${preview.remaining}개 미배정` : ""}`
      : drafts.length > 0
        ? "30일 안에 배정 가능한 슬롯이 없습니다."
        : pendingCount > 0
          ? `기존 예약 ${pendingCount}개 등록 재개`
          : "발행 대상 없음",
  });

  const canPublish = checks.every((check) => check.status !== "down");
  return NextResponse.json({
    canPublish,
    checks,
    items,
    preview,
    pendingCount,
  });
}

function inspectImages(bodyMd: string, payload: string | null, slots: ProductSlotOptions = {}) {
  const headings = bodyImageHeadings(bodyMd, slots);
  const expectedBody = headings.length;
  let images: BodyImagesPayload["images"] = [];
  if (payload) {
    try {
      images = (JSON.parse(payload) as BodyImagesPayload).images ?? [];
    } catch {
      images = [];
    }
  }
  const representativeReady = images.some(
    (img) => img.sectionIndex === -1 && img.status === "done" && img.imageUrl
  );
  let doneBody = 0;
  let failed = 0;
  for (const h of headings) {
    const img = images.find((item) => item.sectionIndex === h.sectionIndex);
    if (img?.status === "done" && img.imageUrl) doneBody++;
    if (img?.status === "failed") failed++;
  }
  return {
    representativeReady,
    expectedBody,
    doneBody,
    missingBody: Math.max(0, expectedBody - doneBody),
    failed,
  };
}

export const POST = withAccount(handlePOST);
