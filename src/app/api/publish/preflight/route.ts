import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { db, type BodyImagesPayload } from "@/lib/db";
import { extractBodyHeadings } from "@/lib/markdown";
import { previewSchedules } from "@/lib/scheduler";
import { resolveNaverCategoryNo } from "@/lib/naver-categories";
import { ensureNaverSession } from "@/lib/ensure-naver-session";
import { reviewCompletionIssues } from "@/lib/topic-state";
import {
  naverConflictLabel,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

type CheckStatus = "ok" | "warn" | "down";

interface CheckItem {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
}

interface DraftCheckRow {
  draft_id: number;
  topic_id: number;
  title: string;
  body_md: string | null;
  category: string;
  body_images_payload: string | null;
}

async function handleGET() {
  const lease = tryAcquireNaverOperation("publish-preflight", "발행 사전 점검");
  if (!lease) {
    return NextResponse.json(
      { error: `다른 네이버 작업(${naverConflictLabel()})이 실행 중입니다.` },
      { status: 409 }
    );
  }
  const conn = db();
  const drafts = conn
    .prepare(
      `SELECT d.id as draft_id, d.topic_id, d.title, d.body_md,
              t.category,
              dbi.payload as body_images_payload
       FROM drafts d
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
       WHERE t.status = 'review_done'
       ORDER BY d.id ASC`
    )
    .all() as DraftCheckRow[];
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
  checks.push({
    id: "naver-session",
    label: "네이버 로그인",
    status: login.ok ? "ok" : "down",
    detail: login.reloggedIn ? `자동 재로그인 완료 — ${login.message}` : login.message,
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
    status: reviewIssues.length > 0 ? "down" : "ok",
    detail: reviewIssues.length > 0
      ? reviewIssues.slice(0, 3).join(" / ")
      : drafts.length > 0 ? "모든 대상이 검토 완료 조건을 충족합니다." : "신규 검토 대상 없음",
  });

  checks.push({
    id: "drafts",
    label: "발행 대상",
    status: drafts.length > 0 || pendingCount > 0 ? "ok" : "down",
    detail: drafts.length > 0
      ? `검토 완료 ${drafts.length}개${pendingCount > 0 ? `, 미처리 예약 ${pendingCount}개` : ""}`
      : pendingCount > 0
        ? `미처리 예약 ${pendingCount}개 재개 가능`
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

    const image = inspectImages(draft.body_md ?? "", draft.body_images_payload);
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
        ? `매핑 없는 카테고리 ${unmatched.length}개(${[...new Set(unmatched.map((i) => i.category))].join(", ")}) — 네이버에 카테고리 생성 후 npm run naver:categories 실행 필요`
        : "모든 대상 카테고리 매핑 확인됨",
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

function inspectImages(bodyMd: string, payload: string | null) {
  const headings = extractBodyHeadings(bodyMd).filter((h) => !h.isClosing);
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

export const GET = withAccount(handleGET);
