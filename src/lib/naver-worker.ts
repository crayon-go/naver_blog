// publish_schedules의 pending 항목을 직렬로 네이버에 예약등록.
//
// 책임:
//   - status='pending' 항목 조회 (scheduled_at 오름차순)
//   - 각 항목을 processing으로 선점해 중복 실행 방지
//   - 각 항목에 대해 publishToNaver({ mode: 'reserve' }) 호출
//   - 성공 → publish_schedules.status='submitted', naver_post_url 저장
//   - 실패(발행 버튼 전) → publish_schedules.status='failed', 주제는 review_done — 다음 배정 때 지우고 다시 등록
//   - 버튼 뒤 결과 미확인 → 'submitted_unverified' — 예약 시각 뒤 다음 발행 배치의 글 목록 확인 때 자동 정리(publish-reconcile)
//   - 호출자는 onItemStart/onItemDone 콜백으로 진행 상황을 받을 수 있음

import { db } from "./db";
import { blogName, blogSignature, requireBlogId } from "./blog-identity";
import { prepareChecklistCard } from "./checklist-card";
import { currentAccountKeyOrNull } from "./account-context";
import { BLANK_LINE_HTML, bodyImageHeadings, extractBodyHeadings, hookToHtml, mdToHtml, splitBodyByHeadings, type MarkdownLayout, type ProductSlotOptions } from "./markdown";
import { formatOf } from "./content-formats";
import { resolveNaverCategoryNo } from "./naver-categories";
import { publishToNaver, type BodyBlockInput, type BlockInsert } from "./naver-publisher";
import type { BodyImagesPayload } from "./db";
import { selectRelatedPosts, recordRelatedLinkUsage } from "./related-posts";
import { ensureDisclosureBanner } from "./disclosure-banner";
import { prepareInfoCards } from "./info-cards";
import { draftImageSlots } from "./content-track-store";
import { categoryUsesChecklistCard, trackOfSource, usesProductSlots } from "./content-track";
import { affiliateEnabled } from "./affiliate-setting";
import { backfillPostUrls } from "./post-url-backfill";
import { logOperation } from "./operation-log";
import { ensureNaverSession } from "./ensure-naver-session";
import { parseNaverTags } from "./tags";
import { dataPath } from "./data-path";
import { imageGenerationEnabled } from "./image-mode";
import { AFFILIATE_DISCLOSURE, AFFILIATE_PROVIDER_LABEL, prepareAffiliateLinks, type AffiliatePick } from "./affiliate-links";

// 상품 링크 넣는 방식: card = 소개 문장만 붙여 넣고 발행기가 그 아래에 주소를 쳐 상품 카드로 바꾼다,
// text = 소개 문장 + '상품명 보러가기' 글자 링크를 함께 붙여 넣는다(카드가 계속 안 될 때의 마지막 방식).
export type AffiliateMode = "card" | "text";
import type { PublishSummary } from "./publish-summary";
import { PUBLISH_LEAD_TIME_MS, publishDayBounds, publishDayBudget, type PublishScope } from "./publish-scope";
import fs from "node:fs";
import path from "node:path";

interface PendingItem {
  schedule_id: number;
  draft_id: number;
  scheduled_at: string;
  draft_title: string;
  draft_body_md: string;
  draft_tags: string;
  topic_id: number;
  topic_category: string;
  // 글 갈래 표지(content-track.ts) — 홈판 갈래 글은 쇼핑 상품을 붙이지 않는다.
  topic_source?: string | null;
  body_images_payload: string | null;
}

export interface ItemStartEvent {
  schedule_id: number;
  draft_id: number;
  title: string;
  scheduled_at: string;
}

export interface ItemDoneEvent {
  schedule_id: number;
  draft_id: number;
  ok: boolean;
  naver_post_url?: string;
  error?: string;
}

export interface ItemStepEvent {
  schedule_id: number;
  draft_id: number;
  step: string;
}

export type WorkerSummary = PublishSummary;

export interface WorkerHooks {
  onBatchStart?: (total: number) => void;
  onClaimSkipped?: (count: number) => void;
  onItemStart?: (it: ItemStartEvent) => void;
  onItemStep?: (it: ItemStepEvent) => void;
  onItemDone?: (it: ItemDoneEvent) => void;
}

export interface WorkerOptions {
  scope?: PublishScope;
  headed?: boolean;
  // 취소 신호. 다음 항목을 시작하기 전 검사 — 진행 중 1건은 끝까지 처리 후 멈춘다.
  signal?: AbortSignal;
}


export interface WorkerServices {
  publishToNaver: typeof publishToNaver;
  backfillPostUrls: typeof backfillPostUrls;
  ensureNaverSession: typeof ensureNaverSession;
  resolveNaverCategoryNo: typeof resolveNaverCategoryNo;
  // 쇼핑 상품 링크(쿠팡파트너스) 준비. 없으면(오프라인 테스트) 링크 없이 발행한다 — 운영 기본값에는 항상 있다.
  prepareAffiliateLinks?: typeof prepareAffiliateLinks;
}

export async function runScheduledRegistrations(
  hooks: WorkerHooks = {},
  options: WorkerOptions = {},
  services: WorkerServices = { publishToNaver, backfillPostUrls, ensureNaverSession, resolveNaverCategoryNo, prepareAffiliateLinks }
): Promise<WorkerSummary> {
  const conn = db();
  const scope = options.scope;
  const bounds = scope ? publishDayBounds(scope) : [null, null];

  const items = conn
    .prepare(
      `SELECT ps.id as schedule_id, ps.draft_id, ps.scheduled_at,
              d.title as draft_title, d.body_md as draft_body_md, d.tags as draft_tags,
              t.id as topic_id, t.category as topic_category, t.topic_source as topic_source,
              dbi.payload as body_images_payload
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN draft_body_images dbi ON dbi.draft_id = d.id
       WHERE ps.status = 'pending'
         AND (? IS NULL OR (ps.scheduled_at >= ? AND ps.scheduled_at < ?))
       ORDER BY ps.scheduled_at ASC, ps.id ASC`
    )
    .all(bounds[0], ...bounds) as PendingItem[];
  if (scope) items.splice(publishDayBudget(scope).remoteRemaining);

  const updateOk = conn.prepare(
    `UPDATE publish_schedules
     SET status='submitted', naver_post_url=?, error_message=NULL, submitted_at=datetime('now')
     WHERE id=?`
  );
  const updateUnverified = conn.prepare(
    `UPDATE publish_schedules
     SET status='submitted_unverified', naver_post_url=?, error_message=?, submitted_at=datetime('now')
     WHERE id=?`
  );
  const updateFail = conn.prepare(
    `UPDATE publish_schedules
     SET status='failed', error_message=?
     WHERE id=?`
  );
  const claim = conn.prepare(
    `UPDATE publish_schedules
     SET status='processing', error_message=NULL
      WHERE id=? AND status='pending'
        AND (? IS NULL OR (scheduled_at >= ? AND scheduled_at < ?))`
  );
  const restoreTopicForRetry = conn.prepare(
    `UPDATE topics SET status='review_done' WHERE id=?`
  );
  const dropStaleSchedule = conn.prepare(`DELETE FROM publish_schedules WHERE id=?`);

  const summary: WorkerSummary = {
    total: items.length,
    success: 0,
    failed: 0,
    unattempted: 0,
    claimSkipped: 0,
    stopReason: null,
  };

  // 세션성 오류 패턴 — 배치 중간에 세션이 풀리면 나오는 에러들.
  // 2026-06-02 사고: 세션 만료 상태로 같은 글이 16연속 실패(브라우저 강제종료 에러).
  // 이런 오류가 나오면 다음 항목 전에 ensureNaverSession으로 자동 재로그인을 시도하고,
  // 복구 불가면 배치를 중단한다(남은 pending은 다음 발행 run이 처리).
  const SESSION_ERROR_RE = /(nidlogin|로그인 만료|세션|Target page, context or browser has been closed|browser has been closed)/i;
  let consecutiveFailures = 0;

  // 지나간 예약 슬롯은 네이버가 받지 않는다 — 등록을 시도해도 100% 실패하고,
  // 정렬이 scheduled_at ASC라 배치 맨 앞에서 3연속 실패 서킷브레이커를 태워 뒤의 정상 예약까지
  // 막는다. (2026-09-04 실측: 발행이 며칠 막히면 어제 계획한 '내일' 슬롯이 오늘 과거가 된다.)
  // 그래서 시도하지 않고 슬롯을 버리고 토픽을 review_done으로 돌린다 → 다음 실행의
  // planAndPersistSchedules가 내일 이후로 다시 잡는다.
  const dueCutoff = Date.now() + PUBLISH_LEAD_TIME_MS;
  const registrable: PendingItem[] = [];
  for (const it of items) {
    if (new Date(it.scheduled_at).getTime() > dueCutoff) {
      registrable.push(it);
      continue;
    }
    if (scope) continue; // AUTO never cleans up unrelated/stale schedules.
    dropStaleSchedule.run(it.schedule_id);
    restoreTopicForRetry.run(it.topic_id);
    logOperation({
      kind: "publish",
      status: "warn",
      message: `예약 시각이 이미 지나 건너뜀(다음 실행에서 재배치): ${it.draft_title}`,
      topicId: it.topic_id,
      draftId: it.draft_id,
      detail: { scheduledAt: it.scheduled_at },
    });
  }
  // Scoped stale rows remain intact, but must still be reported as unattempted.
  summary.total = scope ? items.length : registrable.length;
  hooks.onBatchStart?.(summary.total);

  // 관련글 링크를 붙이기 전에, 이미 발행된 예약글들의 URL을 먼저 채운다.
  // (예약 발행은 URL이 비어 저장되므로, 백필해야 관련글 후보로 잡힌다.)
  // 대상이 0개면 브라우저를 안 띄우므로 비용이 없다. 실패해도 발행은 계속 진행.
  if (registrable.length > 0) {
    // AUTO enriches elapsed posts only, under the enclosing publish operation lock.
    // 주소 보강은 부가 작업이라 발행 결과를 바꾸지 않는다. 다만 실패는 남긴다.
    await services.backfillPostUrls(scope ? { publishedOnly: true } : undefined).catch((err) => {
      console.warn(`[publish] 글 주소 보강 실패: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  // 쇼핑 상품 링크 1개(+예비) — 브라우저를 한 번만 열어 배치 전체를 미리 준비한다.
  // 쇼핑몰 쪽 문제로 못 가져온 글은 아래에서 상품 없이 올린다(그 글만 빠지고 배치는 계속).
  // 홈판 갈래 글은 상품 카드·대가성 배너 없이 올린다(content-track.ts HOMEFEED_AFFILIATE) — 준비 대상에서 뺀다.
  // 쇼핑 상품을 끈 계정(affiliate-setting.ts)은 글 전부를 뺀다 — 쿠팡 브라우저를 열지도 않는다.
  const affiliateOn = affiliateEnabled();
  // IT/AI·경제/재테크 글도 뺀다(content-track.ts NO_AFFILIATE_CATEGORIES).
  const productDrafts = registrable.filter((it) => usesProductSlots(trackOfSource(it.topic_source), affiliateOn, it.topic_category));
  const affiliate = services.prepareAffiliateLinks && productDrafts.length > 0 && !options.signal?.aborted
    ? await services.prepareAffiliateLinks(productDrafts.map((it) => ({
      draftId: it.draft_id,
      title: it.draft_title,
      category: it.topic_category,
      bodyMd: it.draft_body_md ?? "",
    })))
    : null;

  for (const it of registrable) {
    // 취소 요청을 받았으면 다음 항목을 시작하지 않는다(진행 중 1건은 이미 끝난 상태).
    if (options.signal?.aborted) {
      summary.stopReason = "cancelled";
      break;
    }
    const claimed = conn.transaction(() => {
      if (scope && publishDayBudget(scope).remoteRemaining === 0) return { changes: 0 };
      return claim.run(it.schedule_id, bounds[0], ...bounds);
    }).immediate();
    if (claimed.changes === 0) {
      summary.claimSkipped++;
      hooks.onClaimSkipped?.(summary.claimSkipped);
      continue;
    }
    logOperation({
      kind: "publish",
      status: "started",
      message: `네이버 예약 등록 시작: ${it.draft_title}`,
      topicId: it.topic_id,
      draftId: it.draft_id,
      scheduleId: it.schedule_id,
      detail: { scheduledAt: it.scheduled_at, category: it.topic_category },
    });

    hooks.onItemStart?.({
      schedule_id: it.schedule_id,
      draft_id: it.draft_id,
      title: it.draft_title,
      scheduled_at: it.scheduled_at,
    });

    try {
      const { categoryNo, matched } = services.resolveNaverCategoryNo(it.topic_category);
      // 매핑 실패 시 기본 카테고리로 조용히 발행되면 잘못된 카테고리에 글이 쌓인다.
      // (신규 카테고리를 코드에만 추가하고 네이버에 안 만든 경우) → 발행을 중단하고 원인을 남긴다.
      if (!matched) {
        throw new Error(
          `카테고리 매핑 실패: '${it.topic_category}'. 네이버 블로그에 카테고리를 만든 뒤 \`npm run naver:categories\`를 실행하세요.`
        );
      }
      // 글 끝에 같은 카테고리에서 내용이 가까운 발행글 링크 주소 1개 추가(가까운 글이 없으면 생략).
      // 마크다운 블록(제목·하이퍼링크 목록) ❌ — URL 주소만 넣어 네이버가 썸네일 카드로 변환.
      // 사용 횟수 카운트는 발행 성공 후 recordRelatedLinkUsage로 반영한다.
      const relatedPicks = selectRelatedPosts(it.topic_category, it.draft_id);
      const relatedUrls = relatedPicks.map((p) => p.url);
      const usedDraftIds = relatedPicks.map((p) => p.draftId);
      const bodyMd = it.draft_body_md ?? "";
      // 개편 카테고리(content-formats.ts) 글은 새 모양(왼쪽 정렬 문단형).
      const layout: MarkdownLayout = formatOf(it.topic_category, it.topic_source) ? "news" : "classic";
      const html = mdToHtml(bodyMd, { layout });
      const tags = parseNaverTags(it.draft_tags);
      const productSlots = usesProductSlots(trackOfSource(it.topic_source), affiliateOn, it.topic_category);
      const prepared = productSlots ? affiliate?.get(it.draft_id) : undefined;
      // 검색만 되면 상품은 늘 넣는다(affiliate-links.ts). 여기 오는 건 쇼핑몰(쿠팡파트너스) 쪽 문제(접속
      // 불가·차단·검색 실패)로 상품을 못 가져온 경우 — 그때는 상품 없이 글을 예정대로 올린다(2026-10-25 사용자 결정).
      if (affiliate && productSlots && !Array.isArray(prepared)) {
        logOperation({
          kind: "publish",
          status: "warn",
          message: `${AFFILIATE_PROVIDER_LABEL} 상품을 못 가져와 상품 없이 등록합니다: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { error: prepared?.message ?? "결과 없음" },
        });
      }
      let picks = Array.isArray(prepared) ? prepared : undefined;
      // 블록 분할 발행: 인사말 뒤 스티커+대표이미지, 소제목별 본문이미지/스티커 + 상품 링크.
      // 상품 링크는 카드 방식으로 넣고, 본문 검사에 걸리면 다시 입력한다(최대 3번). 발행기가 카드로 못 넣은 상품을
      // 알려 주면 그 상품을 예비 상품(다음으로 잘 맞는 것, 링크도 새것)으로 바꿔 카드로 한 번 더, 예비가 없거나 또 안 되면
      // 그 상품만 글자 링크. 모르면 카드로 한 번 더, 마지막엔 전부 글자 링크.
      // 같은 주소를 다시 넣으면 매번 똑같이 카드가 안 됐다(10-28~11-06 6건 모두 두 번째도 실패) — 같은 주소로 반복하지 않는다.
      // 검사는 최종 버튼 전이라 에디터를 새로 열어 다시 입력해도 중복 글이 생기지 않는다(2026-10-23 사용자 결정: 실패 없이 제대로 올린다).
      const maxAttempts = picks?.length ? 3 : 1;
      const textUrls = new Set<string>();
      const modeOf = (pick: AffiliatePick): AffiliateMode => (textUrls.has(pick.url) ? "text" : "card");
      let result!: Awaited<ReturnType<typeof services.publishToNaver>>;
      const checklistCard = await prepareChecklistCard(it.draft_id, bodyMd, {
        title: "한눈에 보는 체크리스트", footer: blogName(), accountKey: currentAccountKeyOrNull(), productSlots,
        checklistCard: categoryUsesChecklistCard(it.topic_category),
      });
      // 개편 형식 글의 본문 그림 = 본문의 타임라인·표·순서·인물 목록을 옮긴 정보 카드. 카드 실패는 그 그림만 빼고 간다.
      const infoCards = layout === "news"
        ? await prepareInfoCards(it.draft_id, bodyMd, { accountKey: currentAccountKeyOrNull(), footer: blogName() }).catch(() => [])
        : [];
      // 대가성 문구는 배너 이미지로(disclosure-banner.ts). 배너 때문에 실패하면 그 글은 글자 문구로 다시 넣는다 —
      // 문구 없이 올라가는 일은 없다(배너든 글자든 본문 검사가 확인한다).
      let bannerPath = picks?.length ? await ensureDisclosureBanner(AFFILIATE_DISCLOSURE) : null;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (attempt > 0 && attempt === maxAttempts - 1) {
          picks?.forEach((pick) => textUrls.add(pick.url));
          bannerPath = null; // 마지막 시도는 가장 단순한 방식(글자 링크·글자 문구)
        }
        const cardPicks = picks?.filter((pick) => modeOf(pick) === "card") ?? [];
        const bodyBlocks = buildBodyBlocks(bodyMd, it.body_images_payload, undefined, picks ?? [], modeOf, checklistCard, bannerPath, layout, infoCards, draftImageSlots(it.draft_id));
        const bannerUsed = Boolean(bodyBlocks?.[0]?.after?.some((ins) => ins.type === "image" && ins.role === "disclosure"));
        // 통짜 paste 폴백(블록 없음)일 때만 대표이미지를 맨 앞에 삽입.
        const thumbPath = bodyBlocks ? undefined : resolveRepresentativePath(it.body_images_payload);
        result = await services.publishToNaver({
          blogId: requireBlogId(),
          title: it.draft_title,
          bodyHtml: html,
          bodyBlocks: bodyBlocks ?? undefined,
          tags,
          categoryNo,
          thumbnailFilePath: thumbPath,
          relatedUrls,
          relatedIntro: relatedUrls.length ? relatedIntroFor(it.draft_id) : undefined,
          affiliateCards: cardPicks.length ? cardPicks.map((pick) => ({ lead: pick.lead, url: pick.url })) : undefined,
          // 발행 패널을 열기 전에 에디터 본문을 원고와 대조한다 — 빠진 소제목·상품 링크·카드가 있으면 다시 입력한다.
          verifyBody: {
            headings: extractBodyHeadings(bodyMd).map((heading) => heading.heading),
            // 카드 상품은 카드 수·소개 문장으로 확인한다(카드는 주소를 에디터 DOM에 남기지 않는다).
            links: picks?.filter((pick) => modeOf(pick) === "text").map((pick) => pick.url) ?? [],
            minCards: cardPicks.length ? cardPicks.length + relatedUrls.length : undefined,
            disclosure: picks?.length && !bannerUsed ? AFFILIATE_DISCLOSURE : undefined,
            disclosureBanner: bannerUsed || undefined,
            leads: picks?.map((pick) => pick.lead),
          },
          visibility: "전체공개",
          layout,
          mode: "reserve",
          scheduledAt: new Date(it.scheduled_at),
          headed: options.headed ?? false,
          onStep: (step) => hooks.onItemStep?.({
            schedule_id: it.schedule_id,
            draft_id: it.draft_id,
            step,
          }),
        });
        // 배너 올리기·표지 대표 지정·배너 확인에서 걸렸으면 글자 문구로 바꿔 다시 넣는다(상품 카드는 그대로).
        if (!result.ok && bannerUsed && attempt < maxAttempts - 1 && isDisclosureBannerFailure(result)) {
          bannerPath = null;
          logOperation({
            kind: "publish",
            status: "warn",
            message: `대가성 문구 배너를 넣지 못해 글자 문구로 다시 입력합니다(${attempt + 2}/${maxAttempts}): ${it.draft_title}`,
            topicId: it.topic_id,
            draftId: it.draft_id,
            scheduleId: it.schedule_id,
            detail: { error: result.error, lastStep: result.lastStep },
          });
          continue;
        }
        if (result.ok || result.lastStep !== "verify-body" || attempt === maxAttempts - 1) break;
        const misses = result.affiliateCardMisses ?? [];
        const missedUrls = new Set(misses.map((miss) => miss.url));
        const missDetail = misses.map((miss) => ({ ...miss, keyword: picks?.find((pick) => pick.url === miss.url)?.keyword }));
        let swapped = 0;
        let texted = 0;
        picks = picks?.map((pick) => {
          if (!missedUrls.has(pick.url)) return pick;
          if (pick.backup) {
            swapped++;
            return { ...pick.backup, sectionIndex: pick.sectionIndex };
          }
          texted++;
          textUrls.add(pick.url);
          return pick;
        });
        const how = attempt + 1 < maxAttempts - 1
          ? [swapped ? `, 카드가 안 된 상품 ${swapped}개를 예비 상품으로` : "", texted ? `, 카드가 안 된 상품 ${texted}개만 글자 링크` : ""].join("")
          : ", 글자 링크 방식";
        logOperation({
          kind: "publish",
          status: "warn",
          message: `본문 확인에 걸려 다시 입력합니다(${attempt + 2}/${maxAttempts}${how}): ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: {
            error: result.error,
            // 어느 상품이 왜 카드가 안 됐는지 — lead-not-found(소개 문장 못 찾음) / no-card(주소가 카드로 안 바뀜)
            cardMisses: missDetail,
          },
        });
      }

      if (result.ok && result.unverified) {
        // 최종 버튼은 눌렸다 — 다시 등록하면 중복 글이 생길 수 있어 '확인 필요'로 남긴다.
        // 주제는 예약 상태를 유지하고, 예약 시각이 지난 뒤 글 주소 보강(위 backfill) 때 글 목록과 대조해 정리한다.
        updateUnverified.run(result.url ?? null, result.error ?? null, it.schedule_id);
        logOperation({
          kind: "publish",
          status: "warn",
          message: `네이버 예약 등록 확인 필요: ${it.draft_title} — 발행 버튼은 눌렸지만 결과를 확인하지 못했습니다.`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { error: result.error, lastStep: result.lastStep },
        });
        summary.failed++;
        hooks.onItemDone?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: false,
          error: `확인 필요: ${result.error ?? "결과 미확인"}`,
        });
        // 세션 오류 문구가 섞여도 재로그인은 하지 않는다 — 버튼을 누른 뒤의 브라우저 종료 등은 세션 문제가 아니다.
        if (await shouldStopBatch("", ++consecutiveFailures)) break;
      } else if (result.ok) {
        updateOk.run(result.url ?? null, it.schedule_id);
        // 관련글로 노출된 글들의 분배 카운트 +1 (다음 발행 때 적게 쓰인 글이 우선됨).
        recordRelatedLinkUsage(usedDraftIds);
        logOperation({
          kind: "publish",
          status: "success",
          message: `네이버 예약 등록 완료: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: {
            url: result.url,
            lastStep: result.lastStep,
            affiliate: picks?.map((pick) => {
              const { keyword, productId, productName, commissionRate, url, reused } = pick;
              return { keyword, productId, productName, commissionRate, url, reused, mode: modeOf(pick) };
            }),
          },
        });
        summary.success++;
        consecutiveFailures = 0;
        hooks.onItemDone?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: true,
          naver_post_url: result.url,
        });
      } else {
        updateFail.run(result.error ?? "unknown", it.schedule_id);
        restoreTopicForRetry.run(it.topic_id);
        logOperation({
          kind: "publish",
          status: "failed",
          message: `네이버 예약 등록 실패: ${it.draft_title}`,
          topicId: it.topic_id,
          draftId: it.draft_id,
          scheduleId: it.schedule_id,
          detail: { error: result.error, lastStep: result.lastStep },
        });
        summary.failed++;
        consecutiveFailures++;
        hooks.onItemDone?.({
          schedule_id: it.schedule_id,
          draft_id: it.draft_id,
          ok: false,
          error: result.error,
        });
        if (await shouldStopBatch(result.error ?? "", consecutiveFailures)) break;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateFail.run(msg, it.schedule_id);
      restoreTopicForRetry.run(it.topic_id);
      logOperation({
        kind: "publish",
        status: "failed",
        message: `네이버 예약 등록 실패: ${it.draft_title}`,
        topicId: it.topic_id,
        draftId: it.draft_id,
        scheduleId: it.schedule_id,
        detail: { error: msg },
      });
      summary.failed++;
      consecutiveFailures++;
      hooks.onItemDone?.({
        schedule_id: it.schedule_id,
        draft_id: it.draft_id,
        ok: false,
        error: msg,
      });
      if (await shouldStopBatch(msg, consecutiveFailures)) break;
    }
  }

  summary.unattempted = Math.max(0, summary.total - summary.success - summary.failed);
  return summary;

  // 실패 후 배치를 계속할지 판단. 세션성 오류면 재로그인을 시도해 복구되면 계속,
  // 복구 불가면 중단. 원인 불명이라도 3연속 실패면 중단(서킷브레이커) — 같은 원인으로
  // 남은 항목을 전부 태우는 것을 막는다. 중단해도 pending은 남아 다음 run이 재시도한다.
  async function shouldStopBatch(errorMsg: string, consecutive: number): Promise<boolean> {
    if (SESSION_ERROR_RE.test(errorMsg)) {
      logOperation({
        kind: "publish",
        status: "warn",
        message: "세션성 오류 감지 — 자동 재로그인 후 배치 계속을 시도합니다.",
        detail: { error: errorMsg.slice(0, 200) },
      });
      const sess = await services.ensureNaverSession().catch(() => ({ ok: false as const, message: "세션 확인 실패", reloggedIn: false }));
      if (sess.ok) {
        consecutiveFailures = 0; // 복구됨 — 카운터 리셋하고 다음 항목 진행
        logOperation({ kind: "publish", status: "progress", message: `세션 복구 완료(${sess.reloggedIn ? "재로그인" : "세션 유효"}) — 발행을 계속합니다.` });
        return false;
      }
      logOperation({ kind: "publish", status: "failed", message: `세션 복구 실패 — 발행 배치 중단: ${sess.message}` });
      summary.stopReason = "session";
      return true;
    }
    if (consecutive >= 3) {
      summary.stopReason = "circuit_breaker";
      logOperation({
        kind: "publish",
        status: "failed",
        message: `연속 실패 ${consecutive}회 — 발행 배치를 중단합니다(남은 예약은 다음 실행에서 재시도).`,
      });
      return true;
    }
    return false;
  }
}

// 본문 이미지 URL(/api/drafts/{id}/thumbnails/images/{file})을 로컬 파일 경로로 변환.
function imageUrlToLocalPath(url: string | null): string | null {
  if (!url) return null;
  const m = url.match(/\/api\/drafts\/(\d+)\/thumbnails\/images\/(.+)$/);
  if (!m) return null;
  if (m[2].includes("/")) return null;
  const base = path.resolve(dataPath("thumbnails", m[1]));
  const candidate = path.resolve(base, m[2]);
  if (!candidate.startsWith(`${base}${path.sep}`)) return null;
  return fs.existsSync(candidate) ? candidate : null;
}

// body_md를 소제목 블록으로 나누고, 각 블록 뒤에 삽입할 요소(스티커/이미지)를 구성한다.
// 배치 규칙(사용자 요청):
//   - 인사말 뒤 → 스티커 1개 → 대표이미지
//   - 각 본문 소제목 블록 뒤 → 그 섹션 본문 이미지(상품 카드가 붙는 소제목은 이미지·스티커 없이 상품 카드만, 2026-10-27)
//   - 중간 소제목 1곳 뒤 → 스티커 1개
//   - 마무리 섹션 마지막 문장 직전 → 스티커 1개
// 이미지 생성 미포함 모드(image-mode.ts)면 이미지는 필수가 아니다 — 있는 이미지는 쓰고,
// 이미지가 없는 소제목 자리에는 스티커를 넣어 글 호흡을 유지한다.
export function buildBodyBlocks(
  bodyMd: string,
  bodyImagesPayload: string | null,
  imagesRequired = imageGenerationEnabled(),
  affiliate: readonly AffiliatePick[] = [],
  // 상품마다 다르게 줄 수 있다 — 카드가 안 된 상품만 글자 링크로 다시 넣을 때.
  affiliateMode: AffiliateMode | ((pick: AffiliatePick) => AffiliateMode) = "card",
  checklistCard: { sectionIndex: number; filePath: string } | null = null,
  // 대가성 문구 배너 이미지 경로. 주면 문구를 글자 대신 이 이미지로 글 맨 위에 넣는다(표지가 있을 때만 —
  // 표지가 없으면 배너가 대표 이미지가 되므로 글자 문구로 넣는다).
  disclosureBannerPath: string | null = null,
  // 개편 형식(content-formats.ts) 글은 'news' — 왼쪽 정렬 문단형, 스티커·인사말·후킹 글머리 없음.
  layout: MarkdownLayout = "classic",
  // 'news' 글의 본문 그림 — 본문 내용을 옮긴 정보 카드(info-cards.ts). AI 본문 그림은 쓰지 않는다(12-19).
  infoCards: readonly { sectionIndex: number; filePath: string }[] = [],
  // 사진 자리를 정하는 옵션 — 이미지를 만들 때(draftImageSlots)와 같아야 한다. 다르면 만들지 않기로 한 소제목을 누락으로 보고 발행이 멈춘다.
  imageSlots: ProductSlotOptions = {}
): BodyBlockInput[] | null {
  if (!bodyImagesPayload && imagesRequired) throw new Error("발행 필수 이미지 정보가 없습니다.");

  let images: BodyImagesPayload["images"] = [];
  try {
    if (bodyImagesPayload) images = (JSON.parse(bodyImagesPayload) as BodyImagesPayload).images ?? [];
  } catch {
    if (imagesRequired) throw new Error("발행 이미지 정보가 손상됐습니다.");
  }
  const requiredSections = !imagesRequired ? []
    : layout === "news" ? [-1]
      : [-1, ...bodyImageHeadings(bodyMd, imageSlots).map((heading) => heading.sectionIndex)];
  for (const sectionIndex of requiredSections) {
    const image = images.find((item) => item.sectionIndex === sectionIndex && item.status === "done" && item.imageUrl);
    if (!image || !imageUrlToLocalPath(image.imageUrl)) {
      throw new Error(sectionIndex === -1 ? "대표 이미지 파일이 없습니다." : `본문 이미지 파일이 없습니다: section ${sectionIndex}`);
    }
  }
  const bySection = new Map<number, string>();
  for (const img of images) {
    if (img.status !== "done") continue;
    const local = imageUrlToLocalPath(img.imageUrl);
    if (local) bySection.set(img.sectionIndex, local);
  }
  const repPath = bySection.get(-1);

  const blocks = splitBodyByHeadings(bodyMd);
  const closingSections = new Set(
    extractBodyHeadings(bodyMd).filter((heading) => heading.isClosing).map((heading) => heading.sectionIndex)
  );
  if (layout === "news") {
    // 글머리(첫 문단 + 핵심 요약 인용구) → 대표 이미지 → 소제목마다 본문 → 그 소제목의 정보 카드(있을 때만). 마무리에는 그림 없음.
    // 상품·체크리스트 카드·스티커는 쓰지 않는다(12-13 개편: 쿠팡 전면 중단, 스티커·이모티콘 없음).
    // 소제목 AI 그림은 이미 만들어 둔 것이 있어도 넣지 않는다 — 회색 줄뿐인 의미 없는 그림이었다(12-19 사용자 지적).
    const cardBySection = new Map(infoCards.map((card) => [card.sectionIndex, card.filePath]));
    return blocks.map((b) => {
      const img = b.sectionIndex === -1 ? repPath : closingSections.has(b.sectionIndex) ? undefined : cardBySection.get(b.sectionIndex);
      return { html: mdToHtml(b.md, { layout: "news" }), after: img ? [{ type: "image" as const, filePath: img }] : undefined };
    });
  }
  // 본문 섹션(sectionIndex>=0) 인덱스 목록 — 중간 스티커 위치 계산용. 마무리는 제외.
  const bodyIdx = blocks
    .filter((b) => b.sectionIndex >= 0 && !closingSections.has(b.sectionIndex))
    .map((b) => b.sectionIndex);
  const midSection = bodyIdx.length >= 2 ? bodyIdx[Math.floor(bodyIdx.length / 2)] : -999;
  const links = placeAffiliateLinks(affiliate, bodyIdx);
  // 요양·욕창·치매처럼 무거운 글에 랜덤 귀여운 스티커가 붙으면 어색하다 — 그런 글은 스티커를 넣지 않는다.
  const stickers = !isSolemnTopic(bodyMd);
  const sticker = (): BlockInsert[] => (stickers ? [{ type: "sticker" }] : []);

  const out: BodyBlockInput[] = [];
  for (const b of blocks) {
    const after: BlockInsert[] = [];
    if (b.sectionIndex === -1) {
      // 첫 화면: 후킹 첫 문장 → 대표 이미지 → 인사말 → 도입(2026-11-04). 예전엔 인사말 3줄과 스티커 뒤에
      // 대표 이미지가 와서 모바일에서 답이 2~3번째 화면에야 보였다. 후킹 문장이 없으면 인사말 뒤에 둔다.
      const intro = splitIntroAfterGreeting(b.md);
      const opening = splitHookBeforeGreeting(intro.before);
      // 대표 이미지가 없으면(미포함 모드) 그 자리에 스티커 — 이미지 자리를 스티커가 채우는 규칙과 같다.
      const coverInserts: BlockInsert[] = repPath ? [{ type: "image", filePath: repPath }] : sticker();
      if (opening.hook) {
        out.push({ html: hookToHtml(opening.hook), after: coverInserts.length ? coverInserts : undefined });
        out.push({ html: mdToHtml(opening.greeting) });
      } else {
        out.push({ html: mdToHtml(intro.before), after: coverInserts.length ? coverInserts : undefined });
      }
      if (intro.after.trim()) out.push({ html: mdToHtml(intro.after) });
      const introLinks = links.get(-1);
      if (introLinks) out.push({ html: affiliateHtml(introLinks, affiliateMode) });
      continue;
    } else {
      // 본문 섹션: 섹션 이미지 + (중간/마지막이면) 스티커
      if (closingSections.has(b.sectionIndex)) {
        const closing = splitBeforeLastNonEmptyLine(b.md);
        // 마지막 줄이 진료·상담 권유면 그 앞에 캐릭터 스티커를 넣지 않는다 — "통증이 반복되면 진료가 먼저예요" 위에
        // 'OMG' 스티커가 붙어 글 분위기와 어긋났다(2026-11-19 검토).
        const closingSticker = stickers && !isCautionLine(closing.after);
        out.push({ html: mdToHtml(closing.before), after: closingSticker ? [{ type: "sticker" }] : undefined });
        if (closing.after.trim()) out.push({ html: mdToHtml(closing.after) });
        continue;
      }
      // 상품 카드가 붙는 소제목은 상품 사진이 그림 역할 — AI 사진을 더하면 큰 사진 두 장이 연달아 붙는다.
      // 예전 재고 글은 그 자리 이미지도 만들어져 있지만 넣지 않는다.
      const hasProducts = links.has(b.sectionIndex);
      // 체크리스트 섹션은 AI 사진 대신 코드로 그린 요약 카드(예전 재고 글에 사진이 있어도 카드가 우선).
      const card = !hasProducts && checklistCard?.sectionIndex === b.sectionIndex ? checklistCard.filePath : undefined;
      const img = hasProducts ? undefined : card ?? bySection.get(b.sectionIndex);
      // 이미지가 없는 섹션(미포함 모드·상품을 못 가져온 상품 자리)은 이미지 자리에 스티커 — 중간 스티커와 겹치면 한 개만.
      if (img) {
        after.push({ type: "image", filePath: img });
        if (b.sectionIndex === midSection) after.push(...sticker());
      } else if (!hasProducts) {
        after.push(...sticker());
      }
    }
    // 상품 링크는 그 소제목 본문과 함께 붙여 넣는다(아래 affiliateHtml 주석).
    const sectionLinks = links.get(b.sectionIndex);
    out.push({ html: mdToHtml(b.md) + (sectionLinks ? affiliateHtml(sectionLinks, affiliateMode) : ""), after: after.length ? after : undefined });
  }
  // 상품 링크가 있는 글은 대가성 문구를 글 맨 위에(2026-11-05 사용자 결정 — 쿠팡파트너스 규칙: 가장 상단).
  // 따로 블록으로 두면 다음 블록 첫 문단이 붙여 넣기에서 문구 문단에 합쳐진다(11-05 실측) — 첫 블록 앞머리에 넣는다.
  // 글머리와는 빈 줄 두 개를 둔다(사용자 결정 — 문구와 글머리가 붙어 보이지 않게).
  // 2026-11-19: 글자 문구가 네이버 글 요약의 첫 문장이 돼 모든 글 요약이 같은 광고 문구로 시작했다 → 표지가 있는 글은
  // 같은 자리에 배너 이미지로 넣는다(사용자 확인: 쿠팡파트너스가 이미지 표기 인정). 표지를 대표 이미지로 다시 지정하는 일과
  // 확인은 발행기가 한다(verifyBody.disclosureBanner). 배너를 못 쓰면 예전처럼 글자 문구.
  if (affiliate.length > 0) {
    if (disclosureBannerPath && repPath && out.length) {
      out[0] = { ...out[0], html: BLANK_LINE_HTML + out[0].html };
      out.unshift({ html: "", after: [{ type: "image", filePath: disclosureBannerPath, role: "disclosure" }] });
    } else {
      const disclosure = `${DISCLOSURE_P}${escapeHtml(AFFILIATE_DISCLOSURE)}</p>${BLANK_LINE_HTML}${BLANK_LINE_HTML}`;
      if (out.length) out[0] = { ...out[0], html: disclosure + out[0].html };
      else out.push({ html: disclosure });
    }
  }
  return out;
}

// 상품 링크를 소제목 블록 뒤에 배치한다. 저장 뒤 본문이 바뀌어 소제목이 없으면 본문 1/3·2/3 지점으로,
// 본문 소제목이 아예 없으면 도입부 뒤(-1)로.
function placeAffiliateLinks(picks: readonly AffiliatePick[], bodyIdx: readonly number[]): Map<number, AffiliatePick[]> {
  const out = new Map<number, AffiliatePick[]>();
  picks.forEach((pick, i) => {
    const target = bodyIdx.includes(pick.sectionIndex)
      ? pick.sectionIndex
      : bodyIdx.length ? bodyIdx[Math.min(bodyIdx.length - 1, Math.floor(((i % 2) + 1) * bodyIdx.length / 3))] : -1;
    out.set(target, [...(out.get(target) ?? []), pick]);
  });
  return out;
}

// 상품 링크 HTML — 소제목 본문과 한 번에 붙여 넣는다. card 방식은 소개 문장만(카드는 발행기가 본문을 다 넣은 뒤
// 그 문장 아래에 만든다), text 방식은 소개 문장 + '상품명 보러가기' 글자 링크.
// 본문 중간에서 주소를 쳐 카드를 만든 뒤 이어서 붙여 넣던 예전 방식은 서버 실행에서 카드 변환이 늦을 때
// 뒤이은 소제목까지 지웠다(2026-10-23, ai_daily·차곡이 공개 글 16건 — 글마다 소제목 2개 누락).
// 문단 모양은 mdToHtml 본문 문단과 같게(가운데 정렬) — 소개 문장만 왼쪽으로 붙어 보이지 않게.
const AFFILIATE_P = '<p style="margin:0 0 16px;line-height:1.9;color:#1f2937;text-align:center;">';
// 글 맨 위 대가성 문구 — 본문과 구분되게 회색, 가운데.
const DISCLOSURE_P = '<p style="margin:0 0 16px;line-height:1.7;color:#6b7280;text-align:center;">';

function affiliateHtml(picks: readonly AffiliatePick[], modeOf: AffiliateMode | ((pick: AffiliatePick) => AffiliateMode)): string {
  return picks.map((pick) => {
    if ((typeof modeOf === "function" ? modeOf(pick) : modeOf) === "card") return `${AFFILIATE_P}${escapeHtml(pick.lead)}</p>`;
    const name = pick.productName.length > 32 ? `${pick.productName.slice(0, 32).trim()}…` : pick.productName;
    return `${AFFILIATE_P}${escapeHtml(pick.lead)}</p>${AFFILIATE_P}<a href="${escapeHtml(pick.url)}">👉 ${escapeHtml(name)} 보러가기</a></p>`;
  }).join("");
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 배너 이미지 올리기(첫 블록), 표지 대표 지정, 본문 검사의 배너 항목에서 난 실패. */
export function isDisclosureBannerFailure(result: { lastStep?: string; error?: string }): boolean {
  return Boolean(
    result.lastStep?.startsWith("fill-body:image:1/") ||
    result.lastStep === "set-representative" ||
    /대가성 배너|대표 이미지/.test(result.error ?? "")
  );
}

// 관련글 카드 위 안내 한 줄 — 모든 글이 같은 문구로 끝나지 않게 글마다 돌려 쓴다.
const RELATED_INTROS = ["함께 보면 좋은 글", "이어서 읽기 좋은 글", "같이 읽어 보세요"];

export function relatedIntroFor(draftId: number): string {
  return RELATED_INTROS[Math.abs(draftId) % RELATED_INTROS.length];
}

/** 진료·상담·주의를 권하는 문장 — 장난스러운 스티커와 붙이지 않는다. */
export function isCautionLine(line: string): boolean {
  return /진료|병원|의사|전문의|약사|상담|응급|119|주의하세요|조심하세요/.test(line);
}

function splitBeforeLastNonEmptyLine(md: string): { before: string; after: string } {
  const lines = md.split("\n");
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim()) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return { before: md, after: "" };
  return {
    before: lines.slice(0, idx).join("\n").trim(),
    after: lines.slice(idx).join("\n").trim(),
  };
}

// 인사말 첫 줄 앞의 후킹 문장과 인사말을 나눈다. 인사말이 맨 앞이면 hook은 "".
function splitHookBeforeGreeting(md: string): { hook: string; greeting: string } {
  const lines = md.split("\n");
  const idx = lines.findIndex((line) => line.trim() === "안녕하세요.");
  if (idx <= 0) return { hook: "", greeting: md };
  const hook = lines.slice(0, idx).join("\n").trim();
  return hook ? { hook, greeting: lines.slice(idx).join("\n").trim() } : { hook: "", greeting: md };
}

const SOLEMN_TOPIC = /(요양원|요양병원|장기요양|욕창|치매|임종|장례|호스피스|말기|투병|항암|뇌졸중|중환자|응급실|사망|유족|간병)/;

/** 후킹 문장과 소제목으로 무거운 주제인지 본다(본문 전체를 보면 지나가는 언급에도 걸린다). */
export function isSolemnTopic(bodyMd: string): boolean {
  const firstLine = bodyMd.split("\n").find((line) => line.trim())?.trim() ?? "";
  const headings = extractBodyHeadings(bodyMd).map((heading) => heading.heading).join(" ");
  return SOLEMN_TOPIC.test(`${firstLine} ${headings}`);
}

function splitIntroAfterGreeting(md: string): { before: string; after: string } {
  const lines = md.split("\n");
  const idx = lines.findIndex((line) => line.trim() === "안녕하세요.");
  if (idx < 0) return { before: md, after: "" };

  let end = idx;
  for (let i = idx; i < lines.length; i++) {
    end = i;
    if (lines[i].trim() === blogSignature()) break;
  }
  return {
    before: lines.slice(0, end + 1).join("\n").trim(),
    after: lines.slice(end + 1).join("\n").trim(),
  };
}

// draft_body_images에서 대표 이미지(sectionIndex=-1)의 로컬 파일 경로를 얻는다.
export function resolveRepresentativePath(bodyImagesPayload: string | null): string | undefined {
  if (!bodyImagesPayload) return undefined;
  try {
    const images = (JSON.parse(bodyImagesPayload) as BodyImagesPayload).images ?? [];
    const rep = images.find((i) => i.sectionIndex === -1 && i.status === "done");
    return imageUrlToLocalPath(rep?.imageUrl ?? null) ?? undefined;
  } catch {
    return undefined;
  }
}
