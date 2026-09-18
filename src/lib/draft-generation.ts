import fs from "node:fs/promises";
import { anthropic, DRAFT_MODEL_ID, draftSystemPrompt, categoryGuide } from "./anthropic";
import { analyzeDraftQuality } from "./content-quality";
import { generateContentStudioSelection } from "./content-studio-generation";
import {
  replaceBodyIntro,
  type ContentStudioContext,
  type ContentStudioSelection,
} from "./content-studio";
import { dataPath } from "./data-path";
import { db } from "./db";
import { editorialDraftBrief } from "./editorial-focus";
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
import { assembleSectionStructure, buildSectionStructurePrompt } from "./section-structure";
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
}

interface DraftJSON {
  title: string;
  meta_description: string;
  tags: string[];
  body_md: string;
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
      const message = error instanceof Error ? error.message : String(error);
      const cancelled = (job.meta.abort as AbortController | undefined)?.signal.aborted === true;
      try {
        conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
        logOperation({
          kind: "draft",
          status: cancelled ? "cancelled" : "failed",
          message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
          topicId: topic.id,
          detail: { error: message },
        });
      } catch {
        // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
      }
      if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "초안 생성이 취소되었습니다." });
      else emitFinal(job, "error", "error", { message });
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
    });
    if (previousSeason?.editorialFocus) {
      blueprint.seasonalContext.editorialFocus = previousSeason.editorialFocus;
      blueprint.seasonalContext.occasion = previousSeason.occasion ?? blueprint.seasonalContext.occasion;
    }
  }
  return blueprint;
}

async function runDraftJob(job: Job, topic: TopicRow, failureStatus: TopicRow["status"]): Promise<void> {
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
    const studioContext: ContentStudioContext = {
      primaryQuery: blueprint.primaryQuery,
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
      recentSnapshots: loadRecentDraftTitleIntroSnapshots(conn, 30, topic.id),
    };
    let studioSelection: ContentStudioSelection | null = null;
    try {
      studioSelection = await generateContentStudioSelection({
        context: studioContext,
        signal: abortController.signal,
      });
    } catch (error) {
      if (abortController.signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
      studioSelection = null;
    }

    const userPrompt = buildDraftUserPrompt(topic, blueprint, experiencePrompt, recentArchetypes, studioSelection, editorialBrief);
    // Opus 5는 thinking이 기본 on이고 max_tokens는 thinking+본문 합계 상한이다.
    // 본문 JSON만 2만 토큰 가까이 쓰므로 thinking 몫을 더 얹어야 잘리지 않는다
    // (잘리면 아래에서 에러로 폐기 → 초안 1편이 통째로 버려진다).
    const maxTokens = 40000;
    const llmStream = anthropic().messages.stream(
      {
        model: DRAFT_MODEL_ID,
        max_tokens: maxTokens,
        system: [{ type: "text", text: draftSystemPrompt(), cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: userPrompt }],
      },
      { signal: abortController.signal }
    );

    let outputChars = 0;
    let lastEmit = 0;
    llmStream.on("text", (delta: string) => {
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

    const message = await llmStream.finalMessage();
    if (message.stop_reason === "max_tokens") {
      throw new Error(`응답이 max_tokens 한도(${maxTokens})에 걸려 잘렸습니다.`);
    }
    const textBlock = message.content.find((block) => block.type === "text");
    if (!textBlock || textBlock.type !== "text") throw new Error("Claude 응답에 텍스트 블록이 없음");

    const parsed = extractDraftJSON(textBlock.text);
    const normalizedBodyMd = normalizeGeneratedMarkdown(parsed.body_md);
    const finalTitle = studioSelection?.selectedTitle ?? parsed.title;
    const bodyMd = studioSelection
      ? replaceBodyIntro(normalizedBodyMd, studioSelection.selectedIntro)
      : normalizedBodyMd;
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
      conn.prepare("UPDATE topics SET status = 'thumbnailing' WHERE id = ?").run(topic.id);
      return { draftId: Number(result.lastInsertRowid), oldDraftIds: oldDrafts.map((draft) => draft.id) };
    });
    const { draftId, oldDraftIds } = replaceDrafts.immediate();
    for (const oldDraftId of oldDraftIds) {
      void fs.rm(dataPath("thumbnails", String(oldDraftId)), { recursive: true, force: true }).catch(() => {});
    }
    logOperation({
      kind: "draft",
      status: "success",
      message: `초안 생성 완료: ${finalTitle}`,
      topicId: topic.id,
      draftId,
      detail: {
        elapsedMs: Date.now() - job.startedAt,
        inputTokens: message.usage.input_tokens,
        outputTokens: message.usage.output_tokens,
        cacheReadTokens: message.usage.cache_read_input_tokens,
        cacheCreateTokens: message.usage.cache_creation_input_tokens,
        experienceArchetype: experiencePlan.archetype,
        structureId: blueprint.structureArchetype.id,
        studioModel: studioSelection?.model ?? null,
        studioFallback: studioSelection?.fallback ?? null,
        studioTitleArchetype: studioSelection?.selectedTitleArchetype ?? null,
        studioIntroArchetype: studioSelection?.selectedIntroArchetype ?? null,
        writerTitleOverridden: studioSelection != null && parsed.title !== finalTitle,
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
    if (job.status !== "running") return;
    const message = error instanceof Error ? error.message : String(error);
    const cancelled = abortController.signal.aborted || (error instanceof Error && error.name === "AbortError");
    try {
      conn.prepare("UPDATE topics SET status = ? WHERE id = ?").run(failureStatus, topic.id);
      logOperation({
        kind: "draft",
        status: cancelled ? "cancelled" : "failed",
        message: `초안 생성 ${cancelled ? "취소" : "실패"}: ${topic.title}`,
        topicId: topic.id,
        detail: { error: message },
      });
    } catch {
      // 로깅 실패가 job 종료 이벤트를 막지 않게 한다.
    }
    if (cancelled) emitFinal(job, "cancelled", "cancelled", { message: "초안 생성이 취소되었습니다." });
    else emitFinal(job, "error", "error", { message });
  }
}

export function buildDraftUserPrompt(
  topic: TopicRow,
  blueprint: TopicBlueprintShadow,
  experiencePrompt: string,
  recentArchetypes: readonly string[],
  studioSelection?: ContentStudioSelection | null,
  editorialBrief = editorialDraftBrief(blueprint.seasonalContext),
): string {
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
    `정확한 구조 수량: H2 ${structure.h2Count}개, :::quote ${structure.quoteCount}개, 마지막 H2 직전 체크리스트, 마지막 H2 마무리. 발행 단계에서 비마무리 H2마다 이미지 ${structure.h2Count - 1}개가 자동 배치되므로 본문에는 이미지 문법이나 설명을 쓰지 않는다.`,
    "Blueprint 구조 계약은 아래 일반 카테고리 가이드보다 우선합니다.",
    // 정보성 검색 의도는 두괄식이 검색 노출·체류의 전제다 — 답을 뒤로 미루는 체험 서사 구조를 막는다.
    ...(isInformationalIntent(blueprint.intent) ? [
      "",
      "[정보성 검색 의도 계약]",
      "이 글은 정보성 검색 질문에 답하는 글입니다. 첫 번째 H2 섹션의 첫 문단에서 검색 질문의 답(결론·기준)을 바로 제시하고, 배경 설명과 경험담은 그 뒤에 배치하세요.",
      "며칠 기록·일주일 실험 같은 체험 서사로 답을 미루지 마세요. 경험은 답을 뒷받침하는 한 토막씩만 씁니다.",
    ] : []),
    ...(structure.sectionPlan ? ["", buildSectionStructurePrompt(structure.sectionPlan)] : []),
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
  if (guide) lines.push("", guide);
  if (editorialBrief) lines.push(
    "",
    editorialBrief,
    "[편집 안전 우선 계약] 위 편집 브리프의 안전 규칙은 경험 구성, H2 경험 장면, 카테고리 가이드의 체험 요구보다 우선합니다. 실제 경험이 제공되지 않았다면 본인이나 가족의 만남, 대화, 건강 변화 등 사건을 지어내지 말고 일반적인 상황과 확인 기준으로 설명하세요."
  );
  lines.push(
    "",
    "시스템 프롬프트의 모든 규칙을 지키되, Blueprint와 경험 구성 필수 계약을 일반 카테고리 가이드보다 우선 적용하고, 지정된 XML 태그(<title>/<meta>/<tags>/<body>) 형식으로만 응답하세요."
  );
  return lines.join("\n");
}

function extractDraftJSON(text: string): DraftJSON {
  const pick = (tag: string) => text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1].trim() ?? "";
  const title = pick("title");
  const metaDescription = pick("meta");
  const bodyMd = pick("body");
  if (!title || !bodyMd) {
    throw new Error(
      `필수 태그 누락. title=${title ? "✓" : "✗"}, body=${bodyMd ? "✓" : "✗"}. raw 응답 앞부분: ${text.slice(0, 200)}`
    );
  }
  return {
    title,
    meta_description: metaDescription,
    tags: pick("tags").split(",").map((tag) => tag.trim()).filter(Boolean),
    body_md: bodyMd,
  };
}
