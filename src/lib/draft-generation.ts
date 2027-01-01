import fs from "node:fs/promises";
import { anthropic, DRAFT_MODEL_ID, OPTIONAL_CATEGORIES, REFERENCE_CATEGORIES, draftSystemPrompt, categoryGuide } from "./anthropic";
import { blogName, ourBlogIds } from "./blog-identity";
import { EDITORIAL_DESK, draftProblems, readerWording, rejectTopic } from "./reader-strategy";
import { formatOf, formatSystemPrompt, overhaulCategory, type ContentFormat } from "./content-formats";
import { formatVariation, stripSourceLines, variationPromptLines } from "./format-variation";
import { gatherNewsEvidence, newsEvidenceLines } from "./news-sources";
import { expectedPublishDate, publishDayLines } from "./publish-day";
import { analyzeDraftQuality } from "./content-quality";
import { generateContentStudioSelection, readThinkingTokens, type ContentStudioGenerationMetrics } from "./content-studio-generation";
import {
  replaceBodyIntro,
  scoreTitleCandidates,
  topicAngleStems,
  type ContentStudioContext,
  type ContentStudioSelection,
} from "./content-studio";
import { categoryAllowsAffiliate, homefeedCategoryAngle, trackOfSource, type ContentTrack } from "./content-track";
import { dataPath } from "./data-path";
import { db } from "./db";
import { editorialDraftBrief } from "./editorial-focus";
import { imageGenerationEnabled } from "./image-mode";
import { EDITORIAL_TRUTH_POLICY } from "./editorial-policy";
import { activeTopicFocus, focusDraftLines, isAiAgentTopic } from "./topic-focus";
import { affiliateEnabled } from "./affiliate-setting";
import { fetchReferencePosts, referencePromptLines } from "./reference-posts";
import { fetchRelatedQueries } from "./related-queries";
import {
  emitFinal,
  emitProgress,
  getJob,
  getOrCreateJob,
  jobKey,
  removeJob,
  type Job,
} from "./job-registry";
import { normalizeGeneratedMarkdown } from "./markdown";
import { logOperation } from "./operation-log";
import { normalizeNaverTags } from "./tags";
import { buildExperiencePrompt, getExperienceProfile, resolveExperiencePlan } from "./experience-archetypes";
import { assembleSectionStructure, buildSectionStructurePrompt, repairSectionHeadings } from "./section-structure";
import { inferTopicIntent, isInformationalIntent } from "./topic-strategy";
import { buildTopicBlueprint, type TopicBlueprintShadow } from "./topic-universe";
import {
  insertTopicBlueprint,
  loadRecentDraftExperienceArchetypes,
  loadRecentDraftTitleIntroSnapshots,
  loadTopicBlueprint,
} from "./topic-universe-store";

interface TopicRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: string;
  topic_intent: string | null;
  topic_cluster: string | null;
  suggestion_reason: string | null;
  // 글 갈래 표지(content-track.ts) — 'homefeed'가 들어 있으면 홈판 갈래.
  topic_source?: string | null;
}

interface DraftJSON {
  title: string;
  meta_description: string;
  tags: string[];
  body_md: string;
}

const WRITER_IDLE_MS = 5 * 60_000;

class DraftResponseError extends Error {
  constructor(readonly code: "MISSING_XML_TAGS" | "NO_TEXT_BLOCK" | "MAX_TOKENS" | "STREAM_IDLE" | "NO_EVIDENCE" | "EDITORIAL_CHECK", message: string) {
    super(message);
  }
}

function safeDraftFailure(error: unknown, failedStage: "prep" | "studio" | "writer" | "postprocess", cancelled: boolean) {
  // Only private, controlled errors may supply text. SDK/system messages can
  // contain credentials, paths, prompts, or response bodies, including in names.
  const source = error && typeof error === "object" ? error : {};
  const status = "status" in source ? source.status : null;
  const httpStatus = typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599 ? status : null;
  const name = "name" in source ? source.name : null;
  const errorName = error instanceof DraftResponseError ? "DraftResponseError"
    : typeof name === "string" && [
      "Error", "APIError", "APIConnectionError", "APIConnectionTimeoutError", "TimeoutError",
      "AbortError", "APIUserAbortError", "BadRequestError", "AuthenticationError", "PermissionDeniedError",
      "NotFoundError", "UnprocessableEntityError", "RateLimitError", "InternalServerError", "SqliteError",
    ].includes(name) ? name : "UnknownError";
  const code = "code" in source ? source.code : null;
  const systemCode = typeof code === "string" && [
    "EACCES", "EPERM", "ENOENT", "ENOSPC", "EIO", "EROFS", "EMFILE", "ENFILE", "ETIMEDOUT",
    "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY", "SQLITE_FULL", "SQLITE_IOERR", "SQLITE_CANTOPEN",
    "SQLITE_CORRUPT", "SQLITE_NOTADB", "SQLITE_ERROR", "SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_UNIQUE",
    "SQLITE_CONSTRAINT_NOTNULL", "SQLITE_CONSTRAINT_FOREIGNKEY", "SQLITE_CONSTRAINT_CHECK",
  ].includes(code) ? code : null;
  const errorCode = cancelled ? "CANCELLED"
    : error instanceof DraftResponseError ? error.code
    : errorName === "TimeoutError" || errorName === "APIConnectionTimeoutError" || systemCode === "ETIMEDOUT" ? "TIMEOUT"
    : errorName === "AbortError" || errorName === "APIUserAbortError" ? "ABORTED"
    : httpStatus !== null ? "HTTP_ERROR"
    : systemCode ?? (errorName === "APIConnectionError" ? "CONNECTION_ERROR" : "DRAFT_GENERATION_FAILED");
  const message = cancelled ? "초안 생성이 취소되었습니다."
    : error instanceof DraftResponseError ? error.message
    : `초안 생성 실패 (${failedStage}: ${errorCode}${httpStatus !== null ? `, HTTP ${httpStatus}` : ""}).`;
  return { error: message, errorCode, errorName, httpStatus, failedStage };
}

export type StartDraftGenerationResult =
  | { ok: true; job: Job; created: boolean }
  | { ok: false; status: 404 | 409; error: string };

export function startDraftGeneration(topicId: number): StartDraftGenerationResult {
  const existing = getDraftGenerationJob(topicId);
  if (existing?.status === "running") return { ok: true, job: existing, created: false };

  const conn = db();
  const topic = conn.prepare("SELECT * FROM topics WHERE id = ?").get(topicId) as TopicRow | undefined;
  if (!topic) return { ok: false, status: 404, error: "topic not found" };
  if (topic.status !== "queued" && topic.status !== "drafting") {
    return {
      ok: false,
      status: 409,
      error: `초안을 새로 만들 수 없는 상태입니다 (현재: ${topic.status}). 카드 삭제 후 다시 시도해주세요.`,
    };
  }
  const failureStatus = topic.status === "drafting" ? "queued" : topic.status;

  const key = jobKey("draft", topic.id);
  removeJob(key);
  const { job } = getOrCreateJob(key, "draft");
  conn.prepare("UPDATE topics SET status = 'drafting' WHERE id = ?").run(topic.id);
  logOperation({
    kind: "draft",
    status: "started",
    message: `초안 생성 시작: ${topic.title}`,
    topicId: topic.id,
    detail: { category: topic.category, keyword: topic.keyword },
  });

  void runDraftJob(job, topic, failureStatus).catch((error) => {
    if (job.status === "running") {
      const cancelled = (job.meta.abort as AbortController | undefined)?.signal.aborted === true;
      const failure = safeDraftFailure(error, "prep", cancelled);
      try {
        conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
        logOperation({
          kind: "draft",
          status: cancelled ? "cancelled" : "failed",
          message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
          topicId: topic.id,
          detail: {
            ...job.meta.generationMetrics as object,
            elapsedMs: Date.now() - job.startedAt,
            ...failure,
          },
        });
      } catch {
        // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
      }
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: failure.error });
      else emitFinal(job, "error", "error", { message: failure.error });
    }
  });
  return { ok: true, job, created: true };
}

export function getDraftGenerationJob(topicId: number): Job | undefined {
  return getJob(jobKey("draft", topicId));
}

export function cancelDraftGeneration(topicId: number): boolean {
  const job = getDraftGenerationJob(topicId);
  if (!job || job.status !== "running") return false;
  const abort = job.meta.abort as AbortController | undefined;
  abort?.abort();
  emitProgress(job, "notice", { message: "초안 생성 취소 요청을 받았습니다." });
  return true;
}

export function resolveDraftBlueprint(
  topic: TopicRow,
  blueprint: TopicBlueprintShadow | null,
  recentArchetypes: readonly string[],
): TopicBlueprintShadow {
  const currentPrimaryQuery = topic.keyword?.trim() || topic.title.trim();
  const sectionSourceKey = JSON.stringify([
    topic.title.trim(), topic.keyword?.trim() ?? "", topic.category, topic.topic_intent ?? "",
  ]);
  const previousSeason = blueprint?.seasonalContext;
  if (
    blueprint &&
    (blueprint.primaryQuery !== currentPrimaryQuery ||
      (blueprint.structureArchetype.sectionPlan && blueprint.structureArchetype.sectionPlan.sourceKey !== sectionSourceKey))
  ) {
    blueprint = null;
  }
  if (!blueprint) {
    blueprint = buildTopicBlueprint({
      title: topic.title,
      keyword: topic.keyword,
      category: topic.category,
      intent: topic.topic_intent || inferTopicIntent(topic.title, topic.keyword),
      cluster: topic.topic_cluster,
      rationale: topic.suggestion_reason,
      recentArchetypes,
      track: trackOfSource(topic.topic_source),
    });
    if (previousSeason?.editorialFocus) {
      blueprint.seasonalContext.editorialFocus = previousSeason.editorialFocus;
      blueprint.seasonalContext.occasion = previousSeason.occasion ?? blueprint.seasonalContext.occasion;
    }
  }
  return blueprint;
}

async function runDraftJob(job: Job, topic: TopicRow, failureStatus: TopicRow["status"]): Promise<void> {
  // 2026-12 개편 카테고리는 형식별 경로(content-formats.ts) — 생활건강용 경험 설계·제목 작업실·소제목 보정을 거치지 않는다.
  const format = formatOf(topic.category, topic.topic_source);
  if (format) return runFormatDraftJob(job, topic, failureStatus, format);
  const timings = {
    studioMs: null as number | null,
    writerMs: null as number | null,
    connectMs: null as number | null,
    firstTextMs: null as number | null,
    postprocessMs: null as number | null,
    studio: null as ContentStudioGenerationMetrics | null,
    writerModel: null as string | null,
    thinkingTokens: null as number | null,
    thinkingBlocks: null as number | null,
    stopReason: null as string | null,
  };
  job.meta.generationMetrics = timings;
  let stage: "studioMs" | "writerMs" | "postprocessMs" | null = null;
  let stageStartedAt = 0;
  const conn = db();
  const recentArchetypes = loadRecentDraftExperienceArchetypes(conn, 30, topic.id);
  const currentPrimaryQuery = topic.keyword?.trim() || topic.title.trim();
  const sectionSourceKey = JSON.stringify([
    topic.title.trim(), topic.keyword?.trim() ?? "", topic.category, topic.topic_intent ?? "",
  ]);
  let blueprint = resolveDraftBlueprint(topic, loadTopicBlueprint(conn, topic.id), recentArchetypes);
  const experiencePlan = resolveExperiencePlan({
    requestedArchetype: blueprint.experienceArchetype,
    title: topic.title,
    keyword: topic.keyword,
    recentArchetypes,
    intent: blueprint.intent,
  });
  if (experiencePlan.archetype !== blueprint.experienceArchetype) {
    blueprint = { ...blueprint, experienceArchetype: experiencePlan.archetype };
  }
  const track = trackOfSource(topic.topic_source);
  if (
    blueprint.structureArchetype.sectionPlan?.experienceArchetype !== experiencePlan.archetype ||
    blueprint.structureArchetype.sectionPlan.sourceKey !== sectionSourceKey
  ) {
    const sectionPlan = assembleSectionStructure({
      structure: blueprint.structureArchetype,
      subject: currentPrimaryQuery || blueprint.entity.canonicalName,
      sourceKey: sectionSourceKey,
      experienceArchetype: experiencePlan.archetype,
      experienceMoments: experiencePlan.profile.bodyMoments,
      closingDirection: experiencePlan.profile.closingDirection,
      imageRoles: blueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
    });
    blueprint = {
      ...blueprint,
      structureArchetype: { ...blueprint.structureArchetype, sectionPlan },
    };
  }
  insertTopicBlueprint(conn, topic.id, blueprint);
  const experiencePrompt = buildExperiencePrompt(experiencePlan, {
    h2Count: blueprint.structureArchetype.h2Count,
    quoteCount: blueprint.structureArchetype.quoteCount,
  });
  const experienceProfile = getExperienceProfile(experiencePlan.archetype);
  // Resolve once so an async title selection cannot cross into a different editorial phase.
  const editorialBrief = editorialDraftBrief(blueprint.seasonalContext);
  const abortController = new AbortController();
  job.meta.abort = abortController;

  try {
    // 공개 자동완성 주소(로그인 없음). 실패해도 빈 목록이라 글 생성은 그대로 간다.
    const relatedQueries = await fetchRelatedQueries(topic.keyword ?? blueprint.primaryQuery,
      typeof blueprint.entity === "string" ? blueprint.entity : blueprint.entity.canonicalName);
    const studioContext: ContentStudioContext = {
      primaryQuery: blueprint.primaryQuery,
      topicTitle: topic.title,
      topicTitleReady: Boolean(topic.topic_source?.startsWith("overhaul")),
      entity: blueprint.entity,
      intent: blueprint.intent,
      angle: blueprint.angle,
      editorialBrief,
      assignedTitleArchetype: blueprint.titleArchetype,
      assignedIntroArchetype: blueprint.introArchetype,
      experienceProfile: experienceProfile ? {
        id: experienceProfile.id,
        outcomeTone: experienceProfile.outcomeTone,
        signals: experienceProfile.signals,
        detailAxes: experienceProfile.detailAxes,
        introDirection: experienceProfile.introDirection,
        avoidPhrases: experienceProfile.avoidPhrases,
      } : undefined,
      experienceArchetype: experiencePlan.archetype,
      experienceId: experienceProfile?.id,
      experienceOutcome: experiencePlan.outcomeTone,
      experienceOutcomeTone: experienceProfile?.outcomeTone,
      experienceDetailAxes: experienceProfile?.detailAxes,
      // 연관 검색어는 검색 갈래의 재료다 — 홈판 갈래 제목·소제목에는 끼워 넣지 않는다.
      relatedQueries: track === "homefeed" ? [] : relatedQueries,
      track,
      recentSnapshots: loadRecentDraftTitleIntroSnapshots(conn, 30, topic.id),
    };
    let studioSelection: ContentStudioSelection | null = null;
    stage = "studioMs";
    stageStartedAt = performance.now();
    try {
      studioSelection = await generateContentStudioSelection({
        context: studioContext,
        signal: abortController.signal,
        onMetrics: (metrics) => { timings.studio = metrics; },
      });
    } catch (error) {
      if (abortController.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      // 제목·인트로 후보 없이 본문만 쓴다 — 조용히 넘기면 fallback 비율이 왜 올랐는지 알 수 없다.
      console.warn(`[draft] topic ${topic.id} 제목·인트로 후보 생성 실패, 본문 단독 생성으로 진행: ${error instanceof Error ? error.message : String(error)}`);
      studioSelection = null;
    }
    timings.studioMs = performance.now() - stageStartedAt;
    stage = null;

    // 금액·기준이 자주 바뀌는 카테고리(노후 준비)는 같은 주제의 최근 블로그 글을 참고 자료로 붙인다(reference-posts.ts).
    // 못 가져오면 '숫자를 쓰지 말라'는 지시만 붙는다 — 글 생성은 막지 않는다.
    // AI 에이전트 집중 주제(topic-focus.ts)도 최신 블로그 글을 참고 자료로 붙이고, 공식 도움말 사실·작성 계약을 앞에 둔다.
    const agentFocus = Boolean(activeTopicFocus()) && isAiAgentTopic(topic);
    const dayLines = ["", ...publishDayLines(expectedPublishDate("evergreen"))];
    const referenceLines = REFERENCE_CATEGORIES.includes(topic.category) || agentFocus
      ? [
          ...focusDraftLines(topic),
          ...referencePromptLines(await fetchReferencePosts(topic.keyword?.trim() || topic.title, [...ourBlogIds()]).catch(() => [])),
        ]
      : [];
    const userPrompt = buildDraftUserPrompt(topic, blueprint, experiencePrompt, recentArchetypes, studioSelection, editorialBrief, relatedQueries, track, [...dayLines, ...referenceLines]);
    // Opus 5는 thinking이 기본 on이고 max_tokens는 thinking+본문 합계 상한이다.
    // XML 본문은 이보다 짧다. 잘림 방지용 여유 상한이지 예상 사용량이 아니다.
    const maxTokens = 40000;
    stage = "writerMs";
    stageStartedAt = performance.now();
    const writerStartedAt = stageStartedAt;
    const llmStream = anthropic().messages.stream(
      {
        model: DRAFT_MODEL_ID,
        max_tokens: maxTokens,
        system: [{ type: "text", text: draftSystemPrompt({ shopping: affiliateEnabled() && categoryAllowsAffiliate(topic.category) }), cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userPrompt }],
      },
      { signal: abortController.signal }
    );

    let outputChars = 0;
    let lastEmit = 0;
    // Both milestones are measured from writer request start, not job start.
    llmStream.on("connect", () => {
      timings.connectMs ??= performance.now() - writerStartedAt;
    });
    llmStream.on("text", (delta: string) => {
      if (delta.length) timings.firstTextMs ??= performance.now() - writerStartedAt;
      outputChars += delta.length;
      const now = Date.now();
      if (now - lastEmit > 200) {
        lastEmit = now;
        emitProgress(job, "progress", {
          outputTokens: Math.round(outputChars * 1.2),
          outputChars,
          elapsed: now - job.startedAt,
          estimatedTotal: 5000,
        });
      }
    });

    // SDK 타임아웃은 응답 헤더를 받으면 풀린다 — 스트림이 도중에 멈추면 job이 끝없이 'drafting'에 머문다.
    // 어떤 스트림 이벤트도 없이 WRITER_IDLE_MS가 지나면 끊는다(생각 단계도 이벤트가 오므로 넉넉히 잡는다).
    let lastEventAt = Date.now();
    let idleTimedOut = false;
    llmStream.on("streamEvent", () => { lastEventAt = Date.now(); });
    const idleWatch = setInterval(() => {
      if (Date.now() - lastEventAt < WRITER_IDLE_MS) return;
      idleTimedOut = true;
      clearInterval(idleWatch);
      llmStream.abort();
    }, 15_000);
    idleWatch.unref?.();
    let message;
    try {
      message = await llmStream.finalMessage();
    } catch (error) {
      if (idleTimedOut && !abortController.signal.aborted) {
        throw new DraftResponseError("STREAM_IDLE", `작성 모델 응답이 ${WRITER_IDLE_MS / 60_000}분간 멈춰 중단했습니다. 잠시 뒤 다시 생성해주세요.`);
      }
      throw error;
    } finally {
      clearInterval(idleWatch);
    }
    timings.writerMs = performance.now() - writerStartedAt;
    Object.assign(timings, {
      writerModel: message.model,
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens,
      cacheCreateTokens: message.usage.cache_creation_input_tokens,
      thinkingTokens: readThinkingTokens(message.usage),
      thinkingBlocks: message.content.filter((block) => block.type === "thinking" || block.type === "redacted_thinking").length,
      stopReason: message.stop_reason,
    });
    stage = "postprocessMs";
    stageStartedAt = performance.now();
    if (message.stop_reason === "max_tokens") {
      throw new DraftResponseError("MAX_TOKENS", `응답이 max_tokens 한도(${maxTokens})에 걸려 잘렸습니다.`);
    }
    const textBlock = message.content.find((block) => block.type === "text");
    if (!textBlock || textBlock.type !== "text") throw new DraftResponseError("NO_TEXT_BLOCK", "Claude 응답에 텍스트 블록이 없음");

    const parsed = extractDraftJSON(textBlock.text);
    const normalizedBodyMd = normalizeGeneratedMarkdown(parsed.body_md);
    const finalTitle = studioSelection?.selectedTitle ?? onTopicWriterTitle(parsed.title, studioContext);
    const introBodyMd = studioSelection
      ? replaceBodyIntro(normalizedBodyMd, studioSelection.selectedIntro)
      : normalizedBodyMd;
    const sectionPlan = blueprint.structureArchetype.sectionPlan;
    const headingRepair = sectionPlan
      ? repairSectionHeadings(introBodyMd, sectionPlan, sectionTopicWords(topic), { requireTopical: track !== "homefeed" })
      : { bodyMd: introBodyMd, repaired: [] };
    // 피클 초대 링크는 12-13 사용자 지시로 붙이지 않는다.
    const bodyMd = headingRepair.bodyMd;
    const quality = analyzeDraftQuality({
      title: finalTitle,
      keyword: topic.keyword,
      topicTitle: topic.title,
      bodyMd,
      metaDescription: parsed.meta_description,
      blueprint,
    });
    const replaceDrafts = conn.transaction(() => {
      const oldDrafts = conn
        .prepare("SELECT id FROM drafts WHERE topic_id = ?")
        .all(topic.id) as { id: number }[];
      conn.prepare("DELETE FROM drafts WHERE topic_id = ?").run(topic.id);
      const result = conn
        .prepare(
           `INSERT INTO drafts (
             topic_id, title, body_md, tags, meta_description, tistory_category,
             quality_report, title_candidates, generation_choices, generated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
        )
        .run(
          topic.id,
          finalTitle,
          bodyMd,
          normalizeNaverTags(parsed.tags).join(","),
          parsed.meta_description,
          topic.category,
          JSON.stringify(quality),
          JSON.stringify(quality.titleCandidates),
          studioSelection ? JSON.stringify(studioSelection) : null
        );
      // 이미지 생성 미포함 모드면 이미지 단계를 건너뛰고 바로 검토로 넘긴다(image-mode.ts).
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(imageGenerationEnabled() ? "thumbnailing" : "review", topic.id);
      return { draftId: Number(result.lastInsertRowid), oldDraftIds: oldDrafts.map((draft) => draft.id) };
    });
    const { draftId, oldDraftIds } = replaceDrafts.immediate();
    for (const oldDraftId of oldDraftIds) {
      void fs.rm(dataPath("thumbnails", String(oldDraftId)), { recursive: true, force: true }).catch(() => {});
    }
    timings.postprocessMs = performance.now() - stageStartedAt;
    stage = null;
    logOperation({
      kind: "draft",
      status: "success",
      message: `초안 생성 완료: ${finalTitle}`,
      topicId: topic.id,
      draftId,
      detail: {
        ...timings,
        elapsedMs: Date.now() - job.startedAt,
        experienceArchetype: experiencePlan.archetype,
        structureId: blueprint.structureArchetype.id,
        studioModel: studioSelection?.model ?? null,
        studioFallback: studioSelection?.fallback ?? null,
        studioTitleArchetype: studioSelection?.selectedTitleArchetype ?? null,
        studioIntroArchetype: studioSelection?.selectedIntroArchetype ?? null,
        writerTitleOverridden: studioSelection != null && parsed.title !== finalTitle,
        sectionHeadingsRepaired: headingRepair.repaired.length,
      },
    });
    emitFinal(job, "done", "done", {
      draft_id: draftId,
      elapsed: Date.now() - job.startedAt,
      usage: {
        input: message.usage.input_tokens,
        cache_read: message.usage.cache_read_input_tokens,
        cache_create: message.usage.cache_creation_input_tokens,
        output: message.usage.output_tokens,
      },
    });
  } catch (error) {
    if (stage) timings[stage] = performance.now() - stageStartedAt;
    if (job.status !== "running") return;
    const cancelled = abortController.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const failure = safeDraftFailure(error,
      stage === "studioMs" ? "studio" : stage === "writerMs" ? "writer" : stage === "postprocessMs" ? "postprocess" : "prep",
      cancelled);
    try {
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
      logOperation({
        kind: "draft",
        status: cancelled ? "cancelled" : "failed",
        message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
        topicId: topic.id,
        detail: {
          ...timings,
          elapsedMs: Date.now() - job.startedAt,
          ...failure,
        },
      });
    } catch {
      // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
    }
    if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: failure.error });
    else emitFinal(job, "error", "error", { message: failure.error });
  }
}

// 제목·인트로 후보 생성이 실패해 본문 작성 모델의 제목을 그대로 쓸 때도 주제를 벗어난 제목은 내보내지 않는다.
// ── 개편 형식 초안(2026-12) ─────────────────────────────────────────────────────────────
// 근거: 이슈·연예·스포츠·앱테크는 최신 기사(news-sources.ts), 돈·제도·사용법은 기사 + 최근 블로그 참고 글.
// 이슈형·정보형은 근거 기사가 2건 미만이면 쓰지 않는다(지어낸 이슈 글 방지) — 자동 운전이 다른 주제로 바꾼다.
const FORMAT_EVIDENCE: Record<ContentFormat, { max: number; days: number; minRequired: number; references: boolean }> = {
  issue: { max: 4, days: 3, minRequired: 2, references: false },
  info: { max: 4, days: 21, minRequired: 2, references: false },
  money: { max: 3, days: 30, minRequired: 0, references: true },
  apptech: { max: 3, days: 3, minRequired: 0, references: true },
  guide: { max: 2, days: 30, minRequired: 0, references: true },
  life: { max: 2, days: 60, minRequired: 0, references: true },
};

async function runFormatDraftJob(job: Job, topic: TopicRow, failureStatus: TopicRow["status"], format: ContentFormat): Promise<void> {
  const timings = {
    studioMs: null as number | null, writerMs: null as number | null, connectMs: null as number | null,
    firstTextMs: null as number | null, postprocessMs: null as number | null, writerModel: null as string | null,
    thinkingTokens: null as number | null, stopReason: null as string | null, evidence: 0, evidenceFull: 0, references: 0,
  };
  job.meta.generationMetrics = timings;
  let stage: "studioMs" | "writerMs" | "postprocessMs" | null = null;
  let stageStartedAt = 0;
  const conn = db();
  const abortController = new AbortController();
  job.meta.abort = abortController;
  const query = topic.keyword?.trim() || topic.title.trim();
  const variation = formatVariation(topic.id);
  try {
    stage = "studioMs";
    stageStartedAt = performance.now();
    const plan = FORMAT_EVIDENCE[format];
    const evidence = await gatherNewsEvidence(query, { max: plan.max, days: plan.days }).catch(() => []);
    timings.evidence = evidence.length;
    timings.evidenceFull = evidence.filter((item) => item.fullText).length;
    if (evidence.length < plan.minRequired) {
      throw new DraftResponseError("NO_EVIDENCE", `근거 기사 부족(${evidence.length}/${plan.minRequired}) — '${query}' 최근 ${plan.days}일 기사가 모자라 쓰지 않습니다.`);
    }
    const references = plan.references
      ? await fetchReferencePosts(query, [...ourBlogIds()]).catch(() => [])
      : [];
    const focus = focusDraftLines(topic);
    if (!evidence.length && !references.length && !focus.length) {
      throw new DraftResponseError("NO_EVIDENCE", "기사와 참고 자료가 없어 작성을 보류합니다.");
    }
    timings.references = references.length;
    timings.studioMs = performance.now() - stageStartedAt;
    const today = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", weekday: "short" }).format(new Date());
    const recentTitles = (conn.prepare(
      "SELECT d.title FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE t.category = ? AND d.topic_id <> ? ORDER BY d.id DESC LIMIT 12"
    ).all(topic.category, topic.id) as { title: string }[]).map((row) => row.title);
    const userPrompt = [
      `오늘: ${today}`,
      ...publishDayLines(expectedPublishDate(topic.topic_source?.includes("issue") ? "issue" : "evergreen")),
      `카테고리: ${overhaulCategory(topic.category)!.key.replace("::", " > ")}`,
      `검색어(키워드): ${query}`,
      `주제(제목 방향): ${topic.title}`,
      topic.suggestion_reason ? `주제를 고른 이유: ${topic.suggestion_reason}` : "",
      "",
      ...newsEvidenceLines(evidence),
      ...(evidence.length === 0 ? ["[근거 기사 없음 — 날짜·숫자·발언은 아래 참고 자료에 있는 것만 쓰고, 없으면 쓰지 않는다]", ""] : []),
      ...(references.length ? referencePromptLines(references) : []),
      ...focus,
      EDITORIAL_DESK.angle,
      "",
      ...variationPromptLines(variation),
      ...(recentTitles.length ? ["", "[이 카테고리 최근 글 제목 — 같은 각도·같은 제목을 피한다]", ...recentTitles.map((title) => `- ${title}`)] : []),
      "",
      "위 형식과 규칙으로 글을 쓰세요. 지정된 XML 태그(<title>/<tags>/<body>)로만 응답하세요.",
    ].filter((line) => line !== undefined).join("\n");
    stage = "writerMs";
    stageStartedAt = performance.now();
    const writerStartedAt = stageStartedAt;
    const maxTokens = 40000;
    const llmStream = anthropic().messages.stream(
      {
        model: DRAFT_MODEL_ID,
        max_tokens: maxTokens,
        system: [{ type: "text", text: formatSystemPrompt(topic.category, blogName())!, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userPrompt }],
      },
      { signal: abortController.signal }
    );
    let outputChars = 0;
    let lastEmit = 0;
    llmStream.on("connect", () => { timings.connectMs ??= performance.now() - writerStartedAt; });
    llmStream.on("text", (delta: string) => {
      if (delta.length) timings.firstTextMs ??= performance.now() - writerStartedAt;
      outputChars += delta.length;
      const now = Date.now();
      if (now - lastEmit > 200) {
        lastEmit = now;
        emitProgress(job, "progress", { outputTokens: Math.round(outputChars * 1.2), outputChars, elapsed: now - job.startedAt, estimatedTotal: 5000 });
      }
    });
    let lastEventAt = Date.now();
    let idleTimedOut = false;
    llmStream.on("streamEvent", () => { lastEventAt = Date.now(); });
    const idleWatch = setInterval(() => {
      if (Date.now() - lastEventAt < WRITER_IDLE_MS) return;
      idleTimedOut = true;
      clearInterval(idleWatch);
      llmStream.abort();
    }, 15_000);
    idleWatch.unref?.();
    let message;
    try {
      message = await llmStream.finalMessage();
    } catch (error) {
      if (idleTimedOut && !abortController.signal.aborted) {
        throw new DraftResponseError("STREAM_IDLE", `작성 모델 응답이 ${WRITER_IDLE_MS / 60_000}분간 멈춰 중단했습니다. 잠시 뒤 다시 생성해주세요.`);
      }
      throw error;
    } finally {
      clearInterval(idleWatch);
    }
    timings.writerMs = performance.now() - writerStartedAt;
    Object.assign(timings, {
      writerModel: message.model,
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      thinkingTokens: readThinkingTokens(message.usage),
      stopReason: message.stop_reason,
    });
    stage = "postprocessMs";
    stageStartedAt = performance.now();
    if (message.stop_reason === "max_tokens") throw new DraftResponseError("MAX_TOKENS", `응답이 max_tokens 한도(${maxTokens})에 걸려 잘렸습니다.`);
    const textBlock = message.content.find((block) => block.type === "text");
    if (!textBlock || textBlock.type !== "text") throw new DraftResponseError("NO_TEXT_BLOCK", "Claude 응답에 텍스트 블록이 없음");
    const parsed = extractDraftJSON(textBlock.text);
    // 예전 정리(normalizeGeneratedMarkdown)는 맨 앞 요약 인용구를 지운다 — 새 형식은 그 인용구가 구성의 일부라 쓰지 않는다.
    const bodyMd = stripSourceLines(readerWording(parsed.body_md.replace(/\n{3,}/g, "\n\n").trim()));
    const issues = draftProblems(parsed.title, bodyMd);
    if (overhaulCategory(topic.category)?.timing === "evergreen" && rejectTopic(parsed.title, "evergreen")) issues.push("예약 시점에 유효하지 않은 제목");
    if (issues.length) throw new DraftResponseError("EDITORIAL_CHECK", issues.join(" · "));
    const quality = { format, titleShape: variation.titleShape.label, sources: evidence.map(e => ({ press: e.press, date: e.publishedAt.toISOString(), url: e.originallink })), evidence: timings.evidence, references: timings.references, chars: bodyMd.replace(/\s/g, "").length };
    const replaceDrafts = conn.transaction(() => {
      const oldDrafts = conn.prepare("SELECT id FROM drafts WHERE topic_id = ?").all(topic.id) as { id: number }[];
      conn.prepare("DELETE FROM drafts WHERE topic_id = ?").run(topic.id);
      const result = conn.prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, quality_report, title_candidates, generation_choices, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, datetime('now'))`
      ).run(topic.id, parsed.title, bodyMd, normalizeNaverTags(parsed.tags).join(","), parsed.meta_description, topic.category, JSON.stringify(quality));
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(imageGenerationEnabled() ? "thumbnailing" : "review", topic.id);
      return { draftId: Number(result.lastInsertRowid), oldDraftIds: oldDrafts.map((draft) => draft.id) };
    });
    const { draftId, oldDraftIds } = replaceDrafts.immediate();
    for (const oldDraftId of oldDraftIds) void fs.rm(dataPath("thumbnails", String(oldDraftId)), { recursive: true, force: true }).catch(() => {});
    timings.postprocessMs = performance.now() - stageStartedAt;
    stage = null;
    logOperation({
      kind: "draft",
      status: "success",
      message: `초안 생성 완료: ${parsed.title}`,
      topicId: topic.id,
      draftId,
      detail: { ...timings, format, elapsedMs: Date.now() - job.startedAt },
    });
    emitFinal(job, "done", "done", {
      draft_id: draftId,
      elapsed: Date.now() - job.startedAt,
      usage: { input: message.usage.input_tokens, cache_read: message.usage.cache_read_input_tokens, cache_create: message.usage.cache_creation_input_tokens, output: message.usage.output_tokens },
    });
  } catch (error) {
    if (stage) timings[stage] = performance.now() - stageStartedAt;
    if (job.status !== "running") return;
    const cancelled = abortController.signal.aborted || (error instanceof Error && error.name === "AbortError");
    const failure = safeDraftFailure(error,
      stage === "studioMs" ? "prep" : stage === "writerMs" ? "writer" : stage === "postprocessMs" ? "postprocess" : "prep",
      cancelled);
    try {
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
      logOperation({
        kind: "draft",
        status: cancelled ? "cancelled" : "failed",
        message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
        topicId: topic.id,
        detail: { ...timings, format, elapsedMs: Date.now() - job.startedAt, ...failure },
      });
    } catch {
      // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
    }
    if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: failure.error });
    else emitFinal(job, "error", "error", { message: failure.error });
  }
}

export function onTopicWriterTitle(writerTitle: string, context: ContentStudioContext): string {
  const [scored] = scoreTitleCandidates([{ id: "writer", text: writerTitle, archetype: context.assignedTitleArchetype }], context);
  return scored.offTopic && context.topicTitle?.trim() ? context.topicTitle.replace(/\s+/g, " ").trim() : writerTitle;
}

// 소제목에 넣을 주제 핵심어: 핵심 키워드 낱말 + 추천 주제 제목의 각도 어간.
export function sectionTopicWords(topic: Pick<TopicRow, "title" | "keyword">): string[] {
  const query = topic.keyword?.trim() || topic.title.trim();
  return [...new Set([...query.split(/\s+/), ...topicAngleStems(topic.title, query)])]
    .filter((word) => [...word].length >= 2);
}

export function buildDraftUserPrompt(
  topic: TopicRow,
  blueprint: TopicBlueprintShadow,
  experiencePrompt: string,
  recentArchetypes: readonly string[],
  studioSelection?: ContentStudioSelection | null,
  editorialBrief = editorialDraftBrief(blueprint.seasonalContext),
  relatedQueries: readonly string[] = [],
  track: ContentTrack = trackOfSource(topic.topic_source),
  referenceLines: readonly string[] = [],
): string {
  const homefeed = track === "homefeed";
  const guide = categoryGuide(topic.category);
  const situation = Object.entries(blueprint.situation)
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ") || "지정 없음";
  const season = Object.entries(blueprint.seasonalContext)
    .filter((entry): entry is [string, string] => entry[0] !== "editorialFocus" && Boolean(entry[1]))
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ") || "지정 없음";
  const structure = blueprint.structureArchetype;
  const lines = [
    "다음 주제로 블로그 글 초안을 작성해주세요.",
    "",
    `**제목 후보**: ${topic.title}`,
    `**핵심 키워드**: ${topic.keyword ?? "(없음 — 제목에서 추출)"}`,
    `**카테고리**: ${topic.category}`,
    `**난이도**: ${topic.difficulty === 1 ? "입문" : topic.difficulty === 2 ? "중급" : "심화"}`,
    "",
    "[Blueprint 현재 글 계약]",
    `검색 의도/각도: ${blueprint.intent} / ${blueprint.angle}`,
    `상황: ${situation}`,
    `계절·시기: ${season}`,
    `구조 유형: ${structure.label} (${structure.id})`,
    `구조 계획: H2 ${structure.h2Count}개, :::quote ${structure.quoteCount}개는 참고 수량(내용에 따라 생략 가능), 마지막 H2 직전 체크리스트, 마지막 H2 마무리. 발행 단계에서 소제목 뒤에 사진 2~3장과 체크리스트 카드가 자동 배치되므로 본문에는 이미지 문법이나 설명을 쓰지 않는다.`,
    "Blueprint 구조 계약은 아래 일반 카테고리 가이드보다 우선합니다.",
    // 정보성 검색 의도는 두괄식이 검색 노출·체류의 전제다 — 답을 뒤로 미루는 체험 서사 구조를 막는다.
    ...(!homefeed && isInformationalIntent(blueprint.intent) ? [
      "",
      "[정보성 검색 의도 계약]",
      "이 글은 정보성 검색 질문에 답하는 글입니다. 첫 번째 H2는 핵심 키워드를 그대로 담고 검색 질문 자체에 답합니다(효능이면 효능, 원인이면 원인, 방법이면 방법). 그 첫 문단에서 답(결론·기준)을 바로 제시하세요.",
      "각도·상황은 둘째 H2부터 살립니다. 각도가 핵심 질문을 대신하면 검색자가 찾는 답이 빠집니다(예: '모과차 효능' 글에 효능 섹션이 없으면 안 됩니다).",
      "며칠 기록·일주일 실험 같은 체험 서사로 답을 미루지 마세요. 경험은 답을 뒷받침하는 한 토막씩만 씁니다.",
    ] : []),
    ...(!homefeed && relatedQueries.length ? [
      "",
      "[연관 검색어 — 네이버 자동완성 실측]",
      relatedQueries.join(", "),
      "이 중 주제에 맞는 2~4개를 소제목이나 소제목 직후 첫 문장에 자연스럽게 담아, 한 글이 여러 검색어에 답하게 하세요. 주제와 무관하거나 상호가 들어간 검색어는 쓰지 않습니다.",
    ] : []),
    ...(structure.sectionPlan ? ["", buildSectionStructurePrompt(structure.sectionPlan, sectionTopicWords(topic))] : []),
    "",
    experiencePrompt,
    "",
    "[최근 실제 초안 경험 유형]",
    recentArchetypes.length > 0 ? recentArchetypes.join(", ") : "최근 이력 없음",
  ];
  if (studioSelection) {
    lines.push(
      "",
      "[확정 제목·도입 계약]",
      `선택 제목 archetype: ${studioSelection.selectedTitleArchetype}`,
      `선택 도입 archetype: ${studioSelection.selectedIntroArchetype}`,
      `정확한 제목: ${studioSelection.selectedTitle}`,
      "정확한 조립 도입:",
      studioSelection.selectedIntro,
      "<title>에는 위 정확한 제목을 글자 하나도 바꾸지 말고 출력하세요.",
      "<body>는 위 정확한 조립 도입으로 시작하고, 도입을 다시 쓰거나 덧붙이지 마세요. 첫 H2부터 이어지는 본문만 작성하세요."
    );
  }
  // 홈판 갈래는 검색 의도 중심의 카테고리 가이드 대신 홈판 글 계약을 준다.
  // 단 확장 카테고리(운동·식단·피부두피·노후·반려동물)는 시스템 지침이 모르는 안전·금지 규칙(통증 시 중단, 동물병원,
  // 금융상품 권유 금지, 숫자는 참고 자료가 일치할 때만)이 가이드에만 있어 홈판 갈래에서도 함께 준다.
  if (homefeed) {
    if (guide && OPTIONAL_CATEGORIES.includes(topic.category)) {
      lines.push("", guide, "위 가이드에서는 안전·금지·정확성 규칙만 따르고, 분량·구조·톤은 아래 홈판 글 계약을 따릅니다.");
    }
    lines.push("", HOMEFEED_DRAFT_BRIEF, ...(homefeedCategoryAngle(topic.category) ? [`카테고리 각도: ${homefeedCategoryAngle(topic.category)}`] : []));
  } else if (guide) lines.push("", guide);
  if (referenceLines.length) lines.push(...referenceLines);
  if (editorialBrief) lines.push("", editorialBrief);
  lines.push(
    "",
    EDITORIAL_TRUTH_POLICY,
    "경험·사실 작성 지침을 최우선으로 지키고, Blueprint와 경험 구성은 설명 순서의 참고 계획으로 사용하세요. 지정된 XML 태그(<title>/<tags>/<body>) 형식으로만 응답하세요."
  );
  return lines.join("\n");
}

// 홈판 갈래 초안 지시(2026-11-27, docs/homefeed-research-2026-11-27.md). 수치는 홈판·건강판에 뜬 글 295건 실측:
// 글자 수 중앙값 1,430자(홈판 베스트 1,230자) · 사진 한 장당 글 110~200자 · 소제목(인용구) 4~5개 · 대가성 문구 4%.
export const HOMEFEED_DRAFT_BRIEF = [
  "[홈판 글 계약 — 아래 내용이 시스템 지침의 일반 규칙과 다르면 이 계약을 따른다]",
  "이 글은 검색해서 들어온 사람이 아니라 네이버 메인 홈판(추천 피드)에서 제목과 사진을 보고 누른 사람이 읽습니다. 급한 답을 찾는 독자가 아니라 궁금해서 누른 독자이고, 끝까지 읽게 만드는 것이 목표입니다.",
  "- 분량: 본문 1,100~1,500자. 홈판에 뜬 글은 사진이 많고 글은 짧습니다. 늘어지면 떠납니다.",
  "- 섹션: H2 하나에 요점 하나. 섹션마다 3~6줄로 짧게 씁니다. 사진이 섹션마다 붙으니 글로 길게 묘사하지 않습니다.",
  "- 소제목: 목록형 글(○가지·순서)이면 '1. 의자에 앉아 다리 펴기'처럼 번호와 요점으로 씁니다. 그 밖에는 짧은 평서문이나 질문(질문형은 2개까지). 검색어를 늘어놓은 소제목은 쓰지 않습니다. 구조 계약의 '주제 핵심어 넣기'는 자연스러울 때만 따릅니다.",
  "- 첫 H2에서 제목이 던진 궁금증의 실마리를 줍니다. 답을 맨 끝까지 미루지 않되, 뒤 섹션마다 새로 알게 되는 것이 하나씩 있어야 합니다.",
  "- 내용의 뼈대: 의외의 사실이나 흔한 착각 → 왜 그런지 쉬운 비유로 → 오늘 바로 해볼 수 있는 한 가지. 횟수·시간·기간은 구체적인 숫자로 씁니다.",
  "- 화자가 보이게 씁니다. 겪은 장면, 주변에서 들은 말, 해 보고 달라진 점을 섹션마다 한 줄씩 넣습니다(치료 효과 체험과 상품 후기는 쓰지 않는 규칙 그대로).",
  "- 물건을 권하는 단락을 넣지 않습니다. 이 글에는 쇼핑 상품 카드가 붙지 않으니 '있으면 편한 물건·고를 기준' 섹션을 만들지 말고, 집에 있는 것(의자·수건·페트병)으로 할 수 있게 씁니다.",
  "- 제목이 약속한 숫자·결과는 본문이 그대로 지킵니다(3가지면 3가지, 한 달이면 한 달 뒤 이야기).",
  "- 태그는 중심 소재와 독자 상황(예: 50대운동, 집에서하는운동) 위주로 5~8개.",
  "- 인사말, 마무리 직전 체크리스트, 맨 끝 질문 한 줄 규칙은 그대로 지킵니다.",
].join("\n");

function extractDraftJSON(text: string): DraftJSON {
  const pick = (tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? "";
  const title = pick("title");
  const metaDescription = pick("meta");
  const bodyMd = pick("body");
  if (!title || !bodyMd) {
    throw new DraftResponseError("MISSING_XML_TAGS",
      `필수 태그 누락. title=${title ? "✓" : "✗"}, body=${bodyMd ? "✓" : "✗"}.`
    );
  }
  return {
    title,
    meta_description: metaDescription,
    tags: pick("tags").split(",").map((tag) => tag.trim()).filter(Boolean),
    body_md: bodyMd,
  };
}
