import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { __testOrderDraftsForCategoryDiversity, __testPickSlotsForDay, planAndPersistSchedules, previewSchedules } from "../src/lib/scheduler";
import { bodyImageHeadings, checklistSection, extractBodyHeadings, limitExampleMarkers, mdToHtml, normalizeGeneratedMarkdown, splitBodyByHeadings } from "../src/lib/markdown";
import { buildBodyBlocks, isCautionLine, relatedIntroFor } from "../src/lib/naver-worker";
import type { BodyImage, BodyImagesPayload } from "../src/lib/db";
import { closeDb, db, setSetting } from "../src/lib/db";
import { applyThumbnailCopyOverlay, applyTitleOverlay, buildThumbnailTitleLines, splitAccent, thumbnailTheme, THUMBNAIL_THEMES } from "../src/lib/thumbnail-overlay";
import { fallbackThumbnailCopy, generateThumbnailCopy, parseThumbnailCopy } from "../src/lib/thumbnail-copy";
import { renderChecklistCard, wrapCardText, CHECKLIST_CARD_THEMES } from "../src/lib/checklist-card";
import sharp from "sharp";
import { normalizeNaverTags } from "../src/lib/tags";
import { emitFinal, emitProgress, getJob, getOrCreateJob, jobKey, removeJob, subscribe, waitForJobFinal } from "../src/lib/job-registry";
import { PATCH as patchTopic, DELETE as deleteTopic } from "../src/app/api/topics/[id]/route";
import { settleOverdueUnverified } from "../src/lib/publish-reconcile";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccountProvider } from "../src/lib/account-client";
import { TopicCard } from "../src/app/home/topic-card";
import { PrepareButton } from "../src/app/home/prepare-button";
import { AutoRunSettings, LogViewer, SelectedKeywordBadge, statusLabel } from "../src/app/[account]/neighbors/components";
import { buildDashboardStats } from "../src/app/home/dashboard-panels";
import { topicScheduleBlockReason } from "../src/lib/topic-schedule-policy";
import HomeClient from "../src/app/home-client";
import { createSettingsRequestGuard, mergeSettingsDraft, settingsEqual } from "../src/app/settings-request";
import { scheduleValues, validSchedule, type ScheduleInfo } from "../src/app/[account]/neighbors/schedule-settings";
import { PUT as putNeighborSchedule } from "../src/app/api/neighbors/schedules/route";
import { GET as getDraft, PATCH as patchDraft } from "../src/app/api/drafts/[id]/route";
import { inferTopicCluster, inferTopicIntent, isInformationalIntent, scoreTopicSuggestion, selectTopicPortfolio } from "../src/lib/topic-strategy";
import { extractBlogSearchTitles, scoreBlogCompetition } from "../src/lib/naver-blog-competition";
import { analyzeDraftQuality, buildTitleCandidates } from "../src/lib/content-quality";
import { buildBodyImagePrompt, buildRepresentativePrompt } from "../src/lib/thumbnails";
import { analyzeTemplateRisk, summarizeTemplateRisks } from "../src/lib/neighbor-template-quality";
import { isAccountLevelCommentBlock, writeComment } from "../src/lib/naver-neighbor-comment";
import { composeAiComment } from "../src/lib/naver-comment-ai";
import { COMMENT_SIMILARITY_THRESHOLD, commentSimilarity, findSimilarComment } from "../src/lib/comment-dedupe";
import { NEIGHBOR_REQUEST_MESSAGES, upgradeLegacyRequestMessages } from "../src/lib/neighbor-request-messages";
import { normalizePostIdentity, recordLikeHistory, hasRecentLikeHistory } from "../src/lib/neighbor-like-history";
import { CommentSkippedError, hasCommentedOnPost, hasRecentSearchCommentForBlog, recordCommentAttempt, type CommentPostInput } from "../src/lib/neighbor-comment-attempt-history";
import { getNeighborActivitySummary } from "../src/lib/neighbor-activity-summary";
import { classifyBuddyAddText } from "../src/lib/naver-neighbor";
import {
  DEFAULT_COMMENT_INTERVAL_SECONDS,
  DEFAULT_LIKE_INTERVAL_SECONDS,
  INTERVAL_JITTER_MS,
  intervalRangeLabel,
  parseIntervalSeconds,
  targetRangeLabel,
  waitEvent,
  waitInterval,
} from "../src/lib/automation-interval";
import { getAutopilotPreview, listAutopilotRuns, runAutopilotOnce } from "../src/lib/autopilot";
import { staleTickerModules } from "../src/lib/ticker-boot";
import { pickRelatedPosts, relatedTokens, scoreRelatedPost } from "../src/lib/related-posts";
import { findNearDuplicate } from "../src/lib/topic-dedupe";
import { analyzeImageQuality, scoreImageQualityItem } from "../src/lib/image-quality";
import { dataPath, sessionPath as accountSessionPath } from "../src/lib/data-path";
import { canTransitionTopicStatus, reviewCompletionIssues } from "../src/lib/topic-state";
import { listTopics, syncPublishedStatus } from "../src/lib/topics-query";
import {
  currentNaverBlocker,
  currentNaverOperation,
  currentNaverOperationOwner,
  NEIGHBOR_SHARED_GROUP,
  naverConflictLabel,
  releaseNaverOperation,
  runNaverOperation,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "../src/lib/naver-operation-lock";
import {
  currentDraftImageOperation,
  releaseDraftImageLock,
  tryAcquireDraftImageLock,
} from "../src/lib/draft-image-lock";
import { classifyImageJobResult } from "../src/lib/image-job-result";
import {
  absorbAdvisorResponse,
  advisorPromptLines,
  advisorStrategySignals,
  demoLabelFallback,
  emptyHarvest,
  isAdvisorBridged,
  normalizeDemoLabel,
  type AdvisorTrendSnapshot,
} from "../src/lib/advisor-trends";
import { COMMENT_NOT_ACCEPTED_MAX, COMMENT_NOT_ACCEPTED_MESSAGE, commentNotAcceptedHaltMessage, isCommentNotAccepted } from "../src/lib/naver-neighbor-comment";
import { startPublishJob } from "../src/lib/publish-job";
import {
  emitTargetPlan,
  getNeighborRunLog,
  listNeighborRuns,
  neighborJobKey,
  neighborJobLogLines,
  neighborRunOutcome,
  neighborSseResponse,
  peerCleanedBlogIds,
  recordNeighborRequest,
  requestedBlogIds,
  startNeighborJob,
} from "../src/lib/neighbor-job";
import { POST as regenerateDraftImage } from "../src/app/api/drafts/[id]/body-images/regenerate/route";
import { DELETE as deleteDraftImages } from "../src/app/api/drafts/[id]/thumbnails/route";
import Database from "better-sqlite3";
import { migrateDatabase } from "../src/lib/migrations";
import { createServer } from "node:http";
import {
  createProjectBackup,
  isLocalServerRunning,
  restoreProjectBackup,
  verifyProjectBackup,
} from "./backup-utils";
import { buildDraftUserPrompt, onTopicWriterTitle, sectionTopicWords, startDraftGeneration } from "../src/lib/draft-generation";
import {
  CATEGORY_GUIDES,
  CATEGORY_OPTIONS,
  CONTENT_STUDIO_MODEL_ID,
  draftSystemPrompt,
  OPTIONAL_CATEGORIES,
  SUGGEST_CATEGORIES,
  allocateCategoryCounts,
  categorySuggestWeight,
  categoryTheme,
  categoryWeeklyCap,
} from "../src/lib/anthropic";
import { startImageGeneration } from "../src/lib/image-generation";
import { mergePartialImages } from "../src/lib/image-generation";
import { resolveSuggestionCategory, validCategory } from "../src/lib/suggestion-helpers";
import { POST as suggestTopics } from "../src/app/api/topics/suggest/route";
import { SseParser } from "../src/lib/sse-client";
import { filterTopics, groupBySection, sectionOf, SECTIONS, SUGGEST_CATEGORIES as UI_SUGGEST_CATEGORIES } from "../src/app/home/topic-utils";
import { categoryStyle } from "../src/app/home/category-style";
import { publishStepLabel, publishStepPercent } from "../src/app/home/publish-progress";
import type { TopicRow } from "../src/app/home/types";
import {
  ANSWER_FIRST_INTRO_ARCHETYPES,
  EXPERIENCE_ARCHETYPES,
  INTRO_ARCHETYPES,
  STRUCTURE_ARCHETYPES,
  TITLE_ARCHETYPES,
  buildTopicBlueprint,
  buildTopicFingerprint,
  candidatePoolTarget,
  discoverEntities,
  normalizeEntityName,
  summarizeBlueprintDiversity,
} from "../src/lib/topic-universe";
import {
  insertTopicBlueprint,
  loadRecentArchetypes,
  loadRecentDraftExperienceArchetypes,
  loadRecentDraftTitleIntroSnapshots,
  loadTopicBlueprint,
  upsertContentEntity,
} from "../src/lib/topic-universe-store";
import {
  EXPERIENCE_PROFILES,
  buildExperienceMetadata,
  buildExperiencePrompt,
  getExperienceProfile,
  inspectExperienceComposition,
  resolveExperiencePlan,
  isExperienceArchetypeTopicFit,
} from "../src/lib/experience-archetypes";
import { backfillTopicUniverse } from "../src/lib/topic-universe-backfill";
import {
  buildRecentDiversityProfile,
  calculateGenerationTarget,
  diversityWindowSizes,
  scoreCandidateDiversity,
  selectDiverseTopicPortfolio,
  type DiversityBlueprintSnapshot,
  type DiversityCandidate,
} from "../src/lib/topic-diversity";
import { loadRecentDiversityProfile } from "../src/lib/topic-diversity-store";
import {
  assembleCanonicalIntro,
  buildFallbackStudioCandidates,
  createContentStudioSelection,
  extractBodyIntro,
  formulaSignature,
  titleEndingFamilies,
  parseContentStudioXml,
  replaceBodyIntro,
  scoreIntroCandidates,
  scoreTitleCandidates,
  topicAngleStems,
  selectContentStudio,
  stripCanonicalGreeting,
  textSimilarity,
  type ContentStudioContext,
  stripIntroPreviewLines,
  relatedQueryTails,
  titleRunOn,
} from "../src/lib/content-studio";
import { relatedQuerySeeds, selectRelatedQueries } from "../src/lib/related-queries";
import {
  buildContentStudioCandidatePrompt,
  generateContentStudioSelection,
} from "../src/lib/content-studio-generation";
import { assembleSectionStructure, buildSectionStructurePrompt, repairSectionHeadings } from "../src/lib/section-structure";
import {
  compactKeyword,
  isOffTopicKeyword,
  isUsableKeyword,
  looksLikeProduct,
  normalizeKeyword,
} from "../src/lib/keyword-filters";
import { buildFallbackKeywords, createSearchFeeder, shortenSearchKeyword } from "../src/lib/naver-search-feeder";
import { recentlyUsedSearchKeywords } from "../src/lib/search-keyword-usage";
import {
  discoveryHints,
  formatDiscoveredKeyword,
  rankDiscoveredKeywords,
} from "../src/lib/keyword-discovery";
import {
  calculateIntentBalance,
  INTENT_TARGET_MIX,
  intentScoreAdjustment,
  overusedIntents,
  underusedIntents,
} from "../src/lib/topic-intent-balance";
import type { KeywordVolume } from "../src/lib/naver-searchad";
import { mixKeywords as mixNeighborKeywords } from "../src/lib/neighbor-keywords";
import { loggedInBlogIdFromUrl, maskBlogId, matchNaverAccount, stripAuthCookies } from "../src/lib/naver-account-identity";
import {
  AccountContextError,
  addAccount,
  currentAccount,
  currentAccountKey,
  forEachAccount,
  listAccounts,
  runWithAccount,
  updateAccount,
} from "../src/lib/account-context";
import { withAccount } from "../src/lib/account-route";
import { classifyNaverPath, recordNaverTouch } from "../src/lib/naver-activity-log";
import { classifyNaverSessionScreen } from "../src/lib/naver-protection";
import { countNaverWrites, listNaverWriteEvents, repeatedBlogStats } from "../src/lib/naver-write-events";
import { currentRunTrigger, runWithTrigger } from "../src/lib/run-trigger";
import { collectPeerTopics } from "../src/lib/peer-topics";
import { blogName, greeting, ourBlogIds } from "../src/lib/blog-identity";
import { describeSchedule, effectiveIntervalSeconds, getSchedule, pickRestKind, randomizedTargetCount, saveSchedule, SCHEDULE_COUNT_PARAM, SCHEDULE_KINDS, shouldSyncAcceptedAfterFailure } from "../src/lib/automation-schedule";
import { NEIGHBOR_ACCOUNT_LIMIT_MESSAGE } from "../src/lib/naver-neighbor";
import {
  cancelledRequestCount,
  cleanupCutoffDate,
  parseSentRequestDate,
  pickRowsToCancel,
  recordCancelledRequests,
} from "../src/lib/naver-sent-request-cleanup";
import {
  isStaleRow,
  parseBuddyTotal,
  pickInactiveRows,
  recordRemovedNeighbors,
  removedInactiveCount,
  type BuddyRow,
} from "../src/lib/naver-inactive-neighbor-cleanup";
import { getSharedRequestMessages, setSharedRequestMessages } from "../src/lib/shared-request-messages";
import { resolveGroupOverflow } from "../src/lib/naver-neighbor";

type TestFn = () => void | Promise<void>;


// 계정 화면 컴포넌트는 AccountProvider(=[account] 레이아웃) 안에서만 그려진다.
function renderInAccount(element: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(AccountProvider, { account: { key: "main", label: "기본", isDefault: true } } as Parameters<typeof AccountProvider>[0], element)
  );
}
const tests: { name: string; fn: TestFn }[] = [
  { name: "runner: rejects a filter that selects no tests", fn: testEmptyTestFilter },
  { name: "migrations: creates v1 through v6 in a new file", fn: testMigrationFreshDatabase },
  { name: "migrations: enforces v3 generation choices JSON constraints", fn: testMigrationVersion3Schema },
  { name: "migrations: creates the v2 schema and JSON constraints", fn: testMigrationVersion2Schema },
  { name: "migrations: enforces v2 entity and blueprint relationships", fn: testMigrationVersion2Relationships },
  { name: "migrations: upgrades an unversioned partial database through v6 without data loss", fn: testMigrationLegacyDatabase },
  { name: "migrations: upgrades v2 through v3 without data loss", fn: testMigrationVersion2Upgrade },
  { name: "migrations: is idempotent", fn: testMigrationIdempotence },
  { name: "migrations: rolls back all v1 changes on failure", fn: testMigrationRollback },
  { name: "migrations: rolls back v2 while preserving an existing v1", fn: testMigrationVersion2Rollback },
  { name: "migrations: rolls back v3 while preserving an existing v2", fn: testMigrationVersion3Rollback },
  { name: "migrations: rejects a future schema version", fn: testMigrationFutureVersion },
  { name: "migrations: v6 reclassifies form views out of write and real writes into it", fn: testMigrationActivityReclassify },
  { name: "migrations: v7 moves like-count lookups out of write", fn: testMigrationActivityLikeLookup },
  { name: "migrations: rejects a version gap", fn: testMigrationVersionGap },
  { name: "migrations: rejects a malformed recorded schema", fn: testMigrationSchemaContract },
  { name: "migrations: validates recorded v2 CHECK and NOT NULL contracts", fn: testMigrationVersion2Contracts },
  { name: "migrations: validates the recorded v3 CHECK contract", fn: testMigrationVersion3Contract },
  { name: "scheduler: skips past slots and keeps 10-minute grid", fn: testSchedulerSlots },
  { name: "scheduler: spreads 6 posts across windows with a 60-minute floor", fn: testSchedulerSixPerDay },
  { name: "scheduler: fills gaps left by existing late reservations", fn: testSchedulerRespectsExistingTimes },
  { name: "scheduler: keeps away from other accounts' reservations without dropping slots", fn: testSchedulerAvoidsOtherAccounts },
  { name: "scheduler: keeps categories distinct per day for per-category stock", fn: testSchedulerCategoryPerDay },
  { name: "markdown: extracts headings and splits intro/body blocks", fn: testMarkdownBlocks },
  { name: "markdown: renders naver-friendly HTML", fn: testMarkdownHtml },
  { name: "markdown: normalizes generated draft markdown", fn: testMarkdownNormalize },
  { name: "thumbnail: creates stable title lines", fn: testThumbnailTitleLines },
  { name: "thumbnail: composites Korean titles into decodable JPEGs", fn: testThumbnailOverlayRendering },
  { name: "tags: removes spaces for naver tags", fn: testNaverTags },
  { name: "naver-worker: builds body blocks with image/sticker inserts", fn: testBodyBlocks },
  { name: "naver-publisher: treats required image insertion as blocking", fn: testPublisherImageContract },
  { name: "topics: published patch preserves publish schedule", fn: testPublishedPatchPreservesSchedule },
  { name: "topics: guards reservation mutations and preserves archived history", fn: testReservationMutationSafety },
  { name: "topics: guards older drafts and missing reservation records", fn: testReservationHistorySafety },
  { name: "topics: failures before the final button do not lock the topic", fn: testFailedScheduleDoesNotLock },
  { name: "publish: settles unverified reservations from the fetched post list", fn: testReconcileUnverifiedSchedules },
  { name: "topics: rolls back a cancelled slot if removal fails", fn: testReservationCancellationRollback },
  { name: "scheduler: preserves attempted reservation history instead of retrying", fn: testReservationScheduleSafety },
  { name: "home: disables unsafe reservation controls in rendered cards", fn: testReservationCardControls },
  { name: "settings: rejects stale polls and overlapping saves", fn: testSettingsRequestOrder },
  { name: "settings: preserves drafts while accepting confirmed values", fn: testSettingsDraftMerge },
  { name: "settings: renders unsaved, saving, saved and failed states", fn: testSettingsFeedback },
  { name: "settings: saves canonical schedules without changing execution rules", fn: testScheduleSettingsRoundTrip },
  { name: "topics: enforces status transition rules", fn: testTopicStatusTransitions },
  { name: "topics: requires quality and representative image for review completion", fn: testReviewCompletionGate },
  { name: "topics: only syncs verified submissions as published", fn: testVerifiedPublishSync },
  { name: "jobs: waitForJobFinal rejects cancelled jobs", fn: testWaitForJobFinalCancelled },
  { name: "jobs: can subscribe without replaying cached progress", fn: testJobSubscribeWithoutReplay },
  { name: "jobs: serializes naver browser operations and releases after failure", fn: testNaverOperationLock },
  { name: "jobs: blocks publish while another naver operation owns the lock", fn: testPublishOperationConflict },
  { name: "images: serializes mutations per draft", fn: testDraftImageLock },
  { name: "images: rejects a regenerate request while the draft is locked", fn: testDraftImageRouteConflict },
  { name: "images: classifies success, partial, and fatal generation results", fn: testImageJobResultClassification },
  { name: "backup: creates and restores a verified sqlite snapshot", fn: testBackupRestoreRoundTrip },
  { name: "backup: uses the configured data directory", fn: testBackupCustomDataDirectory },
  { name: "backup: rejects missing DB without pruning verified backups", fn: testBackupMissingDatabase },
  { name: "backup: verifies new snapshots and staged files before replacing data", fn: testBackupVerificationFailures },
  { name: "backup: preserves originals when restore or rollback fails", fn: testRestoreRollbackFailures },
  { name: "backup: restores a missing DB while preserving remaining files", fn: testRestoreMissingDatabase },
  { name: "backup: detects a running local server", fn: testLocalServerDetection },
  { name: "generation: reuses running draft and image jobs", fn: testGenerationJobReuse },
  { name: "images: resume generates only missing or invalid slots", fn: testImageResumeSlots },
  { name: "images: resume preserves partial progress after errors", fn: testImageResumeProgress },
  { name: "images: preflight auto-fix restores review_done once missing images are filled", fn: testImageRestoreReviewDone },
  { name: "naver-login: lock reason shown without stale unlock hints", fn: testStripUnlockHint },
  { name: "autopilot: recovers images before replenishing failed stock", fn: testAutopilotImageRecovery },
  { name: "generation: rejects invalid draft generation state", fn: testDraftGenerationStateGuard },
  { name: "autopilot: calls generation services without draft/image HTTP", fn: testAutopilotGenerationBoundary },
  { name: "sse-client: parses split, CRLF, and multiline events", fn: testSseClientParser },
  { name: "accessibility: keeps dialog, tabs, and route boundaries", fn: testUiAccessibilityContracts },
  { name: "home: preserves topic grouping and publish progress helpers", fn: testHomePureHelpers },
  { name: "home: keeps extracted modules independent from HomeClient", fn: testHomeModuleBoundaries },
  { name: "copy: keeps operation labels and documented categories accurate", fn: testOperationCopy },
  { name: "home: separates header actions and opens AdPost in a new tab", fn: testHomeHeaderActions },
  { name: "topic-strategy: scores data-backed angle without hard dedupe", fn: testTopicStrategyScoring },
  { name: "topics: keeps suggestions inside requested categories", fn: testSuggestionCategoryGuard },
  { name: "topics: rejects excessive suggestion counts before external calls", fn: testSuggestionCountGuard },
  { name: "naver-blog-competition: extracts titles and scores opportunity", fn: testBlogCompetitionScoring },
  { name: "topic-strategy: selects a mixed recommendation portfolio", fn: testTopicPortfolioSelection },
  { name: "categories: allocates suggestion counts by measured performance", fn: testCategoryAllocation },
  { name: "categories: keeps options, guides, themes, and styles in sync", fn: testCategoryDefinitionsConsistent },
  { name: "content-quality: creates title candidates and quality checks", fn: testContentQuality },
  { name: "content-quality: enforces blueprint and fallback composition contracts", fn: testBlueprintContentQuality },
  { name: "thumbnail: prompt uses body and section context", fn: testImagePrompts },
  { name: "neighbor-template-quality: flags spammy templates", fn: testNeighborTemplateQuality },
  { name: "comment: AI-only, no template fallback", fn: testAiOnlyComments },
  { name: "comment: blocks near-duplicate text across accounts", fn: testCommentDedupe },
  { name: "neighbor-request: 100 varied default messages shared by every account", fn: testRequestMessages },
  { name: "neighbor-comment: separates account-level blocks from per-blog spam settings", fn: testAccountLevelCommentBlock },
  { name: "neighbor-like-history: normalizes and records like history", fn: testNeighborLikeHistory },
  { name: "neighbor-comment-attempt-history: records search comment cooldown", fn: testNeighborCommentAttemptHistory },
  { name: "comments: shares successful post history across both sources and legacy tables", fn: testSharedCommentHistory },
  { name: "comments: submits a post once across concurrent sources and button paths", fn: testConcurrentCommentWrites },
  { name: "comments: releases failed writes and blocks unrecorded successful writes", fn: testCommentWriteFailures },
  { name: "neighbor-activity-summary: aggregates recent activity", fn: testNeighborActivitySummary },
  { name: "naver-neighbor: separates group-full errors from per-blog skips", fn: testBuddyAddClassification },
  { name: "autopilot: builds preview", fn: testAutopilotPreview },
  { name: "autopilot: always promotes review without a skip toggle", fn: testAutopilotAlwaysPromotes },
  { name: "ticker-boot: flags modules changed after boot", fn: testStaleTickerModules },
  { name: "related-posts: scores internal link candidates", fn: testRelatedPostScoring },
  { name: "content-studio: run-on titles are penalized", fn: testTitleRunOn },
  { name: "publish: no closing sticker before a caution line; related intro rotates", fn: testClosingStickerAndRelatedIntro },
  { name: "topic-dedupe: blocks near duplicates, allows adjacent topics", fn: testTopicDedupe },
  { name: "image-quality: scores image slots", fn: testImageQuality },
  { name: "topic-universe: discovers and merges open-ended entities", fn: testTopicUniverseDiscovery },
  { name: "topic-universe: fingerprints semantic dimensions", fn: testTopicUniverseFingerprint },
  { name: "topic-universe: maintains archetype and content contracts", fn: testTopicUniverseBlueprintContracts },
  { name: "topic-universe: calculates pool and diversity deterministically", fn: testTopicUniverseDeterminism },
  { name: "section-structure: assembles exact H2, experience, quote, checklist, and image slots", fn: testSectionStructureAssembler },
  { name: "experience-archetypes: covers profiles and resolves deterministic plans", fn: testExperienceArchetypeProfiles },
  { name: "experience-archetypes: builds prompt contracts without mutating input", fn: testExperiencePromptContract },
  { name: "draft-generation: injects the selected experience and blueprint into the pure prompt", fn: testDraftUserPromptContract },
  { name: "draft-generation: connects content studio selection through writer and persistence", fn: testDraftContentStudioSourceContract },
  { name: "draft UI: renders generation choices without adding them to PATCH", fn: testDraftGenerationChoicesUiContract },
  { name: "draft prompt: preserves experience, structure, quote, checklist, and image contracts", fn: testDraftSystemPromptContract },
  { name: "writing cleanup: keeps one '예를 들어' and strips intro preview lines", fn: testWritingCleanup },
  { name: "related queries: anchors autocomplete to the seed and rewards keyword-first titles", fn: testRelatedQueries },
  { name: "thumbnail copy: two short lines with keyword accent, per-account theme", fn: testThumbnailCopy },
  { name: "checklist card: finds the pre-closing checklist, skips its AI image, renders a card", fn: testChecklistCard },
  { name: "experience-archetypes: inspects good, partial, and absent experiences", fn: testExperienceCompositionInspection },
  { name: "topic-universe-store: merges entities and stores blueprint shadows", fn: testTopicUniverseStore },
  { name: "topic-universe-store: reads valid blueprints and draft experience history", fn: testTopicUniverseReadHelpers },
  { name: "draft route: returns blueprint metadata and keeps PATCH quality context", fn: testDraftRouteExperienceMetadata },
  { name: "topic-universe: backfills existing topics idempotently", fn: testTopicUniverseBackfill },
  { name: "topics: keeps suggestion selection before universe shadow storage", fn: testTopicSuggestionShadowContract },
  { name: "topic-diversity: calculates publication windows and generation targets", fn: testTopicDiversitySizing },
  { name: "topic-diversity: scores recent and batch repetition", fn: testTopicDiversityScoring },
  { name: "topic-diversity: protects baseline while preserving strategy quotas", fn: testTopicDiversityPortfolio },
  { name: "topic-diversity: handles null blueprints deterministically without mutation", fn: testTopicDiversityDeterminism },
  { name: "topic-diversity: diversifies a synthetic candidate pool", fn: testTopicDiversitySyntheticPool },
  { name: "topic-diversity-store: parses snapshots newest-first", fn: testTopicDiversityStore },
  { name: "content-studio: strictly parses bounded candidate XML", fn: testContentStudioParser },
  { name: "content-studio: assembles and replaces the canonical intro", fn: testContentStudioIntroReplacement },
  { name: "content-studio: scores keyword, archetype, repetition, and safety signals", fn: testContentStudioScoring },
  { name: "content-studio: selects deterministically without input mutation", fn: testContentStudioSelection },
  { name: "content-studio: rescues best LLM pair when threshold is missed", fn: testContentStudioBelowThresholdRescue },
  { name: "content-studio: builds usable deterministic fallback choices", fn: testContentStudioFallback },
  { name: "content-studio: ranks a natural review above the generic formula", fn: testContentStudioGenericTitleRegression },
  { name: "content-studio: prefers titles that keep the topic angle", fn: testContentStudioTopicAngleTitle },
  { name: "content-studio: accepts a compound keyword written apart in the title", fn: testContentStudioCompoundEntitySplit },
  { name: "topic-strategy: cluster keeps compound keywords intact (no mid-word stopword removal)", fn: testTopicClusterKeepsCompoundWords },
  { name: "content-studio: title with the exact keyword passes even if the entity is malformed", fn: testContentStudioKeywordSatisfiesEntity },
  { name: "experience: scene archetypes need the scene in the topic", fn: testExperienceTopicContextGate },
  { name: "section structure: generic H2 headings are repaired with topic words", fn: testSectionHeadingRepair },
  { name: "content-studio: extracts and strips stored intros", fn: testContentStudioIntroExtraction },
  { name: "topic-universe-store: reads recent title and intro snapshots", fn: testRecentTitleIntroSnapshots },
  { name: "content-studio generation: builds the candidate-only prompt contract", fn: testContentStudioGenerationPrompt },
  { name: "content-studio generation: selects injected candidates and falls back on failures", fn: testContentStudioGenerationAdapter },
  { name: "content-studio generation: rethrows aborts", fn: testContentStudioGenerationAbort },
  { name: "keyword-filters: rejects products, storefronts, and off-topic drift", fn: testKeywordFilters },
  { name: "keyword-discovery: ranks the low-competition band and caps one hint", fn: testKeywordDiscoveryRanking },
  { name: "keyword-discovery: seeds hints from category themes, never from posts", fn: testKeywordDiscoveryHints },
  { name: "topic-intent-balance: measures skew and bounds the score adjustment", fn: testTopicIntentBalance },
  { name: "topics: feeds external demand and intent balance into suggestion", fn: testTopicSuggestionDiscoveryContract },
  { name: "neighbors: prefers discovered keywords over the blog's own topics", fn: testNeighborKeywordMixContract },
  { name: "search-feeder: falls back to shorter and alternate keywords when results run out", fn: testSearchFeederFallbackKeywords },
  { name: "search-keyword-usage: no account or automation reuses a recent search keyword", fn: testSearchKeywordUsageAcrossAccounts },
  { name: "naver-account: identifies the logged-in blog and blocks other accounts", fn: testNaverAccountIdentity },
  { name: "accounts: one server isolates data, jobs, locks and routes per account", fn: testAccountContext },
  { name: "automation-interval: normalizes seconds and aborts mid-wait", fn: testAutomationIntervalContract },
  { name: "automation-schedule: randomizes every kind's target count within ±5", fn: testRandomizedTargetCount },
  { name: "automation-schedule: describeSchedule exposes today's planned start and effective interval/target", fn: testDescribeSchedule },
  { name: "automation-schedule: at most one kind rests per day, each kind still 1/7", fn: testPickRestKind },
  { name: "sent-request cleanup: picks old rows, records cancellations, follows request timing", fn: testSentRequestCleanup },
  { name: "inactive-neighbor cleanup: picks stale mutual neighbors, protects new ones, follows request timing", fn: testInactiveNeighborCleanup },
  { name: "neighbor-request: skips blogs cleaned up (cancelled/pruned) by any other account", fn: testCleanedBlogIdsAcrossAccounts },
  { name: "neighbor-job: run log is readable while running and persisted on finish", fn: testNeighborRunLog },
  { name: "naver-lock: neighbor shared group allows overlap, excludes others", fn: testSharedNeighborLock },
  { name: "naver-lock: shared lease exposes its own owner", fn: testSharedLeaseOwner },
  { name: "naver-activity-log: classifies real write endpoints, not form pages", fn: testNaverActivityClassification },
  { name: "naver-activity-log: fills run trigger and job kind from context", fn: testNaverActivityContextFields },
  { name: "naver-protection: classifies session screens", fn: testNaverSessionScreen },
  { name: "naver-write-events: aligns KST history tables to the window", fn: testNaverWriteEvents },
  { name: "run-trigger: route is manual, account loop is schedule", fn: testRunTriggerEntryPoints },
  { name: "neighbor-job: lists recent runs with start/end/duration", fn: testListNeighborRuns },
  { name: "neighbor-job: halted or zero-result runs end as warn, shown as failed", fn: testNeighborRunOutcome },
  { name: "advisor-trends: absorbs screen responses and builds prompt/signals", fn: testAdvisorTrends },
  { name: "comments: not-accepted writes trip a 3-strike breaker", fn: testCommentNotAcceptedBreaker },
  { name: "neighbor-job: running entry exposes live success counter", fn: testRunningJobCounter },
  { name: "neighbor-job: randomized target plan and actual wait are exposed to progress UI", fn: testTargetPlanExposure },
  { name: "autopilot: lists runs with duration and stage counts", fn: testListAutopilotRuns },
  { name: "automation-schedule: skips the enable day only after the set time", fn: testScheduleEnableDaySkip },
  { name: "automation-schedule: syncs accepted neighbors after a 5,000-limit stop only", fn: testSyncAcceptedAfterLimit },
  { name: "neighbors: resolves full group to next numbered group", fn: testGroupOverflowResolution },
];

async function main() {
  const selectedTests = process.env.TEST_FILTER
    ? tests.filter((test) => test.name.includes(process.env.TEST_FILTER!))
    : tests;
  if (selectedTests.length === 0) {
    throw new Error(`실행할 테스트가 없습니다. TEST_FILTER=${JSON.stringify(process.env.TEST_FILTER ?? "")}`);
  }
  const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-test-"));
  process.env.NAVER_BLOG_DATA_DIR = path.join(testRoot, "data");
  // 필명·인사말은 환경변수에서 온다(blog-identity). 실제 블로그 필명을 픽스처에
  // 박아두면 저장소에 신원이 남으므로, 테스트는 자체 필명을 주입해 쓴다.
  process.env.NAVER_BLOG_NAME = "테스트블로거";
  process.env.NAVER_BLOG_GREETING = "안녕하세요.\n오늘도 건강한 하루를 이야기하는\n테스트블로거입니다.";
  try {
    let passed = 0;
    for (const test of selectedTests) {
      try {
        await test.fn();
        passed++;
        console.log(`✓ ${test.name}`);
      } catch (err) {
        console.error(`✗ ${test.name}`);
        throw err;
      }
    }
    console.log(`\n${passed}/${selectedTests.length} tests passed`);
  } finally {
    db().close();
    await fs.rm(testRoot, { recursive: true, force: true });
  }
}

async function testEmptyTestFilter() {
  const run = promisify(execFile);
  await assert.rejects(run(process.execPath, [
    path.join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), path.join(process.cwd(), "scripts/test.ts"),
  ], {
    env: { ...process.env, TEST_FILTER: "__no_test_matches_this_filter__" }, timeout: 30_000,
  }), (error: unknown) => {
    const failure = error as { code: number; stdout: string; stderr: string };
    assert.equal(failure.code, 1);
    assert.match(failure.stderr, /실행할 테스트가 없습니다/);
    assert.doesNotMatch(failure.stdout, /0\/0 tests passed/);
    return true;
  });
}

const MIGRATION_TABLES = [
  "naver_activity_log",
  "naver_incidents",
  "topics",
  "drafts",
  "draft_body_images",
  "trend_cache",
  "publish_schedules",
  "settings",
  "operation_logs",
  "neighbor_comment_history",
  "search_comment_history",
  "neighbor_comment_attempt_history",
  "neighbor_request_history",
  "neighbor_like_history",
  "neighbor_routines",
  "post_metrics",
  "creator_advisor_snapshots",
  "creator_advisor_daily_metrics",
  "creator_advisor_referrer_domains",
  "creator_advisor_trend_keywords",
  "creator_advisor_article_metrics",
  "related_link_usage",
  "search_exposure_checks",
  "keyword_volume_cache",
  "content_entities",
  "topic_blueprints",
] as const;

const VERSION_2_COLUMNS: Record<string, string[]> = {
  content_entities: [
    "id", "entity_type", "canonical_name", "normalized_name", "aliases", "source", "first_seen_at", "last_seen_at",
  ],
  topic_blueprints: [
    "topic_id", "entity_id", "schema_version", "primary_query", "intent", "angle", "situation",
    "seasonal_context", "experience_archetype", "title_archetype", "intro_archetype", "structure_archetype",
    "fingerprint", "visual_plan", "created_at", "updated_at",
  ],
};

const HISTORICAL_COLUMNS: Record<string, string[]> = {
  neighbor_comment_history: ["post_log_no"],
  drafts: ["quality_report", "title_candidates"],
  topics: [
    "topic_source",
    "topic_intent",
    "topic_cluster",
    "topic_strategy",
    "suggestion_score",
    "suggestion_reason",
    "competition_score",
    "competition_summary",
  ],
  publish_schedules: ["related_added_at"],
};

async function testMigrationFreshDatabase() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-migration-"));
  const databasePath = path.join(root, "fresh.db");
  const conn = new Database(databasePath);
  try {
    conn.pragma("foreign_keys = ON");
    const recordedVersions: number[] = [];
    migrateDatabase(conn, { beforeRecordVersion: (version) => recordedVersions.push(version) });

    const versions = conn.prepare("SELECT version, name FROM schema_migrations ORDER BY version").all();
    assert.deepEqual(recordedVersions, [1, 2, 3, 4, 5, 6, 7]);
    assert.deepEqual(versions, [
      { version: 1, name: "baseline" },
      { version: 2, name: "content-blueprints" },
      { version: 3, name: "draft-generation-choices" },
      { version: 4, name: "naver-activity-and-incidents" },
      { version: 5, name: "naver-activity-trigger" },
      { version: 6, name: "naver-activity-reclassify" },
      { version: 7, name: "naver-activity-like-lookup" },
    ]);
    const tables = conn
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    assert.equal(tables.length, MIGRATION_TABLES.length + 1);
    assert.deepEqual(
      new Set(tables.map((row) => row.name)),
      new Set([...MIGRATION_TABLES, "schema_migrations"])
    );
    assertHistoricalColumns(conn);
    assert.ok(tableColumnsForTest(conn, "drafts").includes("generation_choices"));

    const indexes = conn
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'idx_%'")
      .all() as { name: string }[];
    assert.equal(indexes.length, 20);
    const setting = conn.prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'").get() as { value: string };
    assert.equal(setting.value, "3");
    assert.ok(tables.some((row) => row.name === "search_exposure_checks"));
    assert.ok(tables.some((row) => row.name === "keyword_volume_cache"));
  } finally {
    conn.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

function testMigrationVersion3Schema() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category) VALUES ('choices', 'test')").run().lastInsertRowid);
    const insert = conn.prepare("INSERT INTO drafts (topic_id, generation_choices) VALUES (?, ?)");

    insert.run(topicId, '{"title":"selected"}');
    insert.run(topicId, null);
    for (const invalid of ["[]", '"text"', "not-json"]) {
      assert.throws(() => insert.run(topicId, invalid), /CHECK constraint failed|malformed JSON/);
    }
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Schema() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);

    for (const [table, expected] of Object.entries(VERSION_2_COLUMNS)) {
      assert.deepEqual(tableColumnsForTest(conn, table), expected);
    }
    for (const [table, name, columns] of [
      ["content_entities", "idx_content_entities_last_seen", ["last_seen_at"]],
      ["topic_blueprints", "idx_topic_blueprints_entity", ["entity_id"]],
      ["topic_blueprints", "idx_topic_blueprints_fingerprint", ["fingerprint"]],
    ] as const) {
      const index = (conn.prepare(`PRAGMA index_list("${table}")`).all() as { name: string; unique: number }[])
        .find((row) => row.name === name);
      assert.ok(index);
      assert.equal(index.unique, 0);
      assert.deepEqual(
        (conn.prepare(`PRAGMA index_info("${name}")`).all() as { name: string }[]).map((row) => row.name),
        columns
      );
    }

    assert.throws(
      () => conn.prepare("INSERT INTO content_entities (entity_type, canonical_name, normalized_name, aliases) VALUES (?, ?, ?, ?)")
        .run("food", "Apple", "apple", "{}"),
      /CHECK constraint failed/
    );
    assert.throws(
      () => conn.prepare("INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('', 'Apple', 'apple')").run(),
      /CHECK constraint failed/
    );
    const entityId = Number(conn.prepare(
      "INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('food', 'Apple', 'apple')"
    ).run().lastInsertRowid);
    const topicId = Number(conn.prepare("INSERT INTO topics (title, category) VALUES ('json checks', 'test')").run().lastInsertRowid);
    insertBlueprintFixture(conn, topicId, entityId, "json-check-fingerprint");
    for (const [column, value] of [
      ["situation", "[]"],
      ["seasonal_context", "not-json"],
      ["visual_plan", "1"],
      ["structure_archetype", "[]"],
    ] as const) {
      assert.throws(
        () => conn.prepare(`UPDATE topic_blueprints SET ${column} = ? WHERE topic_id = ?`).run(value, topicId),
        /CHECK constraint failed|malformed JSON/
      );
    }
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Relationships() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const entityId = Number(conn.prepare(
      "INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('food', 'Apple', 'apple')"
    ).run().lastInsertRowid);
    assert.throws(
      () => conn.prepare(
        "INSERT INTO content_entities (entity_type, canonical_name, normalized_name) VALUES ('food', 'Other Apple', 'apple')"
      ).run(),
      /UNIQUE constraint failed/
    );

    const insertTopic = conn.prepare("INSERT INTO topics (title, category) VALUES (?, 'test')");
    const topicIds = ["one", "two", "three", "four"].map((title) => Number(insertTopic.run(title).lastInsertRowid));
    insertBlueprintFixture(conn, topicIds[0], entityId, "same-fingerprint");
    insertBlueprintFixture(conn, topicIds[1], entityId, "same-fingerprint");
    insertBlueprintFixture(conn, topicIds[2], entityId, "other-fingerprint");
    insertBlueprintFixture(conn, topicIds[3], entityId, "fourth-fingerprint");
    assert.throws(() => insertBlueprintFixture(conn, topicIds[0], entityId, "duplicate-topic"), /UNIQUE constraint failed/);
    assert.throws(() => conn.prepare("DELETE FROM content_entities WHERE id = ?").run(entityId), /FOREIGN KEY constraint failed/);

    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicIds[0]);
    assert.equal(
      (conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints WHERE topic_id = ?").get(topicIds[0]) as { count: number }).count,
      0
    );
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicIds[1]);
    conn.prepare("DELETE FROM topics WHERE id IN (?, ?)").run(topicIds[2], topicIds[3]);
    conn.prepare("DELETE FROM content_entities WHERE id = ?").run(entityId);
  } finally {
    conn.close();
  }
}

function insertBlueprintFixture(
  conn: Database.Database,
  topicId: number,
  entityId: number,
  fingerprint: string
): void {
  conn.prepare(
    `INSERT INTO topic_blueprints (
       topic_id, entity_id, primary_query, intent, angle, situation, seasonal_context,
       experience_archetype, title_archetype, intro_archetype, structure_archetype,
       fingerprint, visual_plan
     ) VALUES (?, ?, 'test query', 'general', 'test angle', '{}', '{}',
       '첫시도', '질문해결형', '구체적장면', '{"id":"structure-1"}', ?, '{"representative":{}}')`
  ).run(topicId, entityId, fingerprint);
}

function testMigrationLegacyDatabase() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    conn.exec(`
      CREATE TABLE topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        keyword TEXT,
        category TEXT NOT NULL,
        difficulty INTEGER DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        sort_order INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        topic_id INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
        title TEXT,
        body_md TEXT,
        tags TEXT,
        meta_description TEXT,
        tistory_category TEXT,
        generated_at TEXT,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE publish_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        draft_id INTEGER NOT NULL UNIQUE REFERENCES drafts(id) ON DELETE CASCADE,
        scheduled_at TEXT NOT NULL,
        slot_kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        naver_post_url TEXT,
        error_message TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        submitted_at TEXT
      );
      CREATE TABLE neighbor_comment_history (
        blog_id TEXT PRIMARY KEY,
        post_url TEXT NOT NULL,
        post_published_at TEXT NOT NULL,
        comment_text TEXT,
        commented_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO topics (title, category) VALUES ('legacy topic', 'legacy category');
      INSERT INTO drafts (topic_id, title) VALUES (1, 'legacy draft');
      INSERT INTO settings (key, value) VALUES ('daily_publish_count', '7');
    `);

    migrateDatabase(conn);

    assertHistoricalColumns(conn);
    assert.equal((conn.prepare("SELECT title FROM topics WHERE id = 1").get() as { title: string }).title, "legacy topic");
    assert.equal((conn.prepare("SELECT title FROM drafts WHERE id = 1").get() as { title: string }).title, "legacy draft");
    assert.equal((conn.prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'").get() as { value: string }).value, "7");
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 3").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 4").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 5").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 6").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 7").get() as { count: number }).count, 1);
    assert.ok(tableColumnsForTest(conn, "naver_activity_log").includes("run_trigger"));
    assert.equal((conn.prepare("SELECT generation_choices FROM drafts WHERE id = 1").get() as { generation_choices: string | null }).generation_choices, null);
    assert.equal(tableExistsForTest(conn, "content_entities"), true);
    assert.equal(tableExistsForTest(conn, "topic_blueprints"), true);
    assert.equal(tableExistsForTest(conn, "naver_activity_log"), true);
    assert.equal(tableExistsForTest(conn, "naver_incidents"), true);
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Upgrade() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);
    conn.exec(`
      INSERT INTO topics (title, category) VALUES ('v2 topic', 'test');
      INSERT INTO drafts (topic_id, title) VALUES (1, 'v2 draft');
    `);

    migrateDatabase(conn);

    assert.equal((conn.prepare("SELECT title FROM topics WHERE id = 1").get() as { title: string }).title, "v2 topic");
    const draft = conn.prepare("SELECT title, generation_choices FROM drafts WHERE id = 1").get() as {
      title: string;
      generation_choices: string | null;
    };
    assert.deepEqual(draft, { title: "v2 draft", generation_choices: null });
    assert.deepEqual(
      conn.prepare("SELECT version FROM schema_migrations ORDER BY version").all(),
      [{ version: 1 }, { version: 2 }, { version: 3 }, { version: 4 }, { version: 5 }, { version: 6 }, { version: 7 }]
    );
  } finally {
    conn.close();
  }
}

function testMigrationIdempotence() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    migrateDatabase(conn);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 7);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM settings WHERE key = 'daily_publish_count'").get() as { count: number }).count, 1);
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Rollback() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);
    conn.exec(`
      DROP TABLE topic_blueprints;
      DROP TABLE content_entities;
      DELETE FROM schema_migrations WHERE version = 2;
    `);

    assert.throws(
      () => migrateDatabase(conn, {
        beforeRecordVersion: (version) => {
          if (version === 2) throw new Error("injected v2 failure");
        },
      }),
      /injected v2 failure/
    );
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1").get() as { count: number }).count, 1);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 2").get() as { count: number }).count, 0);
    assert.equal(tableExistsForTest(conn, "content_entities"), false);
    assert.equal(tableExistsForTest(conn, "topic_blueprints"), false);
    assert.equal(tableExistsForTest(conn, "topics"), true);
  } finally {
    conn.close();
  }
}

function testMigrationVersion3Rollback() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);

    assert.throws(
      () => migrateDatabase(conn, {
        beforeRecordVersion: (version) => {
          if (version === 3) throw new Error("injected v3 failure");
        },
      }),
      /injected v3 failure/
    );
    assert.deepEqual(
      conn.prepare("SELECT version FROM schema_migrations ORDER BY version").all(),
      [{ version: 1 }, { version: 2 }]
    );
    assert.equal(tableColumnsForTest(conn, "drafts").includes("generation_choices"), false);
  } finally {
    conn.close();
  }
}

function testMigrationRollback() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE topics (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        keyword TEXT,
        category TEXT NOT NULL,
        difficulty INTEGER DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'queued',
        sort_order INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO topics (title, category) VALUES ('keep me', 'legacy');
    `);
    assert.throws(
      () => migrateDatabase(conn, { beforeRecordVersion: () => { throw new Error("injected migration failure"); } }),
      /injected migration failure/
    );

    assert.equal(tableExistsForTest(conn, "schema_migrations"), false);
    assert.equal(tableExistsForTest(conn, "drafts"), false);
    assert.equal(tableColumnsForTest(conn, "topics").includes("topic_source"), false);
    assert.equal((conn.prepare("SELECT title FROM topics").get() as { title: string }).title, "keep me");
  } finally {
    conn.close();
  }
}

function testMigrationFutureVersion() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO schema_migrations (version, name) VALUES (8, 'future');
    `);
    assert.throws(() => migrateDatabase(conn), /미래 데이터베이스 버전.*7/);
    assert.equal(tableExistsForTest(conn, "topics"), false);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 1);
  } finally {
    conn.close();
  }
}

function testMigrationVersionGap() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO schema_migrations (version, name) VALUES (1, 'baseline');
      INSERT INTO schema_migrations (version, name) VALUES (3, 'draft-generation-choices');
    `);
    assert.throws(() => migrateDatabase(conn), /버전 간격.*version 3.*version 2/);
    assert.equal(tableExistsForTest(conn, "topics"), false);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get() as { count: number }).count, 2);
  } finally {
    conn.close();
  }
}

function testMigrationSchemaContract() {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    conn.exec("DROP INDEX idx_topics_status; CREATE INDEX idx_topics_status ON topics(title)");
    assert.throws(() => migrateDatabase(conn), /idx_topics_status 인덱스 컬럼 불일치/);
    conn.exec("DROP INDEX idx_topics_status; CREATE UNIQUE INDEX idx_topics_status ON topics(status)");
    assert.throws(() => migrateDatabase(conn), /idx_topics_status UNIQUE 속성 불일치/);
    assert.equal(
      (conn.prepare("SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 1").get() as { count: number }).count,
      1
    );
  } finally {
    conn.close();
  }
}

function testMigrationVersion2Contracts() {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    conn.pragma("foreign_keys = OFF");
    conn.exec(`
      DROP TABLE topic_blueprints;
      CREATE TABLE topic_blueprints (
        topic_id INTEGER PRIMARY KEY REFERENCES topics(id) ON DELETE CASCADE,
        entity_id INTEGER REFERENCES content_entities(id) ON DELETE RESTRICT,
        schema_version INTEGER,
        primary_query TEXT,
        intent TEXT,
        angle TEXT,
        situation TEXT,
        seasonal_context TEXT,
        experience_archetype TEXT,
        title_archetype TEXT,
        intro_archetype TEXT,
        structure_archetype TEXT,
        fingerprint TEXT,
        visual_plan TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX idx_topic_blueprints_entity ON topic_blueprints(entity_id);
      CREATE INDEX idx_topic_blueprints_fingerprint ON topic_blueprints(fingerprint);
    `);
    conn.pragma("foreign_keys = ON");
    assert.throws(() => migrateDatabase(conn), /topic_blueprints\.entity_id NOT NULL 계약 누락|entity_id integer not null/);
  } finally {
    conn.close();
  }
}

function testMigrationVersion3Contract() {
  const conn = new Database(":memory:");
  try {
    migrateDatabase(conn);
    downgradeTestDatabaseToVersion2(conn);
    conn.exec(`
      ALTER TABLE drafts ADD COLUMN generation_choices TEXT CHECK (
        generation_choices IS NULL OR (
          json_valid(generation_choices) AND json_type(generation_choices) = 'array'
        )
      );
      INSERT INTO schema_migrations (version, name) VALUES (3, 'draft-generation-choices');
    `);

    assert.throws(() => migrateDatabase(conn), /drafts CHECK 계약 누락.*generation_choices/);
  } finally {
    conn.close();
  }
}

// 예전 접촉 로그: write는 폼 화면 로드였고 진짜 쓰기는 api로 묻혀 있었다 — v6이 url로 다시 나눈다.
function testMigrationActivityReclassify() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    conn.exec(`DELETE FROM schema_migrations WHERE version IN (6, 7)`);
    const insert = conn.prepare(
      "INSERT INTO naver_activity_log (module, kind, method, host, path, url) VALUES ('m', ?, ?, ?, ?, ?)"
    );
    const rows: [string, string, string][] = [
      ["write", "GET", "https://m.blog.naver.com/BuddyAddForm.naver?blogId=someblog"],
      ["write", "GET", "https://m.blog.naver.com/rego/BuddyAddFormAsync.naver?blogId=someblog"],
      ["api", "POST", "https://apis.naver.com/commentBox/cbox/web_naver_create_json.json?ticket=blog"],
      ["api", "OPTIONS", "https://apis.naver.com/commentBox/cbox/web_naver_create_json.json?ticket=blog"],
      ["api", "POST", "https://m.blog.naver.com/rego/BothBuddyInviteCompleteAsync.naver"],
      ["doc", "POST", "https://blog.naver.com/RabbitWrite.naver"],
      ["api", "GET", "https://m.blog.naver.com/api/blogs/someblog/post-list"],
    ];
    for (const [kind, method, url] of rows) {
      const u = new URL(url);
      insert.run(kind, method, u.host, `${u.host}${u.pathname}`, url);
    }
    migrateDatabase(conn);
    const kinds = (conn.prepare("SELECT kind FROM naver_activity_log ORDER BY id").all() as { kind: string }[]).map((r) => r.kind);
    assert.deepEqual(kinds, ["doc", "api", "write", "api", "write", "write", "api"]);
  } finally {
    conn.close();
  }
}

function testMigrationActivityLikeLookup() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    conn.exec(`DELETE FROM schema_migrations WHERE version = 7`);
    const insert = conn.prepare(
      "INSERT INTO naver_activity_log (module, kind, method, host, path, url) VALUES ('m', 'write', ?, ?, ?, ?)"
    );
    for (const [method, url] of [
      ["GET", "https://apis.naver.com/blogserver/like/v1/search/contents?q=BLOG%5Bx_1%5D"],
      ["POST", "https://apis.naver.com/blogserver/like/v1/services/BLOG/contents/abc"],
      ["POST", "https://apis.naver.com/commentBox/cbox/web_naver_create_json.json?ticket=blog"],
    ]) {
      const u = new URL(url);
      insert.run(method, u.host, `${u.host}${u.pathname}`, url);
    }
    migrateDatabase(conn);
    const kinds = (conn.prepare("SELECT kind FROM naver_activity_log ORDER BY id").all() as { kind: string }[]).map((r) => r.kind);
    assert.deepEqual(kinds, ["api", "write", "write"]);
  } finally {
    conn.close();
  }
}

function downgradeTestDatabaseToVersion2(conn: Database.Database): void {
  conn.exec(`
    ALTER TABLE drafts DROP COLUMN generation_choices;
    DROP TABLE IF EXISTS naver_activity_log;
    DROP TABLE IF EXISTS naver_incidents;
    DELETE FROM schema_migrations WHERE version IN (3, 4, 5, 6, 7);
  `);
}

function assertHistoricalColumns(conn: Database.Database): void {
  for (const [table, columns] of Object.entries(HISTORICAL_COLUMNS)) {
    const actual = tableColumnsForTest(conn, table);
    for (const column of columns) assert.ok(actual.includes(column), `${table}.${column} must exist`);
  }
}

function tableColumnsForTest(conn: Database.Database, table: string): string[] {
  return (conn.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((row) => row.name);
}

function tableExistsForTest(conn: Database.Database, table: string): boolean {
  return conn.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) != null;
}

function testSchedulerSlots() {
  const day = new Date(2026, 0, 1, 0, 0, 0, 0);
  const early = new Date(2026, 0, 1, 6, 0, 0, 0);
  const all = __testPickSlotsForDay(day, early, 3, [], 3);
  assert.equal(all.length, 3);
  for (const slot of all) {
    const d = slot.scheduledAt;
    assert.equal(d.getMinutes() % 10, 0);
    assert.ok(d.getHours() * 60 + d.getMinutes() >= 6 * 60 + 30 && d.getHours() < 22);
  }

  const afternoon = new Date(2026, 0, 1, 13, 0, 0, 0);
  const remaining = __testPickSlotsForDay(day, afternoon, 3, [], 3);
  assert.equal(remaining.length, 1);
  assert.ok(remaining[0].scheduledAt.getHours() >= 16);
}

// 2026-11-04 배분(출근 > 점심 > 저녁 > 낮): 6건 = 출근2·점심2·저녁1·낮1, 8건 = 출근3·점심2·저녁2·낮1,
// 10건 = 출근3·점심2·저녁3·낮2. 두 글 사이는 항상 40분 이상이고 건수가 빠지지 않아야 한다.
function testSchedulerSixPerDay() {
  const day = new Date(2026, 0, 2, 0, 0, 0, 0);
  const early = new Date(2026, 0, 1, 6, 0, 0, 0);
  const inWindow = (m: number, from: number, to: number) => m >= from && m < to;
  const cases: [number, number[]][] = [[6, [2, 2, 1, 1]], [8, [3, 2, 1, 2]], [10, [3, 2, 2, 3]]];
  for (const [count, [commute, lunch, afternoon, evening]] of cases) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const slots = __testPickSlotsForDay(day, early, count, [], count);
      assert.equal(slots.length, count);
      const minutes = slots.map((s) => s.scheduledAt.getHours() * 60 + s.scheduledAt.getMinutes());
      for (let i = 1; i < minutes.length; i++) {
        assert.ok(minutes[i] - minutes[i - 1] >= 40, `간격 ${minutes[i] - minutes[i - 1]}분: ${minutes.join(",")}`);
      }
      assert.equal(minutes.filter((m) => inWindow(m, 6 * 60 + 30, 9 * 60 + 30)).length, commute, `${count}건 출근`);
      assert.equal(minutes.filter((m) => inWindow(m, 11 * 60, 13 * 60)).length, lunch, `${count}건 점심`);
      assert.equal(minutes.filter((m) => inWindow(m, 14 * 60, 17 * 60)).length, afternoon, `${count}건 낮`);
      assert.equal(minutes.filter((m) => inWindow(m, 18 * 60, 22 * 60)).length, evening, `${count}건 저녁`);
    }
  }
}

// 기존 예약이 늦은 시간에 몰려 있으면 남은 건은 비어 있는 앞 시간대로 가야 한다.
// 2026-09-10 회귀: 개수만 세어 앞 구간을 버리는 바람에 6건이 14:50~20:20에 겹쳐 쌓였다.
function testSchedulerRespectsExistingTimes() {
  const day = new Date(2026, 0, 2, 0, 0, 0, 0);
  const early = new Date(2026, 0, 1, 6, 0, 0, 0);
  const existing = [16 * 60 + 10, 19 * 60 + 20, 19 * 60 + 50]; // 16:10, 19:20, 19:50
  for (let attempt = 0; attempt < 30; attempt++) {
    const slots = __testPickSlotsForDay(day, early, 6, existing, 3);
    const minutes = slots.map((s) => s.scheduledAt.getHours() * 60 + s.scheduledAt.getMinutes());
    assert.ok(minutes.length >= 2, `채운 슬롯 ${minutes.length}개`);
    // 오전 창(06:30~09:30)이 비어 있으니 반드시 거기부터 채운다.
    assert.ok(minutes.some((m) => m < 12 * 60), `오전 배치 없음: ${minutes.join(",")}`);
    for (const m of minutes) {
      for (const e of existing) {
        assert.ok(Math.abs(m - e) >= 40, `기존 ${e}분과 ${m}분이 ${Math.abs(m - e)}분 간격`);
      }
    }
  }
}

// 2026-10-06: 계정마다 따로 고르다 11일간 6번 두 계정이 같은 분에 발행됐다.
// 다른 계정 예약에서 30분 이상 떨어진 자리가 있으면 거기로, 없으면 가장 먼 자리로 — 건수는 그대로.
function testSchedulerAvoidsOtherAccounts() {
  const day = new Date(2026, 0, 2, 0, 0, 0, 0);
  const early = new Date(2026, 0, 1, 6, 0, 0, 0);
  const others = [7 * 60 + 40, 8 * 60 + 10, 11 * 60 + 30, 15 * 60 + 20, 19 * 60, 20 * 60 + 20];
  for (let attempt = 0; attempt < 30; attempt++) {
    const slots = __testPickSlotsForDay(day, early, 6, [], 6, others);
    assert.equal(slots.length, 6);
    for (const slot of slots) {
      const m = slot.scheduledAt.getHours() * 60 + slot.scheduledAt.getMinutes();
      const nearest = Math.min(...others.map((o) => Math.abs(m - o)));
      assert.ok(nearest >= 30, `다른 계정 예약과 ${nearest}분 간격: ${m}`);
    }
  }

  // 창 전체가 다른 계정 예약으로 덮여도 슬롯을 버리지 않고, 같은 분은 피한다.
  const crowded = Array.from({ length: 16 }, (_, i) => 7 * 60 + i * 10); // 07:00~09:30 10분마다
  for (let attempt = 0; attempt < 30; attempt++) {
    const slots = __testPickSlotsForDay(day, early, 6, [], 6, crowded);
    assert.equal(slots.length, 6);
  }
  // 출근 앞 구간(06:30~08:00)에서 다른 계정과 안 겹치는 자리는 07:50 하나 — 반드시 그 자리를 쓴다.
  const sparse = [6 * 60 + 30, 6 * 60 + 40, 6 * 60 + 50, 7 * 60, 7 * 60 + 10, 7 * 60 + 20, 7 * 60 + 30, 7 * 60 + 40, 8 * 60, 8 * 60 + 10];
  for (let attempt = 0; attempt < 30; attempt++) {
    const minutes = __testPickSlotsForDay(day, early, 6, [], 6, sparse)
      .map((s) => s.scheduledAt.getHours() * 60 + s.scheduledAt.getMinutes());
    assert.ok(minutes.includes(7 * 60 + 50), `빈 자리를 못 씀: ${minutes.join(",")}`);
  }
}

function testSchedulerCategoryPerDay() {
  // '새 글 준비'는 카테고리 순서대로 초안을 만든다 — 몸3·가이드3·마음1·꿈1·부모3·리빙3 = 14건.
  const blocks: [string, number][] = [["몸", 3], ["가이드", 3], ["마음", 1], ["꿈", 1], ["부모", 3], ["리빙", 3]];
  const drafts = blocks.flatMap(([category, n]) => Array.from({ length: n }, () => category))
    .map((category, i) => ({ draft_id: i + 1, topic_id: i + 1, category }));
  const slots = Array.from({ length: 15 }, (_, i) => ({
    scheduledAt: new Date(2026, 0, 2 + Math.floor(i / 3), 8 + (i % 3) * 5, 0, 0, 0),
    slotKind: "morning" as const,
  }));
  const check = (initial: Map<string, Set<string>>) => {
    const ordered = __testOrderDraftsForCategoryDiversity(drafts, slots, initial);
    assert.equal(ordered.length, 14);
    const byDay = new Map<number, string[]>();
    ordered.forEach((draft, i) => {
      const day = slots[i].scheduledAt.getDate();
      byDay.set(day, [...(byDay.get(day) ?? []), draft.category]);
    });
    for (const [day, categories] of byDay) {
      const all = [...(initial.get(`2026-01-${String(day).padStart(2, "0")}`) ?? []), ...categories];
      assert.equal(new Set(all).size, all.length, `${day}일 카테고리 겹침: ${all.join(",")}`);
    }
    // 같은 카테고리 안에서는 오래된 초안이 먼저 나간다.
    for (const [category] of blocks) {
      const ids = ordered.filter((draft) => draft.category === category).map((draft) => draft.draft_id);
      assert.deepEqual(ids, [...ids].sort((a, b) => a - b), category);
    }
    return byDay;
  };
  check(new Map());
  // 첫날에 이미 리빙 예약이 있으면 그날은 리빙을 피한다.
  check(new Map([["2026-01-02", new Set(["리빙"])]]));
}

function testMarkdownBlocks() {
  const md = [
    "안녕하세요.",
    "",
    "## 첫 번째 소제목",
    "본문입니다.",
    "",
    "## 마무리",
    "정리합니다.",
  ].join("\n");

  const headings = extractBodyHeadings(md);
  assert.equal(headings.length, 2);
  assert.equal(headings[0].sectionIndex, 0);
  assert.equal(headings[1].isClosing, true);
  const closingOnlyLast = extractBodyHeadings("## 정리 전에 확인할 것\n내용\n\n## 마무리\n끝");
  assert.equal(closingOnlyLast[0].isClosing, false);
  assert.equal(closingOnlyLast[1].isClosing, true);

  const blocks = splitBodyByHeadings(md);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].sectionIndex, -1);
  assert.equal(blocks[1].sectionIndex, 0);
  assert.equal(blocks[2].sectionIndex, 1);
}

function testMarkdownHtml() {
  const html = mdToHtml([
    "> 핵심 요약입니다.",
    "",
    "## 중요한 소제목",
    "첫 문장입니다. **두 번째 문장입니다. **",
  ].join("\n"));

  assert.match(html, /blockquote/);
  assert.match(html, /border-left:5px solid #2f8f5b/);
  assert.match(html, /중요한 소제목/);
  assert.match(html, /첫 문장입니다/);
  assert.match(html, /<b style="font-weight:bold;">두 번째 문장입니다\.<\/b>/);
  assert.doesNotMatch(html, /\*\*/);
}

function testMarkdownNormalize() {
  const md = [
    "> 콘드로이친은 연골을 구성하는 성분입니다.",
    "> 효능과 부작용을 정리했습니다.",
    "",
    "안녕하세요.",
    "오늘도 건강한 하루를 이야기하는",
    "테스트블로거입니다.",
    "",
    "## 참외 효능",
    "수분이 약 90%로 거의 물에 가깝습니다.",
    "",
    ":::quote",
    "수분이 약 90%로 거의 물에 가깝습니다.",
    ":::",
    "",
    "**첫째, 수분 보충에 좋습니다. **",
  ].join("\n");
  const normalized = normalizeGeneratedMarkdown(md);
  assert.ok(normalized.startsWith("안녕하세요."));
  assert.doesNotMatch(normalized, /^>/m);
  assert.doesNotMatch(normalized, /:::quote/);
  assert.match(normalized, /\*\*첫째, 수분 보충에 좋습니다\.\*\*/);
}

function testThumbnailTitleLines() {
  assert.deepEqual(
    buildThumbnailTitleLines("참외 효능과 부작용, 설사까지 알아봐요"),
    ["참외 효능과", "부작용, 설사까지", "알아봐요"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("콘드로이친 효능과 복용시간, 관절 걱정되는 분들께"),
    ["콘드로이친 효능과", "복용시간, 관절", "걱정되는 분들께"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("여름 빨래건조대 고르는 법, 베란다 천장형 비교"),
    ["여름 빨래건조대", "고르는 법, 베란다", "천장형 비교"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("식기건조대 추천, 물빠짐 잘되는 제품 고르는 법"),
    ["식기건조대 추천,", "물빠짐 잘되는", "제품 고르는 법"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("건강보험 자격득실확인서 발급방법, 인터넷·주민센터 총정리"),
    ["건강보험 자격득실확인서", "발급방법, 인터넷", "주민센터 총정리"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("감자 효능과 보관방법, 싹 난 감자 먹어도 될까"),
    ["감자 효능과", "보관방법, 싹 난", "감자 먹어도 될까"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("은퇴 후 무기력, 허전함이 찾아올 때 마음 다스리는 법"),
    ["은퇴 후 무기력,", "허전함이 찾아올 때", "마음 다스리는 법"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("잠들기 전 생각이 멈추지 않을 때, 반추사고 끊는 법"),
    ["잠들기 전 생각이", "멈추지 않을 때,", "반추사고 끊는 법"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("식후 어지러움과 졸림, 혈당 스파이크 신호일 수 있어요"),
    ["식후 어지러움과", "졸림, 혈당 스파이크", "신호일 수 있어요"]
  );
  assert.deepEqual(
    buildThumbnailTitleLines("손가락 마디 통증 원인과 관리법"),
    ["손가락 마디", "통증 원인과", "관리법"]
  );
}

function testNaverTags() {
  assert.deepEqual(
    normalizeNaverTags(["갱년기 무기력", "갱년기 우울", "마음건강", "#중년 무기력", "마음건강"]),
    ["갱년기무기력", "갱년기우울", "마음건강", "중년무기력"]
  );
}

async function testBodyBlocks() {
  const draftId = 999999;
  const dir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "cover-test.jpg"), "cover");
  await fs.writeFile(path.join(dir, "body-0-test.jpg"), "body0");
  await fs.writeFile(path.join(dir, "body-1-test.jpg"), "body1");

  try {
    const payload: BodyImagesPayload = {
      generatedAt: new Date().toISOString(),
      images: [
        {
          sectionIndex: -1,
          heading: "대표 이미지",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/cover-test.jpg`,
          status: "done",
        },
        {
          sectionIndex: 0,
          heading: "첫 번째",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/body-0-test.jpg`,
          status: "done",
        },
        {
          sectionIndex: 1,
          heading: "두 번째",
          imageUrl: `/api/drafts/${draftId}/thumbnails/images/body-1-test.jpg`,
          status: "done",
        },
      ],
    };
    const md = [
      "> 요약 문장입니다.",
      "> 핵심을 먼저 보여줍니다.",
      "",
      "안녕하세요.",
      "오늘도 건강한 하루를 이야기하는",
      "테스트블로거입니다.",
      "",
      "## 첫 번째",
      "본문 1입니다.",
      "",
      "## 두 번째",
      "본문 2입니다.",
      "",
      "## 마무리",
      "마그네슘은 내 몸 상태에 맞게 고르는 게 중요합니다.",
      "정리합니다.",
    ].join("\n");

    const blocks = buildBodyBlocks(md, JSON.stringify(payload));
    assert.ok(blocks);
    // 첫 화면: 인사말 앞 문장 → 대표 이미지 → 인사말(스티커 없음) → 본문(2026-11-04).
    assert.equal(blocks.length, 6);
    assert.deepEqual(blocks[0].after?.map((x) => x.type), ["image"]);
    assert.match(blocks[0].html, /요약 문장입니다/);
    assert.doesNotMatch(blocks[0].html, /안녕하세요/);
    assert.match(blocks[1].html, /안녕하세요/);
    assert.match(blocks[1].html, /테스트블로거입니다/);
    assert.equal(blocks[1].after, undefined);
    assert.deepEqual(blocks[2].after?.map((x) => x.type), ["image"]);
    assert.deepEqual(blocks[3].after?.map((x) => x.type), ["image", "sticker"]);
    assert.deepEqual(blocks[4].after?.map((x) => x.type), ["sticker"]);
    assert.match(blocks[5].html, /정리합니다/);

    // 무거운 주제(요양·치매 등)는 스티커를 넣지 않는다.
    const solemn = buildBodyBlocks(md.replace("## 첫 번째", "## 치매 초기 증상"), JSON.stringify(payload));
    assert.ok(solemn?.every((block) => block.after?.every((insert) => insert.type !== "sticker") ?? true));

    // 체크리스트 섹션은 코드로 그린 카드가 그 자리 이미지를 대신한다.
    const withCard = buildBodyBlocks(md, JSON.stringify(payload), undefined, [], "card", { sectionIndex: 1, filePath: "/tmp/card.jpg" });
    assert.deepEqual(withCard?.[3].after?.map((x) => x.type === "image" ? x.filePath : x.type), ["/tmp/card.jpg", "sticker"]);

    const middleSummary = buildBodyBlocks([
      "안녕하세요.",
      "오늘도 건강한 하루를 이야기하는",
      "테스트블로거입니다.",
      "",
      "## 정리 전에 확인할 것",
      "본문입니다.",
      "",
      "## 마무리",
      "끝입니다.",
    ].join("\n"), JSON.stringify(payload));
    assert.ok(middleSummary?.some((block) => block.after?.some((insert) => insert.type === "image" && insert.filePath.endsWith("body-0-test.jpg"))));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testPublisherImageContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/naver-publisher.ts"), "utf8");
  assert.doesNotMatch(source, /triggerImageUpload\(page, ins\.filePath, onStep, imageStep\)\.catch/);
  assert.match(source, /afterCount <= beforeCount/);
  assert.match(source, /이미지 삽입 확인 실패/);
}

async function testPublishedPatchPreservesSchedule() {
  const conn = db();
  let topicId: number | null = null;
  try {
    const topic = conn
      .prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status, sort_order)
         VALUES (?, ?, ?, 1, 'scheduled', 999999)`
      )
      .run("테스트 발행 상태 변경", "테스트키워드", "생활건강::몸 건강정보");
    topicId = Number(topic.lastInsertRowid);

    const draft = conn
      .prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(topicId, "테스트 초안", "안녕하세요.", "테스트", "테스트 설명", "생활건강::몸 건강정보");
    const draftId = Number(draft.lastInsertRowid);
    const imageDir = dataPath("thumbnails", String(draftId));
    await fs.mkdir(imageDir, { recursive: true });
    await fs.writeFile(path.join(imageDir, "cover-test.jpg"), "cover");

    conn
      .prepare(
        `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, naver_post_url, submitted_at)
         VALUES (?, datetime('now'), 'morning', 'submitted_unverified', ?, datetime('now'))`
      )
      .run(draftId, "https://blog.naver.com/test-blog/9999999999");

    const res = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "published" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );

    assert.equal(res.status, 200);
    const schedule = conn
      .prepare("SELECT status, naver_post_url FROM publish_schedules WHERE draft_id = ?")
      .get(draftId) as { status: string; naver_post_url: string | null } | undefined;

    assert.ok(schedule);
    assert.equal(schedule.status, "submitted");
    assert.equal(schedule.naver_post_url, "https://blog.naver.com/test-blog/9999999999");
  } finally {
    if (topicId != null) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testReservationMutationSafety() {
  const conn = db();
  for (const status of ["pending", "processing", "submitted", "submitted_unverified", "failed"] as const) {
    for (const action of ["revert", "archive", "delete"] as const) {
      const topicId = Number(conn.prepare(
        "INSERT INTO topics (title, category, status) VALUES ('reservation safety', '생활건강::몸 건강정보', 'scheduled')"
      ).run().lastInsertRowid);
      try {
        const draftId = Number(conn.prepare(
          "INSERT INTO drafts (topic_id, title, body_md) VALUES (?, 'draft', 'body')"
        ).run(topicId).lastInsertRowid);
        conn.prepare(
          `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, naver_post_url, submitted_at)
           VALUES (?, '2099-01-01T01:00:00.000Z', 'morning', ?, ?, ?)`
        ).run(draftId, status, "https://blog.naver.com/test-blog/123", "2026-09-10T00:00:00.000Z");
        const scheduleBefore = conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(draftId);
        const context = { params: Promise.resolve({ id: String(topicId) }) };
        const nextStatus = action === "archive" ? "archived" : "review_done";
        const response = action === "delete"
          ? await deleteTopic(new Request(`http://localhost/api/topics/${topicId}`, { method: "DELETE" }), context)
          : await patchTopic(new Request(`http://localhost/api/topics/${topicId}`, {
            method: "PATCH", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: nextStatus, title: "changed" }),
          }), context);
        const unsent = status === "pending" || status === "failed";
        const allowed = unsent || (action === "archive" && status !== "processing");
        assert.equal(response.status, allowed ? 200 : 409, `${status}: ${action}`);
        const topic = conn.prepare("SELECT title, status FROM topics WHERE id = ?").get(topicId) as
          { title: string; status: string } | undefined;
        const schedule = conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(draftId);
        if (!allowed) {
          assert.deepEqual(topic, { title: "reservation safety", status: "scheduled" });
          assert.deepEqual(schedule, scheduleBefore);
          assert.ok((await response.json()).error);
        } else if (action === "delete") {
          assert.equal(topic, undefined);
          assert.equal(schedule, undefined);
          assert.equal(conn.prepare("SELECT id FROM drafts WHERE id = ?").get(draftId), undefined);
        } else {
          assert.equal(topic?.status, nextStatus);
          assert.deepEqual(schedule, unsent ? undefined : scheduleBefore);
          if (!unsent) {
            const requeue = await patchTopic(new Request(`http://localhost/api/topics/${topicId}`, {
              method: "PATCH", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ status: "queued" }),
            }), context);
            assert.equal(requeue.status, 409, "archiving must not enable duplicate generation");
            const deletion = await deleteTopic(new Request(`http://localhost/api/topics/${topicId}`, { method: "DELETE" }), context);
            assert.equal(deletion.status, 409);
            assert.deepEqual(conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(draftId), scheduleBefore);
          }
        }
      } finally {
        conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
      }
    }
  }
}

function scheduleFixture(topicStatus: string, schedule: { status: string; scheduledAt: string; url?: string | null }) {
  const conn = db();
  const topicId = Number(conn.prepare(
    "INSERT INTO topics (title, category, status) VALUES ('예약 정리 테스트', '생활건강::몸 건강정보', ?)"
  ).run(topicStatus).lastInsertRowid);
  const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, ?, '본문 보존')").run(topicId, `예약 정리 ${topicId}`).lastInsertRowid);
  const scheduleId = Number(conn.prepare(
    "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, naver_post_url, error_message) VALUES (?, ?, 'morning', ?, ?, '결과 미확인')"
  ).run(draftId, schedule.scheduledAt, schedule.status, schedule.url ?? null).lastInsertRowid);
  return { topicId, draftId, scheduleId };
}

async function testFailedScheduleDoesNotLock() {
  const conn = db();
  const { topicId, draftId } = scheduleFixture("review_done", { status: "failed", scheduledAt: "2099-01-01T01:00:00Z" });
  try {
    const row = listTopics().find((topic) => topic.id === topicId) as TopicRow;
    assert.equal(row.schedule_status, "failed", "failures stay visible until the topic is scheduled again");
    assert.equal(row.reservation_block_reason, null, "a failure before the final button never reached Naver");
    assert.equal(buildDashboardStats([row]).find((stat) => stat.label === "등록 실패·확인 중")?.value, 1);
    const now = new Date("2098-12-01T00:00:00.000Z");
    assert.ok(previewSchedules(now).scheduled.some((item) => item.topic_id === topicId));
    planAndPersistSchedules(now);
    assert.deepEqual(conn.prepare("SELECT status FROM publish_schedules WHERE draft_id = ?").all(draftId), [{ status: "pending" }]);
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "scheduled" });
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testReconcileUnverifiedSchedules() {
  const conn = db();
  const nowMs = Date.parse("2099-03-01T12:00:00.000Z");
  const slot = "2099-03-01T08:00:00.000Z";
  const slotMs = Date.parse(slot);
  const withUrl = scheduleFixture("published", { status: "submitted_unverified", scheduledAt: slot, url: "https://blog.naver.com/fixture/224000000001" });
  const renamed = scheduleFixture("scheduled", { status: "submitted_unverified", scheduledAt: "2099-03-01T06:00:00.000Z" });
  const missing = scheduleFixture("scheduled", { status: "submitted_unverified", scheduledAt: slot });
  const recent = scheduleFixture("scheduled", { status: "submitted_unverified", scheduledAt: "2099-03-01T11:00:00.000Z" });
  const ids = [withUrl, renamed, missing, recent];
  const logStart = (conn.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM operation_logs").get() as { id: number }).id;
  const status = (scheduleId: number) => (conn.prepare("SELECT status FROM publish_schedules WHERE id = ?").get(scheduleId) as { status: string } | undefined)?.status;
  const settle = (posts: { logNo: string; title: string; addDate: number | null }[]) => settleOverdueUnverified({
    posts, titled: new Set(posts.map((post) => post.title)), normalize: (title) => title, blogId: "fixture", nowMs,
  });
  const older = { logNo: "224000000000", title: "예전 글", addDate: slotMs - 86_400_000 };
  try {
    // 목록이 예약 시각 이전 글까지 내려오지 못했으면(중간에 끊김) '없음'을 믿지 않는다.
    assert.deepEqual(settle([{ logNo: "224000000009", title: "최신 글", addDate: nowMs }]), { confirmed: 1, released: 0 });
    assert.equal(status(withUrl.scheduleId), "submitted", "a known post URL is enough to confirm");
    assert.equal(status(missing.scheduleId), "submitted_unverified");
    // 같은 시각에 후보가 둘이면 고르지 않는다.
    const twins = [{ logNo: "224000000003", title: "a", addDate: slotMs }, { logNo: "224000000004", title: "b", addDate: slotMs + 60_000 }];
    assert.deepEqual(settle(twins), { confirmed: 0, released: 0 });
    assert.equal(status(missing.scheduleId), "submitted_unverified");

    const renamedPost = { logNo: "224000000002", title: "[제재] 다른 제목", addDate: Date.parse("2099-03-01T06:00:00.000Z") };
    assert.deepEqual(settle([renamedPost, older]), { confirmed: 1, released: 1 });
    assert.deepEqual(conn.prepare("SELECT status, naver_post_url FROM publish_schedules WHERE id = ?").get(renamed.scheduleId),
      { status: "submitted", naver_post_url: "https://blog.naver.com/fixture/224000000002" }, "a post at the reserved time is ours even if renamed");
    assert.equal(status(missing.scheduleId), undefined, "a post missing from the list two hours later was never registered");
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(missing.topicId), { status: "review_done" });
    assert.equal(status(recent.scheduleId), "submitted_unverified", "posts inside the grace window wait");
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(recent.topicId), { status: "scheduled" });
    const release = conn.prepare("SELECT detail FROM operation_logs WHERE id > ? AND topic_id = ?").get(logStart, missing.topicId) as { detail: string };
    assert.equal(JSON.parse(release.detail).action, "auto-release");
    assert.equal(topicScheduleBlockReason("scheduled", ["submitted_unverified"], "delete")?.includes("자동으로 정리"), true);
  } finally {
    conn.prepare("DELETE FROM operation_logs WHERE id > ?").run(logStart);
    for (const { topicId } of ids) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testReservationHistorySafety() {
  const conn = db();
  const topicId = Number(conn.prepare(
    "INSERT INTO topics (title, category, status) VALUES ('history safety', '생활건강::몸 건강정보', 'published')"
  ).run().lastInsertRowid);
  const context = { params: Promise.resolve({ id: String(topicId) }) };
  const patch = (status: string) => patchTopic(new Request(`http://localhost/api/topics/${topicId}`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status }),
  }), context);
  const remove = () => deleteTopic(new Request(`http://localhost/api/topics/${topicId}`, { method: "DELETE" }), context);
  try {
    assert.equal((await remove()).status, 409, "published topic without history must not be deleted");
    assert.equal((await patch("archived")).status, 409, "missing history must not be bypassed through archive");
    conn.prepare("UPDATE topics SET status = 'scheduled' WHERE id = ?").run(topicId);
    assert.equal((await patch("review_done")).status, 409);
    assert.equal((await remove()).status, 409);
    const unsentDraftId = Number(conn.prepare("INSERT INTO drafts (topic_id) VALUES (?)").run(topicId).lastInsertRowid);
    conn.prepare(
      "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, '2099-01-01', 'morning', 'pending')"
    ).run(unsentDraftId);
    assert.equal((await patch("published")).status, 200);
    assert.equal((await patch("archived")).status, 409, "published + pending must not lose its protection through archive");
    conn.prepare("DELETE FROM drafts WHERE id = ?").run(unsentDraftId);
    conn.prepare("UPDATE topics SET status = 'scheduled' WHERE id = ?").run(topicId);
    for (const status of ["submitted_unverified", "pending"]) {
      const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title) VALUES (?, 'draft')").run(topicId).lastInsertRowid);
      conn.prepare(
        "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, '2099-01-01', 'morning', ?)"
      ).run(draftId, status);
    }
    assert.equal((await patch("review_done")).status, 409, "older submitted drafts must also block reverting");
    assert.equal((await remove()).status, 409);
    conn.prepare("UPDATE topics SET status = 'published' WHERE id = ?").run(topicId);
    assert.equal((await patch("archived")).status, 200);
    const statuses = conn.prepare(
      "SELECT ps.status FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ?"
    ).all(topicId);
    assert.deepEqual(statuses, [{ status: "submitted_unverified" }], "archive drops only unsent slots");
    assert.equal((await patch("queued")).status, 409);
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
  for (const id of ["0", "-1", "bad"]) {
    assert.equal((await deleteTopic(new Request("http://localhost/api/topics/test", { method: "DELETE" }), {
      params: Promise.resolve({ id }),
    })).status, 400);
  }
  assert.equal((await remove()).status, 404);
}

async function testReservationCancellationRollback() {
  const conn = db();
  const topicId = Number(conn.prepare(
    "INSERT INTO topics (title, category, status) VALUES ('rollback safety', '생활건강::몸 건강정보', 'scheduled')"
  ).run().lastInsertRowid);
  try {
    const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id) VALUES (?)").run(topicId).lastInsertRowid);
    conn.prepare(
      "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, '2099-01-01', 'morning', 'pending')"
    ).run(draftId);
    conn.exec(`CREATE TEMP TRIGGER test_block_schedule_delete BEFORE DELETE ON publish_schedules
      BEGIN SELECT RAISE(ABORT, 'test schedule removal failure'); END`);
    await assert.rejects(patchTopic(new Request(`http://localhost/api/topics/${topicId}`, {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "review_done" }),
    }), { params: Promise.resolve({ id: String(topicId) }) }), /test schedule removal failure/);
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "scheduled" });
    assert.deepEqual(conn.prepare("SELECT status FROM publish_schedules WHERE draft_id = ?").get(draftId), { status: "pending" });
  } finally {
    conn.exec("DROP TRIGGER IF EXISTS test_block_schedule_delete");
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testReservationScheduleSafety() {
  const conn = db();
  const topicIds: number[] = [];
  const protectedDrafts: number[] = [];
  let latestSafeDraftId = 0;
  let failedDraftId = 0;
  let retryDraftId = 0;
  try {
    for (const status of ["processing", "submitted", "submitted_unverified", "failed", "pending", null]) {
      const topicId = Number(conn.prepare(
        "INSERT INTO topics (title, category, status) VALUES ('schedule safety', '생활건강::몸 건강정보', 'review_done')"
      ).run().lastInsertRowid);
      topicIds.push(topicId);
      const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id) VALUES (?)").run(topicId).lastInsertRowid);
      if (status) {
        if (status !== "pending" && status !== "failed") protectedDrafts.push(draftId);
        if (status === "failed") failedDraftId = draftId;
        conn.prepare(
          "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, '2099-01-01', 'morning', ?)"
        ).run(draftId, status);
      }
      // Only the latest draft may be scheduled, but older submission history must still block it.
      const latestDraftId = Number(conn.prepare("INSERT INTO drafts (topic_id) VALUES (?)").run(topicId).lastInsertRowid);
      if (status === "pending") latestSafeDraftId = latestDraftId;
      if (status === "failed") retryDraftId = latestDraftId;
    }
    const before = protectedDrafts.map((id) => conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(id));
    const now = new Date("2098-12-01T00:00:00.000Z");
    const preview = previewSchedules(now);
    assert.equal(preview.scheduled.length, 3);
    assert.ok(preview.scheduled.some((item) => item.draft_id === latestSafeDraftId));
    assert.ok(preview.scheduled.some((item) => item.draft_id === retryDraftId), "a failure before the final button is retried");
    assert.ok(!preview.scheduled.some((item) => topicIds.slice(0, 3).includes(item.topic_id)));
    const plan = planAndPersistSchedules(now);
    assert.equal(plan.scheduled, 3);
    assert.equal(plan.remaining, 0);
    assert.deepEqual(conn.prepare("SELECT status FROM publish_schedules WHERE draft_id = ?").get(latestSafeDraftId), { status: "pending" });
    assert.deepEqual(protectedDrafts.map((id) => conn.prepare("SELECT * FROM publish_schedules WHERE draft_id = ?").get(id)), before);
    assert.equal(conn.prepare("SELECT 1 FROM publish_schedules WHERE draft_id = ?").get(failedDraftId), undefined, "the failed row is replaced");
    assert.deepEqual(conn.prepare("SELECT status FROM publish_schedules WHERE draft_id = ?").get(retryDraftId), { status: "pending" });
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicIds[3]), { status: "scheduled" });
    for (const id of topicIds.slice(0, 3)) {
      assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(id), { status: "review_done" });
      assert.equal((conn.prepare(
        "SELECT count(*) AS count FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ?"
      ).get(id) as { count: number }).count, 1);
    }
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicIds[4]), { status: "scheduled" });
    assert.equal((conn.prepare(
      "SELECT count(*) AS count FROM publish_schedules ps JOIN drafts d ON d.id = ps.draft_id WHERE d.topic_id = ?"
    ).get(topicIds[4]) as { count: number }).count, 1, "older pending drafts must not also be registered");
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicIds[5]), { status: "scheduled" });
  } finally {
    for (const id of topicIds) conn.prepare("DELETE FROM topics WHERE id = ?").run(id);
  }
}

function testReservationCardControls() {
  const conn = db();
  const cases = [
    { topicStatus: "scheduled", statuses: ["pending"], blocked: false },
    ...["processing", "submitted", "submitted_unverified"].map((status) => ({
      topicStatus: "scheduled", statuses: [status], blocked: true,
    })),
    { topicStatus: "scheduled", statuses: ["failed"], blocked: false },
    { topicStatus: "scheduled", statuses: [], blocked: true },
    { topicStatus: "scheduled", statuses: ["submitted", "pending"], blocked: true },
    { topicStatus: "review_done", statuses: ["failed"], blocked: false },
    { topicStatus: "published", statuses: ["submitted"], blocked: true },
  ];
  for (const { topicStatus, statuses, blocked } of cases) {
    const topicId = Number(conn.prepare(
      "INSERT INTO topics (title, category, status) VALUES ('예약 테스트', '생활건강::몸 건강정보', ?)"
    ).run(topicStatus).lastInsertRowid);
    try {
      for (const status of statuses.length ? statuses : [null]) {
        const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id) VALUES (?)").run(topicId).lastInsertRowid);
        if (status) conn.prepare(
          "INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status) VALUES (?, '2099-01-01', 'morning', ?)"
        ).run(draftId, status);
      }
      const topic = listTopics().find((item) => item.id === topicId) as TopicRow;
      const html = renderInAccount(createElement(TopicCard, {
        topic, creating: null, now: 0, publishProgress: null,
        onGenerate() {}, onCancel() {}, onRevertScheduled() {}, onDelete() {},
      }));
      const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)];
      const deletion = buttons.find((match) => match[1].includes("카드 삭제"));
      assert.ok(deletion);
      assert.equal(deletion[1].includes('disabled=""'), blocked, `${topicStatus}: ${statuses}`);
      if (topicStatus === "scheduled") {
        const revert = buttons.find((match) => match[2].includes("등록 대기 취소"));
        assert.ok(revert);
        assert.equal(revert[1].includes('disabled=""'), blocked, `${topicStatus}: ${statuses}`);
      }
      if (blocked) {
        assert.ok(html.includes(`id="topic-${topicId}-reservation-notice"`));
        assert.ok(deletion[1].includes(`aria-describedby="topic-${topicId}-reservation-notice"`));
      }
      assert.ok(html.includes(`href="/main/edit/${topic.draft_id}"`), "draft remains viewable");
    } finally {
      conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
    }
  }
}

function testHomeHeaderActions() {
  const html = renderInAccount(createElement(HomeClient, { initialTopics: [], blogId: null }));
  const header = html.match(/<header\b[\s\S]*?<\/header>/)?.[0];
  assert.ok(header);
  const actionsAt = header.indexOf('aria-label="글 작업"');
  const settingsAt = header.indexOf('aria-label="설정 및 점검"');
  assert.ok(actionsAt >= 0 && settingsAt > actionsAt);
  const actions = header.slice(actionsAt, settingsAt);
  // 글 작업은 '새 글 준비'(추천→초안→이미지→검토 완료) → '예약 등록' 두 단계(2026-09-25).
  for (const label of ["새 글 준비", "예약 등록"]) assert.ok(actions.includes(label));
  assert.ok(actions.indexOf("새 글 준비") < actions.indexOf("예약 등록"));
  assert.doesNotMatch(actions, /새 주제 추천|선택 초안 생성/);
  assert.doesNotMatch(actions, /하루에 발행할 글 수|예약 목록 확인|네이버 아이디·비밀번호·세션 관리/);
  const settings = header.slice(settingsAt);
  for (const title of ["하루에 발행할 글 수", "자동실행", "외부 서비스 연결 상태", "네이버 아이디·비밀번호·세션 관리", "예약 목록 확인"]) {
    assert.ok(settings.includes(title));
  }
  const shortcut = header.match(/<a\b[^>]*href="https:\/\/adpost\.naver\.com\/"[^>]*>/)?.[0];
  assert.ok(shortcut);
  assert.match(shortcut, /target="_blank"/);
  assert.match(shortcut, /rel="noopener noreferrer"/);
  assert.match(shortcut, /새 탭/);
  assert.equal(header.split('href="https://adpost.naver.com/"').length - 1, 1);
  assert.ok(header.indexOf("애드포스트 열기") < actionsAt);
  assert.match(header, /href="\/main\/neighbors"/);
}

async function testOperationCopy() {
  assert.equal(SECTIONS.find((section) => section.key === "scheduled")?.title, "예약됨");
  const scheduled = buildDashboardStats([]).find((stat) => stat.label === "예약됨");
  assert.ok(scheduled);
  assert.equal(scheduled.value, 0);
  assert.equal(scheduled.description, null, "미등록 글이 없으면 설명 없이 숫자만");
  const prepare = renderToStaticMarkup(createElement(PrepareButton, { onProgress() {}, onRunningChange() {} }));
  assert.match(prepare, /새 글 준비/);
  assert.equal(SECTIONS.find((section) => section.key === "review_done")?.title, "검토 완료");
  const keyword = renderToStaticMarkup(createElement(SelectedKeywordBadge, { keyword: "테스트" }));
  assert.match(keyword, /수동 실행 검색 키워드/);
  const reconnecting = renderToStaticMarkup(createElement(LogViewer, {
    title: "로그", logs: ["테스트"], connection: "reconnecting",
  }));
  assert.match(reconnecting, /작업 상태 확인 중/);
  assert.doesNotMatch(reconnecting, /작업은 계속 진행/);
  assert.match(statusLabel("already-pending"), /수락 대기/);
  const readme = await fs.readFile(path.join(process.cwd(), "README.md"), "utf8");
  const categories = readme.split("\n").find((line) => line.startsWith("주제 자동 추천 대상"));
  assert.ok(categories);
  for (const category of UI_SUGGEST_CATEGORIES) assert.ok(categories.includes(category.split("::").pop()!), category);
  assert.ok(categories.includes(`${UI_SUGGEST_CATEGORIES.length}개`));
  assert.doesNotMatch(readme, /Haiku 후보 생성|이웃 하트 부스트를 실행|세션 ~9일/);
  assert.match(readme, /draft.*실제 임시저장/);
}

async function testThumbnailOverlayRendering() {
  for (const width of [1024, 1536]) {
    const height = 1024;
    const input = await sharp({ create: { width, height, channels: 3, background: "#8899aa" } }).png().toBuffer();
    const result = await applyTitleOverlay(input, '한글 건강 제목 ABC 123 & <확인> "검증"');
    const metadata = await sharp(result).metadata();
    assert.equal(metadata.format, "jpeg");
    assert.equal(metadata.width, width);
    assert.equal(metadata.height, height);
    const region = { left: 0, top: height / 2, width, height: height / 2 };
    const pixels = await sharp(result).extract(region).raw().toBuffer();
    const blank = await applyTitleOverlay(input, "");
    const background = await sharp(blank).extract(region).raw().toBuffer();
    assert.equal(pixels.length, background.length);
    let difference = 0;
    for (let i = 0; i < pixels.length; i++) difference += Math.abs(pixels[i] - background[i]);
    assert.ok(difference / pixels.length > 1, "title rendering must change the image, not just encode the background");
  }
  await assert.rejects(applyTitleOverlay(Buffer.from("not an image"), "잘못된 입력"));
}

function testSettingsRequestOrder() {
  const guard = createSettingsRequestGuard();
  const initial = guard.beginRead();
  assert.ok(initial);
  assert.equal(guard.canApplyRead(initial), true);
  assert.equal(guard.beginRead(), null, "slow polls must not be invalidated by the next timer tick");
  assert.equal(guard.canApplyRead(initial), true);
  assert.equal(guard.beginSave("autopilot"), true);
  assert.equal(guard.beginSave("autopilot"), false, "rapid repeat clicks must not send a second write");
  assert.equal(guard.canApplyRead(initial), false);
  const duringSave = guard.beginRead();
  assert.equal(guard.canApplyRead(duringSave), false);
  guard.endSave("autopilot");
  assert.equal(guard.canApplyRead(initial), false, "old GET must not overwrite the acknowledged save");
  assert.equal(guard.canApplyRead(duringSave), false);
  const latest = guard.beginRead();
  assert.ok(latest, "post-save reconciliation must not wait for an obsolete slow GET");
  guard.endRead(initial);
  assert.equal(guard.canApplyRead(initial), false, "out-of-order polls must not restore stale values");
  assert.equal(guard.canApplyRead(latest), true);
  guard.endRead(latest);

  assert.equal(guard.beginSave("feed-like"), true);
  assert.equal(guard.beginSave("search-like"), true);
  guard.endSave("feed-like");
  assert.equal(guard.isSaving(), true);
  assert.equal(guard.canApplyRead(guard.beginRead()), false);
  guard.endSave("search-like");
  assert.equal(guard.isSaving(), false);
  const recovered = guard.beginRead();
  assert.ok(recovered);
  assert.equal(guard.canApplyRead(recovered), true);
  guard.endRead(recovered);
  assert.ok(guard.beginRead(), "a completed or failed read must allow a retry");
  assert.equal(guard.beginSave("feed-like"), true, "the same value may be retried after failure");
  guard.endSave("feed-like");
}

function testSettingsDraftMerge() {
  const previous = { enabled: false, hour: 8, minute: 17, params: { targetCount: 20 }, lastRunDate: null as string | null };
  const confirmed = { ...previous, hour: 9, lastRunDate: "2026-09-12" };
  assert.deepEqual(mergeSettingsDraft(undefined, undefined, confirmed), confirmed);
  assert.deepEqual(mergeSettingsDraft(previous, previous, confirmed), confirmed, "unedited controls follow the server");
  const edited = { ...previous, enabled: true };
  assert.deepEqual(mergeSettingsDraft(edited, previous, confirmed), { ...confirmed, enabled: true, hour: 8, minute: 17 });
  assert.deepEqual(mergeSettingsDraft(edited, edited, { ...confirmed, enabled: true }), { ...confirmed, enabled: true }, "save acknowledgement supplies canonical values");
  const newer = { ...edited, hour: 10 };
  assert.equal(mergeSettingsDraft(newer, edited, confirmed).hour, 10, "a newer edit survives an earlier save response");
  assert.equal(settingsEqual({ a: ["hello", "world"], b: { enabled: false } }, { b: { enabled: false }, a: ["hello", "world"] }), true);
  assert.equal(settingsEqual(["hello", "world"], ["world", "hello"]), false);
  assert.equal(settingsEqual({ targetCount: 20 }, { targetCount: 30 }), false, "local params cannot masquerade as server params");
  assert.equal(settingsEqual({ missing: undefined }, {}), false);
  for (const kind of SCHEDULE_KINDS) {
    const empty: ScheduleInfo = { kind, enabled: false, hour: 8, minute: 17, params: {}, lastRunDate: null, lastKeyword: null, lastKeywordAt: null };
    assert.equal(validSchedule(empty), true);
    const restored = scheduleValues(empty);
    assert.equal(restored.params[SCHEDULE_COUNT_PARAM[kind].key], SCHEDULE_COUNT_PARAM[kind].fallback);
    assert.equal(settingsEqual(restored, scheduleValues({ ...empty, params: restored.params })), true, "restored defaults are not unsaved changes");
    assert.equal(validSchedule({ ...empty, params: [] }), false);
  }
  // 예전 스케줄에 남은 commentTemplates·aiComment(템플릿 모드)는 설정값에서 빠진다.
  const partial: ScheduleInfo = { kind: "neighbor-comment", enabled: true, hour: 8, minute: 17, params: { visitCount: 41, sortType: "added", aiComment: false, commentTemplates: ["잘 읽었습니다"] }, lastRunDate: null, lastKeyword: null, lastKeywordAt: null };
  assert.deepEqual(scheduleValues(partial).params, {
    targetOrder: "rotation", sortType: "updated", freshSharePercent: 30, visitCount: 41,
    intervalSeconds: DEFAULT_COMMENT_INTERVAL_SECONDS,
  });
}

function testSettingsFeedback() {
  const base = {
    enabled: false, hour: 8, minute: 17, accent: "accent-violet-600",
    confirmed: { enabled: true, hour: 9, minute: 17 },
    dirty: true, onChange() {}, onRetry() {}, onReload() {},
  };
  // 저장 버튼 없이 자동 저장된다 — 대기·저장 중·완료·실패만 알린다(2026-09-30).
  const unsaved = renderToStaticMarkup(createElement(AutoRunSettings, base));
  assert.match(unsaved, /변경사항 자동 저장 대기 중/);
  assert.match(unsaved, /서버 저장값: ON/);
  assert.match(unsaved, /기준 시각 9시 17분/);
  assert.match(unsaved, /<option value="17" selected="">17분<\/option>/);
  assert.doesNotMatch(unsaved, /자동 저장됨/);
  assert.doesNotMatch(unsaved, /설정 저장<\/button>|서버 값으로 되돌리기/);
  const saving = renderToStaticMarkup(createElement(AutoRunSettings, { ...base, saveState: "saving" }));
  assert.match(saving, /자동 저장 중/);
  assert.doesNotMatch(saving, /<input[^>]*disabled=""/, "입력은 저장 중에도 막지 않는다(이후 변경은 다시 자동 저장)");
  const saved = renderToStaticMarkup(createElement(AutoRunSettings, { ...base, dirty: false, saveState: "saved" }));
  assert.match(saved, /자동 저장됨/);
  assert.match(saved, /role="status"/);
  const newerEdit = renderToStaticMarkup(createElement(AutoRunSettings, { ...base, saveState: "saved" }));
  assert.match(newerEdit, /변경사항 자동 저장 대기 중/);
  assert.doesNotMatch(newerEdit, /자동 저장됨/);
  const failed = renderToStaticMarkup(createElement(AutoRunSettings, { ...base, saveState: "error", error: "저장 결과 확인 불가" }));
  assert.match(failed, /role="alert"/);
  assert.match(failed, /자동 저장 실패/);
  assert.match(failed, /다시 저장/);
  assert.match(failed, /서버 설정 다시 확인/);
  assert.doesNotMatch(failed, /자동 저장됨/);
  assert.match(failed, /꺼도 이미 시작된 실행은 멈추지 않습니다/);
}

async function testScheduleSettingsRoundTrip() {
  const conn = db();
  const key = "automation_schedule_neighbor-feed-like";
  const before = conn.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  const logStart = (conn.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM operation_logs").get() as { id: number }).id;
  const send = (enabled: boolean, hour = 8) => putNeighborSchedule(new Request("http://localhost/api/neighbors/schedules", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "neighbor-feed-like", enabled, hour, minute: 17, params: { targetCount: 21, intervalSeconds: 60 } }),
  }));
  try {
    assert.equal((await send(false)).status, 200);
    const response = await send(true);
    assert.equal(response.status, 200);
    const { schedule } = await response.json();
    assert.equal(schedule.enabled, true);
    assert.equal(schedule.minute, 17);
    assert.deepEqual(schedule.params, { targetCount: 21, intervalSeconds: 60 });
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    // 설정 시각(08:17)이 지난 뒤에 켜면 오늘은 건너뛰고, 그 전에 켜면 오늘 그대로 돈다(10-03).
    // 시각을 안 가리면 00:00~08:17에 도는 CI가 늘 실패한다(10-07 00:01 실측).
    const enabledAfterSetTime = now.getHours() * 60 + now.getMinutes() >= 8 * 60 + 17;
    const expectedRunDate = enabledAfterSetTime ? today : null;
    assert.equal(schedule.lastRunDate, expectedRunDate, enabledAfterSetTime
      ? "enabling after the set time skips the current day"
      : "enabling before the set time keeps the current day");
    const savedValue = (conn.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string }).value;
    assert.equal((await send(false, 99)).status, 400);
    assert.equal((conn.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string }).value, savedValue);
    const disabled = await (await send(false)).json();
    assert.equal(disabled.schedule.enabled, false);
    assert.equal(disabled.schedule.lastRunDate, expectedRunDate);
  } finally {
    if (before) conn.prepare("UPDATE settings SET value = ? WHERE key = ?").run(before.value, key);
    else conn.prepare("DELETE FROM settings WHERE key = ?").run(key);
    conn.prepare("DELETE FROM operation_logs WHERE id > ?").run(logStart);
  }
}

async function testTopicStatusTransitions() {
  assert.equal(canTransitionTopicStatus("review", "review_done"), true);
  assert.equal(canTransitionTopicStatus("scheduled", "review_done"), true);
  assert.equal(canTransitionTopicStatus("scheduled", "published"), true);
  assert.equal(canTransitionTopicStatus("queued", "published"), false);
  assert.equal(canTransitionTopicStatus("published", "queued"), false);

  const conn = db();
  const topic = conn
    .prepare(
      `INSERT INTO topics (title, keyword, category, difficulty, status)
       VALUES (?, ?, ?, 1, 'queued')`
    )
    .run("비정상 상태 전환", "상태전환", "생활건강::몸 건강정보");
  const topicId = Number(topic.lastInsertRowid);
  try {
    const response = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "published" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    assert.equal(response.status, 409);
    const row = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(row.status, "queued");
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testReviewCompletionGate() {
  const conn = db();
  let topicId: number | null = null;
  try {
    const topic = conn
      .prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status)
         VALUES (?, ?, ?, 1, 'review')`
      )
      .run("검토 완료 조건 테스트", "검토조건", "생활건강::몸 건강정보");
    topicId = Number(topic.lastInsertRowid);
    const draft = conn
      .prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, quality_report, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(
        topicId,
        "검토 완료 조건 테스트 초안",
        "충분한 본문입니다.",
        "검토조건",
        "검토 조건 설명",
        "생활건강::몸 건강정보",
        JSON.stringify({ overallScore: 55, safetyScore: 70, checks: [{ status: "bad" }] })
      );
    const draftId = Number(draft.lastInsertRowid);
    const reviewImageDir = dataPath("thumbnails", String(draftId));
    await fs.mkdir(reviewImageDir, { recursive: true });
    await fs.writeFile(path.join(reviewImageDir, "cover-test.jpg"), "cover");

    const blocked = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    // 품질·안전 점수는 게이트에서 제외됐다. 낮은 품질이어도 품질 사유로는 막지 않고,
    // 발행이 깨지는 조건(여기서는 대표 이미지 없음)만 막는다.
    assert.equal(blocked.status, 422);
    const blockedBody = await blocked.json() as { reasons?: string[] };
    assert.ok(!blockedBody.reasons?.some((reason) => reason.includes("품질 점수")));
    assert.ok(!blockedBody.reasons?.some((reason) => reason.includes("안전 점수")));
    assert.ok(blockedBody.reasons?.some((reason) => reason.includes("대표 이미지")));

    const payload: BodyImagesPayload = {
      generatedAt: new Date().toISOString(),
      images: [{
        sectionIndex: -1,
        heading: "대표 이미지",
        imageUrl: `/api/drafts/${draftId}/thumbnails/images/cover-test.jpg`,
        status: "done",
      }],
    };
    conn
      .prepare("INSERT INTO draft_body_images (draft_id, payload, generated_at) VALUES (?, ?, datetime('now'))")
      .run(draftId, JSON.stringify(payload));
    assert.deepEqual(reviewCompletionIssues(topicId), []);

    const completed = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    assert.equal(completed.status, 200);
    const row = conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string };
    assert.equal(row.status, "review_done");

    // 품질·안전 점수를 낮춰도 게이트에서 제외됐으므로 review_done 유지가 막히지 않는다.
    conn.prepare("UPDATE drafts SET quality_report = ? WHERE id = ?").run(
      JSON.stringify({ overallScore: 40, safetyScore: 50, checks: [{ status: "bad" }] }),
      draftId
    );
    const sameStateAllowed = await patchTopic(
      new Request(`http://localhost/api/topics/${topicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "review_done" }),
      }),
      { params: Promise.resolve({ id: String(topicId) }) }
    );
    assert.equal(sameStateAllowed.status, 200);

    const edited = await patchDraft(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body_md: "검토 완료 후 변경된 본문" }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(edited.status, 200);
    assert.equal(
      (conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId) as { status: string }).status,
      "review"
    );

    conn.prepare("UPDATE drafts SET body_md = ?, quality_report = ? WHERE id = ?").run(
      // 본문 소제목 3개 중 2개는 상품 카드 자리(이미지 없음) — 남은 하나의 이미지가 없으면 막힌다.
      "## 새 본문 섹션\n내용입니다.\n\n## 둘째 섹션\n내용입니다.\n\n## 셋째 섹션\n내용입니다.\n\n## 마무리\n정리합니다.",
      JSON.stringify({ overallScore: 75, safetyScore: 90, checks: [{ status: "good" }] }),
      draftId
    );
    assert.ok(reviewCompletionIssues(topicId).some((reason) => reason.includes("본문 소제목 이미지")));

    conn.prepare("UPDATE topics SET status = 'scheduled' WHERE id = ?").run(topicId);
    const scheduledEdit = await patchDraft(
      new Request(`http://localhost/api/drafts/${draftId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ body_md: "예약 후 변경 시도" }),
      }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(scheduledEdit.status, 409);
    const scheduledImages = startImageGeneration(draftId);
    assert.equal(scheduledImages.ok, false);
    if (!scheduledImages.ok) assert.equal(scheduledImages.status, 409);
    const scheduledImageRegeneration = await regenerateDraftImage(
      new Request(`http://localhost/api/drafts/${draftId}/body-images/regenerate?section=-1`, { method: "POST" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(scheduledImageRegeneration.status, 409);
    const scheduledImageDelete = await deleteDraftImages(
      new Request(`http://localhost/api/drafts/${draftId}/thumbnails`, { method: "DELETE" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(scheduledImageDelete.status, 409);
  } finally {
    if (topicId != null) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testVerifiedPublishSync() {
  const conn = db();
  const topicIds: number[] = [];
  try {
    for (const scheduleStatus of ["submitted", "submitted_unverified"] as const) {
      const topic = conn
        .prepare(
          `INSERT INTO topics (title, keyword, category, difficulty, status)
           VALUES (?, ?, ?, 1, 'scheduled')`
        )
        .run(`발행 동기화 ${scheduleStatus}`, scheduleStatus, "생활건강::몸 건강정보");
      const topicId = Number(topic.lastInsertRowid);
      topicIds.push(topicId);
      const draft = conn
        .prepare(
          `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
           VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
        )
        .run(topicId, scheduleStatus, "본문", "태그", "설명", "생활건강::몸 건강정보");
      conn
        .prepare(
          `INSERT INTO publish_schedules (draft_id, scheduled_at, slot_kind, status, submitted_at)
           VALUES (?, datetime('now', '-1 hour'), 'morning', ?, datetime('now', '-2 hour'))`
        )
        .run(Number(draft.lastInsertRowid), scheduleStatus);
    }

    assert.equal(syncPublishedStatus(), 1);
    const statuses = topicIds.map((id) =>
      (conn.prepare("SELECT status FROM topics WHERE id = ?").get(id) as { status: string }).status
    );
    assert.deepEqual(statuses, ["published", "scheduled"]);
  } finally {
    const remove = conn.prepare("DELETE FROM topics WHERE id = ?");
    for (const topicId of topicIds) remove.run(topicId);
  }
}

async function testWaitForJobFinalCancelled() {
  const key = `test:cancel:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const { job } = getOrCreateJob(key, "draft", { abortable: true });
  const waiting = waitForJobFinal(job);
  emitFinal(job, "cancelled", "cancelled", { message: "테스트 취소" });
  await assert.rejects(waiting, /테스트 취소/);
  removeJob(key);
}

function testJobSubscribeWithoutReplay() {
  const key = `test:no-replay:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const { job } = getOrCreateJob(key, "thumbnails");
  const received: string[] = [];
  try {
    emitProgress(job, "image", { sectionIndex: 0 });
    const detach = subscribe(job, (event) => {
      received.push(event.type);
    }, { replay: false });
    assert.deepEqual(received, []);
    emitProgress(job, "image", { sectionIndex: 1 });
    assert.deepEqual(received, ["image"]);
    detach();
  } finally {
    emitFinal(job, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(key);
  }
}

async function testNaverOperationLock() {
  const lease = tryAcquireNaverOperation("test-primary", "테스트 작업");
  assert.ok(lease);
  assert.equal(currentNaverOperation()?.owner, "test-primary");
  assert.equal(tryAcquireNaverOperation("test-conflict", "충돌 작업"), null);

  await assert.rejects(
    runWithNaverOperation(lease, async () => {
      const nested = tryAcquireNaverOperation("test-nested", "중첩 작업");
      assert.ok(nested?.reentrant);
      throw new Error("의도한 실패");
    }),
    /의도한 실패/
  );
  assert.equal(currentNaverOperation(), undefined);

  const next = tryAcquireNaverOperation("test-next", "다음 작업");
  assert.ok(next);
  await runWithNaverOperation(next, async () => {});
  assert.equal(currentNaverOperation(), undefined);
}

async function testPublishOperationConflict() {
  const lease = tryAcquireNaverOperation("test-blocker", "테스트 점유 작업");
  assert.ok(lease);
  try {
    const result = startPublishJob();
    assert.equal(result.job, undefined);
    assert.equal(result.conflict, "테스트 점유 작업");
    const neighbor = startNeighborJob("neighbor-feed-like", async () => ({}));
    assert.equal(neighbor.job, undefined);
    assert.equal(neighbor.conflict, "테스트 점유 작업");
  } finally {
    await runWithNaverOperation(lease, async () => {});
  }
}

async function testDraftImageRouteConflict() {
  const conn = db();
  let topicId: number | null = null;
  let lease: ReturnType<typeof tryAcquireDraftImageLock> = null;
  try {
    const topic = conn
      .prepare(
        `INSERT INTO topics (title, keyword, category, difficulty, status)
         VALUES (?, ?, ?, 1, 'review')`
      )
      .run("이미지 잠금 테스트", "이미지잠금", "생활건강::몸 건강정보");
    topicId = Number(topic.lastInsertRowid);
    const draft = conn
      .prepare(
        `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
         VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`
      )
      .run(topicId, "이미지 잠금 초안", "## 본문\n내용", "태그", "설명", "생활건강::몸 건강정보");
    const draftId = Number(draft.lastInsertRowid);
    lease = tryAcquireDraftImageLock(draftId, "전체 이미지 생성");
    assert.ok(lease);

    const response = await regenerateDraftImage(
      new Request(`http://localhost/api/drafts/${draftId}/body-images/regenerate?section=-1`, { method: "POST" }),
      { params: Promise.resolve({ id: String(draftId) }) }
    );
    assert.equal(response.status, 409);
    const body = await response.json() as { error?: string };
    assert.match(body.error ?? "", /전체 이미지 생성/);
  } finally {
    if (lease) releaseDraftImageLock(lease);
    if (topicId != null) conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testDraftImageLock() {
  const first = tryAcquireDraftImageLock(1001, "전체 생성");
  const otherDraft = tryAcquireDraftImageLock(1002, "개별 재생성");
  assert.ok(first);
  assert.ok(otherDraft);
  assert.equal(currentDraftImageOperation(1001), "전체 생성");
  assert.equal(tryAcquireDraftImageLock(1001, "개별 재생성"), null);
  releaseDraftImageLock(first);
  const retry = tryAcquireDraftImageLock(1001, "개별 재생성");
  assert.ok(retry);
  releaseDraftImageLock(retry);
  releaseDraftImageLock(otherDraft);
}

function testImageJobResultClassification() {
  const cover = { sectionIndex: -1, heading: "대표", imageUrl: "/cover.jpg", status: "done" as const };
  const body = { sectionIndex: 0, heading: "본문", imageUrl: "/body.jpg", status: "done" as const };
  const failedBody = { sectionIndex: 0, heading: "본문", imageUrl: null, status: "failed" as const };

  assert.equal(classifyImageJobResult([cover, body]).outcome, "success");
  assert.equal(classifyImageJobResult([cover, failedBody]).outcome, "partial");
  assert.equal(classifyImageJobResult([failedBody]).outcome, "error");
  assert.equal(classifyImageJobResult([cover], "generator crashed").outcome, "error");
  assert.deepEqual(mergePartialImages([cover, failedBody], [body]), [cover, body]);
  assert.deepEqual(mergePartialImages([cover, failedBody], [{ ...body, heading: "바뀌기 전 소제목" }]), [cover, failedBody]);
}

async function testBackupRestoreRoundTrip() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-backup-test-"));
  const databasePath = path.join(root, "data", "studio.db");
  const backupDir = path.join(root, "backups", "snapshot");
  const safetyBackupDir = path.join(root, "backups", "before-restore");
  await fs.mkdir(path.dirname(databasePath), { recursive: true });
  await fs.mkdir(path.join(root, "data", "thumbnails", "1"), { recursive: true });
  await fs.mkdir(path.join(root, ".playwright-session"), { recursive: true });
  await fs.writeFile(path.join(root, "data", "thumbnails", "1", "cover.jpg"), "original-image");
  await fs.writeFile(path.join(root, "data", "naver-category-map.json"), "{\"version\":1}");
  await fs.writeFile(path.join(root, ".playwright-session", "naver.json"), "{\"session\":true}");

  const source = new Database(databasePath);
  let setupError: unknown;
  try {
    source.pragma("journal_mode = WAL");
    source.pragma("wal_autocheckpoint = 0");
    source.exec("CREATE TABLE sample (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
    source.prepare("INSERT INTO sample (value) VALUES (?)").run("before-backup");

    const manifest = await createProjectBackup({ root, backupDir });
    assert.equal(manifest.version, 2);
    assert.ok(manifest.files.some((file) => file.path === "data/studio.db" && file.sha256.length === 64));
    assert.equal(manifest.files.some((file) => file.path.endsWith("-wal") || file.path.endsWith("-shm")), false);
    await verifyProjectBackup(backupDir);

    source.prepare("INSERT INTO sample (value) VALUES (?)").run("after-backup");
    await fs.writeFile(path.join(root, "data", "naver-category-map.json"), "{\"version\":2}");
  } catch (error) {
    setupError = error;
  } finally {
    source.close();
  }
  if (setupError) {
    await fs.rm(root, { recursive: true, force: true });
    throw setupError;
  }

  try {
    const restored = await restoreProjectBackup({
      root,
      backupDir,
      safetyBackupDir,
      skipServerCheck: true,
    });
    assert.ok(restored.restored.includes("data/studio.db"));

    const current = new Database(databasePath, { readonly: true });
    const currentRows = current.prepare("SELECT value FROM sample ORDER BY id").all() as { value: string }[];
    current.close();
    assert.deepEqual(currentRows.map((row) => row.value), ["before-backup"]);
    assert.equal(await fs.readFile(path.join(root, "data", "naver-category-map.json"), "utf8"), "{\"version\":1}");

    const safety = new Database(path.join(safetyBackupDir, "data", "studio.db"), { readonly: true });
    const safetyRows = safety.prepare("SELECT value FROM sample ORDER BY id").all() as { value: string }[];
    safety.close();
    assert.deepEqual(safetyRows.map((row) => row.value), ["before-backup", "after-backup"]);

    const sessionPath = path.join(root, ".playwright-session", "naver.json");
    await fs.rm(sessionPath, { force: true });
    const noSessionBackup = path.join(root, "backups", "without-session");
    await createProjectBackup({ root, backupDir: noSessionBackup });
    await fs.mkdir(path.dirname(sessionPath), { recursive: true });
    await fs.writeFile(sessionPath, "{\"stale\":true}");
    await restoreProjectBackup({
      root,
      backupDir: noSessionBackup,
      safetyBackupDir: path.join(root, "backups", "before-missing-session-restore"),
      skipServerCheck: true,
    });
    await assert.rejects(fs.stat(sessionPath), /ENOENT/);

    await fs.appendFile(path.join(backupDir, "data", "studio.db"), "corrupt");
    await assert.rejects(verifyProjectBackup(backupDir), /크기가 일치하지 않습니다|checksum/);

    const legacyDir = path.join(root, "backups", "legacy");
    await fs.mkdir(path.join(legacyDir, "data"), { recursive: true });
    await fs.copyFile(databasePath, path.join(legacyDir, "data", "studio.db"));
    await fs.writeFile(
      path.join(legacyDir, "manifest.json"),
      JSON.stringify({ createdAt: new Date().toISOString(), project: "naver-blog", copied: ["data/studio.db"] })
    );
    assert.equal(await verifyProjectBackup(legacyDir), null);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testBackupCustomDataDirectory() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-custom-data-test-"));
  const defaultData = path.join(root, "data");
  const customData = path.join(root, "custom-data");
  const backupDir = path.join(root, "backups", "custom-data");
  try {
    await fs.mkdir(defaultData, { recursive: true });
    await fs.mkdir(customData, { recursive: true });
    for (const [databasePath, value] of [
      [path.join(defaultData, "studio.db"), "default"],
      [path.join(customData, "studio.db"), "active-before"],
    ] as const) {
      const connection = new Database(databasePath);
      connection.exec("CREATE TABLE sample (value TEXT NOT NULL)");
      connection.prepare("INSERT INTO sample (value) VALUES (?)").run(value);
      connection.close();
    }
    await fs.writeFile(path.join(customData, "naver-category-map.json"), "{\"active\":1}");
    await createProjectBackup({ root, backupDir, dataDir: customData });

    const active = new Database(path.join(customData, "studio.db"));
    active.prepare("UPDATE sample SET value = ?").run("active-after");
    active.close();
    await fs.writeFile(path.join(customData, "naver-category-map.json"), "{\"active\":2}");

    await restoreProjectBackup({
      root,
      backupDir,
      safetyBackupDir: path.join(root, "backups", "before-custom-restore"),
      skipServerCheck: true,
      dataDir: customData,
    });

    const restored = new Database(path.join(customData, "studio.db"), { readonly: true });
    assert.equal((restored.prepare("SELECT value FROM sample").get() as { value: string }).value, "active-before");
    restored.close();
    const untouched = new Database(path.join(defaultData, "studio.db"), { readonly: true });
    assert.equal((untouched.prepare("SELECT value FROM sample").get() as { value: string }).value, "default");
    untouched.close();
    assert.equal(await fs.readFile(path.join(customData, "naver-category-map.json"), "utf8"), "{\"active\":1}");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function createBackupFailureFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "naver-blog-restore-failure-"));
  const dataDir = path.join(root, "data");
  const databasePath = path.join(dataDir, "studio.db");
  const imagePath = path.join(dataDir, "thumbnails", "1", "cover.jpg");
  const backupDir = path.join(root, "backups", "20000101-000000");
  const safetyBackupDir = path.join(root, "backups", "before-restore");
  await fs.mkdir(path.dirname(imagePath), { recursive: true });
  await fs.writeFile(imagePath, "backup-image");
  const connection = new Database(databasePath);
  connection.exec("CREATE TABLE sample (value TEXT NOT NULL)");
  connection.prepare("INSERT INTO sample VALUES (?)").run("backup");
  connection.close();
  await createProjectBackup({ root, backupDir });
  const current = new Database(databasePath);
  current.prepare("UPDATE sample SET value = ?").run("current");
  current.close();
  await fs.writeFile(imagePath, "current-image");
  const readValue = (file = databasePath) => {
    const database = new Database(file, { readonly: true, fileMustExist: true });
    try { return (database.prepare("SELECT value FROM sample").get() as { value: string }).value; }
    finally { database.close(); }
  };
  return { root, dataDir, databasePath, imagePath, backupDir, safetyBackupDir, readValue };
}

async function testBackupMissingDatabase() {
  const fixture = await createBackupFailureFixture();
  const { root, dataDir, databasePath, backupDir } = fixture;
  const run = promisify(execFile);
  const command = [path.join(process.cwd(), "node_modules/tsx/dist/cli.mjs"), path.join(process.cwd(), "scripts/backup.ts"), "--keep", "1"];
  try {
    await assert.rejects(createProjectBackup({ root, backupDir }), /이미 존재합니다/);
    await fs.rm(databasePath);
    const rejected = path.join(root, "backups", "rejected");
    await assert.rejects(createProjectBackup({ root, backupDir: rejected }), /백업할 DB가 없습니다/);
    await assert.rejects(fs.stat(rejected), /ENOENT/);
    await assert.rejects(run(process.execPath, command, {
      cwd: root, env: { ...process.env, NAVER_BLOG_DATA_DIR: dataDir }, timeout: 20_000,
    }), (error: unknown) => {
      const failure = error as { code: number; stdout: string; stderr: string };
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, /백업할 DB가 없습니다/);
      assert.doesNotMatch(failure.stdout, /백업 완료/);
      return true;
    });
    await verifyProjectBackup(backupDir);
    assert.equal(fixture.readValue(path.join(backupDir, "data/studio.db")), "backup");

    await fs.copyFile(path.join(backupDir, "data/studio.db"), databasePath);
    const success = await run(process.execPath, command, {
      cwd: root, env: { ...process.env, NAVER_BLOG_DATA_DIR: dataDir }, timeout: 20_000,
    });
    assert.match(success.stdout, /백업 완료/);
    const backups = await fs.readdir(path.join(root, "backups"));
    assert.equal(backups.length, 1);
    assert.notEqual(backups[0], path.basename(backupDir));
    await verifyProjectBackup(path.join(root, "backups", backups[0]));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testBackupVerificationFailures() {
  for (const mode of ["backup-checksum", "safety-copy", "safety-checksum", "staging-checksum", "destination-stat"] as const) {
    const fixture = await createBackupFailureFixture();
    const { root, databasePath, imagePath, backupDir, safetyBackupDir } = fixture;
    const newBackup = path.join(root, "backups", "new-snapshot");
    const original = { cp: fs.cp, writeFile: fs.writeFile, rename: fs.rename, stat: fs.stat };
    let injected = false;
    let safetyWritten = false;
    let originalMoves = 0;
    try {
      fs.writeFile = async (file, data, options) => {
        await original.writeFile(file, data, options);
        if (String(file) === path.join(safetyBackupDir, "manifest.json")) safetyWritten = true;
        const target = mode === "backup-checksum" ? newBackup : safetyBackupDir;
        if (!injected && (mode === "backup-checksum" || mode === "safety-checksum") && String(file) === path.join(target, "manifest.json")) {
          injected = true;
          await original.writeFile(path.join(target, "data/thumbnails/1/cover.jpg"), "damaged-image");
        }
      };
      fs.cp = async (source, destination, options) => {
        if (mode === "safety-copy" && String(destination) === path.join(safetyBackupDir, "data/thumbnails")) {
          injected = true;
          throw new Error("injected safety copy failure");
        }
        await original.cp(source, destination, options);
        if (mode === "staging-checksum" && String(destination).startsWith(path.join(root, ".restore-staging-")) && String(destination).endsWith("data/thumbnails")) {
          injected = true;
          await original.writeFile(path.join(String(destination), "1/cover.jpg"), "broken-image");
        }
      };
      fs.rename = async (source, destination) => {
        if (String(source) === databasePath) originalMoves++;
        return original.rename(source, destination);
      };
      fs.stat = (async (...args: Parameters<typeof fs.stat>) => {
        if (mode === "destination-stat" && safetyWritten && !injected && String(args[0]) === databasePath) {
          injected = true;
          throw Object.assign(new Error("injected stat I/O failure"), { code: "EIO" });
        }
        return original.stat(...args);
      }) as typeof fs.stat;
      if (mode === "backup-checksum") {
        await assert.rejects(createProjectBackup({ root, backupDir: newBackup }), /checksum/);
      } else {
        await assert.rejects(restoreProjectBackup({ root, backupDir, safetyBackupDir, skipServerCheck: true }), /checksum|injected/);
      }
      assert.equal(injected, true, mode);
      assert.equal(originalMoves, 0, "verification failure must happen before replacing originals");
      assert.equal(fixture.readValue(), "current");
      assert.equal(await fs.readFile(imagePath, "utf8"), "current-image");
      assert.equal((await fs.readdir(root)).some((name) => name.startsWith(".restore-")), false);
      if (mode === "backup-checksum") await assert.rejects(fs.stat(newBackup), /ENOENT/);
    } finally {
      Object.assign(fs, original);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}

async function testRestoreRollbackFailures() {
  for (const mode of ["restore-only", "rollback-rename", "rollback-remove", "rollback-missing"] as const) {
    const fixture = await createBackupFailureFixture();
    const { root, dataDir, databasePath, imagePath, backupDir, safetyBackupDir } = fixture;
    const original = { rename: fs.rename, rm: fs.rm, stat: fs.stat };
    let installFailed = false;
    let rollbackFailed = false;
    let caught: unknown;
    try {
      fs.rename = async (source, destination) => {
        if (String(source).startsWith(path.join(root, ".restore-staging-")) && String(destination) === path.join(dataDir, "thumbnails")) {
          installFailed = true;
          throw new Error("injected installation failure");
        }
        if (mode === "rollback-rename" && String(source).startsWith(path.join(root, ".restore-rollback-")) && String(destination) === databasePath) {
          rollbackFailed = true;
          throw new Error("injected rollback rename failure");
        }
        return original.rename(source, destination);
      };
      fs.rm = async (file, options) => {
        if (mode === "rollback-remove" && installFailed && String(file) === databasePath) {
          rollbackFailed = true;
          throw new Error("injected rollback remove failure");
        }
        return original.rm(file, options);
      };
      fs.stat = (async (...args: Parameters<typeof fs.stat>) => {
        if (mode === "rollback-missing" && installFailed && String(args[0]).startsWith(path.join(root, ".restore-rollback-")) && String(args[0]).endsWith("data/studio.db")) {
          rollbackFailed = true;
          throw Object.assign(new Error("injected missing rollback file"), { code: "ENOENT" });
        }
        return original.stat(...args);
      }) as typeof fs.stat;
      try {
        await restoreProjectBackup({ root, backupDir, safetyBackupDir, skipServerCheck: true });
      } catch (error) {
        caught = error;
      }
      Object.assign(fs, original);
      assert.ok(caught instanceof Error);
      assert.match(caught.message, /injected installation failure/);
      assert.equal(installFailed, true);
      const rollbacks = (await fs.readdir(root)).filter((name) => name.startsWith(".restore-rollback-"));
      if (mode === "restore-only") {
        assert.equal(rollbacks.length, 0);
        assert.equal(fixture.readValue(), "current");
        assert.equal(await fs.readFile(imagePath, "utf8"), "current-image");
      } else {
        assert.equal(rollbackFailed, true);
        assert.equal(rollbacks.length, 1);
        const preserved = path.join(root, rollbacks[0]);
        assert.ok(caught instanceof AggregateError);
        assert.equal(caught.errors.length, 2);
        assert.ok(caught.message.includes(preserved), "CLI must print the preserved originals' absolute location");
        assert.ok(caught.message.includes(safetyBackupDir));
        assert.equal(fixture.readValue(path.join(preserved, "data/studio.db")), "current");
      }
      await verifyProjectBackup(safetyBackupDir);
      assert.equal(fixture.readValue(path.join(safetyBackupDir, "data/studio.db")), "current");
      assert.equal((await fs.readdir(root)).some((name) => name.startsWith(".restore-staging-")), false);
    } finally {
      Object.assign(fs, original);
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}

async function testRestoreMissingDatabase() {
  const fixture = await createBackupFailureFixture();
  const { root, databasePath, imagePath, backupDir, safetyBackupDir } = fixture;
  try {
    await fs.rm(databasePath);
    const restored = await restoreProjectBackup({ root, backupDir, safetyBackupDir, skipServerCheck: true });
    assert.equal(restored.safetyBackupMissingDatabase, true);
    assert.equal(fixture.readValue(), "backup");
    assert.equal(await fs.readFile(imagePath, "utf8"), "backup-image");
    assert.equal(await fs.readFile(path.join(safetyBackupDir, "data/thumbnails/1/cover.jpg"), "utf8"), "current-image");
    await assert.rejects(verifyProjectBackup(safetyBackupDir), /DB 기록이 없습니다/);
    const manifest = JSON.parse(await fs.readFile(path.join(safetyBackupDir, "manifest.json"), "utf8"));
    assert.ok(manifest.skipped.includes("data/studio.db"));
    const emptyRoot = path.join(root, "empty-target");
    const fresh = await restoreProjectBackup({
      root: emptyRoot, backupDir, safetyBackupDir: path.join(emptyRoot, "backups", "before-restore"), skipServerCheck: true,
    });
    assert.equal(fresh.safetyBackupMissingDatabase, true);
    assert.equal(fixture.readValue(path.join(emptyRoot, "data/studio.db")), "backup");
    assert.equal(await fs.readFile(path.join(emptyRoot, "data/thumbnails/1/cover.jpg"), "utf8"), "backup-image");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function testLocalServerDetection() {
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    assert.equal(await isLocalServerRunning(address.port), true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

async function createResumeFixture(status: string, headings: string[]) {
  const conn = db();
  // 끝의 구매 단서 소제목 두 개가 상품 카드 자리(이미지 없음)를 차지해, 앞의 headings는 전부 이미지 대상으로 남는다.
  const productSlots = "## 준비물 고르기\n있으면 편한 도구입니다.\n\n## 도구 고를 때\n있으면 편한 용품입니다.";
  const body = `이미지 재개 테스트 본문\n\n${[...headings.map((heading) => `## ${heading}\n본문입니다.`), productSlots].join("\n\n")}\n\n## 마무리\n마칩니다.`;
  const topicId = Number(conn.prepare(
    "INSERT INTO topics (title, category, status) VALUES ('이미지 재개 테스트', '생활건강::몸 건강정보', ?)"
  ).run(status).lastInsertRowid);
  const draftId = Number(conn.prepare(
    "INSERT INTO drafts (topic_id, title, body_md) VALUES (?, '이미지 재개 테스트', ?)"
  ).run(topicId, body).lastInsertRowid);
  const dir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  return { topicId, draftId, body, dir };
}

// 본문 사진은 최대 3장(소제목 5개면 0·2·4) — 다시 만들어야 하는 경우 네 가지를 두 번에 나눠 그 자리에 놓는다.
async function testImageResumeSlots() {
  await resumeSlotsCase({ status: "failed", name: null }, { status: "done", name: "missing.jpg" });
  await resumeSlotsCase({ heading: "옛 소제목", status: "done", name: "old-heading.jpg" }, { status: "done", name: "other-draft" });
}

async function resumeSlotsCase(...broken: { heading?: string; status: "done" | "failed"; name: string | null }[]) {
  const conn = db();
  const fixture = await createResumeFixture("thumbnailing", ["정상", "하나", "둘", "셋", "넷"]);
  const { topicId, draftId, dir } = fixture;
  try {
    await fs.writeFile(path.join(dir, "cover.jpg"), "original cover");
    await fs.writeFile(path.join(dir, "body-0.jpg"), "original body");
    await fs.writeFile(path.join(dir, "old-heading.jpg"), "old heading");
    const url = (name: string) => `/api/drafts/${draftId}/thumbnails/images/${name}`;
    const images: BodyImage[] = [
      { sectionIndex: -1, heading: "", status: "done", imageUrl: url("cover.jpg") },
      { sectionIndex: 0, heading: "정상", status: "done", imageUrl: url("body-0.jpg") },
      ...broken.map((item, i): BodyImage => ({
        sectionIndex: [2, 4][i], heading: item.heading ?? ["둘", "넷"][i], status: item.status,
        imageUrl: item.name === null ? null : item.name === "other-draft" ? "/api/drafts/999999/thumbnails/images/other.jpg" : url(item.name),
      })),
    ];
    conn.prepare("INSERT INTO draft_body_images (draft_id, payload) VALUES (?, ?)").run(draftId, JSON.stringify({ images }));
    const requested: number[][] = [];
    const generate: NonNullable<NonNullable<Parameters<typeof startImageGeneration>[1]>["generate"]> = async function* (_context, sections) {
      requested.push(sections.map((section) => section.sectionIndex));
      for (const section of sections) {
        const name = `new-${section.sectionIndex}.jpg`;
        await fs.writeFile(path.join(dir, name), "generated");
        yield { sectionIndex: section.sectionIndex, heading: section.heading, status: "done", imageUrl: url(name) };
      }
    };
    const result = startImageGeneration(draftId, { onlyMissing: true, generate });
    assert.ok(result.ok);
    await waitForJobFinal(result.job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(requested, [[2, 4]]);
    assert.deepEqual(reviewCompletionIssues(topicId), []);
    assert.equal(await fs.readFile(path.join(dir, "cover.jpg"), "utf8"), "original cover");
    assert.equal(await fs.readFile(path.join(dir, "body-0.jpg"), "utf8"), "original body");
    assert.deepEqual(conn.prepare("SELECT title, body_md FROM drafts WHERE id = ?").get(draftId), { title: "이미지 재개 테스트", body_md: fixture.body });
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "review" });

    const complete = startImageGeneration(draftId, { onlyMissing: true, generate });
    assert.ok(complete.ok);
    await waitForJobFinal(complete.job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requested.length, 1, "complete images must not call the generator");

    const full = startImageGeneration(draftId, { generate });
    assert.ok(full.ok);
    await waitForJobFinal(full.job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(requested[1], [-1, 0, 2, 4], "manual full regeneration keeps its existing behavior");
  } finally {
    removeJob(jobKey("thumbnails", draftId));
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testStripUnlockHint() {
  const { stripUnlockHint } = await import("../src/lib/naver-auto-login");
  const base = "네이버 아이디 보호조치/이용 제한이 걸렸습니다. 자동 로그인을 잠급니다.";
  for (const hint of [
    "네이버에 직접 로그인해 보호조치·인증을 해제한 뒤 npm run naver:login 으로 세션을 다시 저장하세요.",
    "대시보드의 '로그인 창 열기'(또는 npm run naver:login)로 직접 로그인해 보호조치·인증을 해제하면 세션이 다시 저장됩니다.",
    "네이버 고객센터를 통해 보호조치를 해제한 뒤 대시보드에서 '보호조치 해제됨'을 확인하면 자동 로그인이 다시 시도됩니다.",
  ]) {
    assert.equal(stripUnlockHint(`${base} ${hint}`), base);
  }
  assert.equal(stripUnlockHint("자동 로그인 연속 실패 3회"), "자동 로그인 연속 실패 3회");
}

async function testImageRestoreReviewDone() {
  // 예약 등록 점검이 검토 완료 글의 빠진 이미지를 스스로 채울 때: 채워지면 검토 완료로 돌아가야 다음 등록에 실린다.
  const conn = db();
  const { topicId, draftId, dir } = await createResumeFixture("review_done", ["정상", "파일 없음"]);
  const url = (name: string) => `/api/drafts/${draftId}/thumbnails/images/${name}`;
  try {
    await fs.writeFile(path.join(dir, "cover.jpg"), "cover");
    await fs.writeFile(path.join(dir, "body-0.jpg"), "body");
    conn.prepare("INSERT INTO draft_body_images (draft_id, payload) VALUES (?, ?)").run(draftId, JSON.stringify({
      images: [
        { sectionIndex: -1, heading: "", status: "done", imageUrl: url("cover.jpg") },
        { sectionIndex: 0, heading: "정상", status: "done", imageUrl: url("body-0.jpg") },
        { sectionIndex: 1, heading: "파일 없음", status: "done", imageUrl: url("gone.jpg") },
      ],
    }));
    assert.ok(reviewCompletionIssues(topicId).length > 0);
    let fail = true;
    const generate: NonNullable<NonNullable<Parameters<typeof startImageGeneration>[1]>["generate"]> = async function* (_context, sections) {
      for (const section of sections) {
        if (fail) {
          yield { sectionIndex: section.sectionIndex, heading: section.heading, status: "failed", error: "테스트 실패" };
          continue;
        }
        const name = `new-${section.sectionIndex}.jpg`;
        await fs.writeFile(path.join(dir, name), "generated");
        yield { sectionIndex: section.sectionIndex, heading: section.heading, status: "done", imageUrl: url(name) };
      }
    };
    const failed = startImageGeneration(draftId, { onlyMissing: true, restoreReviewDone: true, generate });
    assert.ok(failed.ok);
    await waitForJobFinal(failed.job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "review" }, "still missing → stays in review");

    fail = false;
    const fixed = startImageGeneration(draftId, { onlyMissing: true, restoreReviewDone: true, generate });
    assert.ok(fixed.ok);
    await waitForJobFinal(fixed.job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reviewCompletionIssues(topicId), []);
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(topicId), { status: "review_done" });
  } finally {
    removeJob(jobKey("thumbnails", draftId));
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testImageResumeProgress() {
  const conn = db();
  const { topicId, draftId, dir } = await createResumeFixture("review", ["정상", "첫 복구", "나중 복구"]);
  const url = (name: string) => `/api/drafts/${draftId}/thumbnails/images/${name}`;
  try {
    await fs.writeFile(path.join(dir, "kept.jpg"), "keep me");
    conn.prepare("INSERT INTO draft_body_images (draft_id, payload) VALUES (?, ?)").run(draftId, JSON.stringify({
      images: [{ sectionIndex: 0, heading: "정상", status: "done", imageUrl: url("kept.jpg") }],
    }));
    const first = startImageGeneration(draftId, {
      onlyMissing: true,
      generate: async function* (_context, sections) {
        assert.deepEqual(sections.map((section) => section.sectionIndex), [-1, 1, 2]);
        yield { ...sections[0], status: "failed", imageUrl: undefined, error: "temporary error" };
        await fs.writeFile(path.join(dir, "recovered.jpg"), "first recovery");
        yield { ...sections[1], status: "done", imageUrl: url("recovered.jpg") };
        throw new Error("interrupted generator");
      },
    });
    assert.ok(first.ok);
    await assert.rejects(waitForJobFinal(first.job), /interrupted generator/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(await fs.readFile(path.join(dir, "kept.jpg"), "utf8"), "keep me");
    assert.equal(await fs.readFile(path.join(dir, "recovered.jpg"), "utf8"), "first recovery");
    const second = startImageGeneration(draftId, {
      onlyMissing: true,
      generate: async function* (_context, sections) {
        assert.deepEqual(sections.map((section) => section.sectionIndex), [-1, 2]);
        for (const section of sections) {
          const name = `last-${section.sectionIndex}.jpg`;
          await fs.writeFile(path.join(dir, name), "last recovery");
          yield { sectionIndex: section.sectionIndex, heading: section.heading, status: "done", imageUrl: url(name) };
        }
      },
    });
    assert.ok(second.ok);
    await waitForJobFinal(second.job);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reviewCompletionIssues(topicId), []);
  } finally {
    removeJob(jobKey("thumbnails", draftId));
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testAutopilotImageRecovery() {
  const conn = db();
  const dailyBefore = conn.prepare("SELECT value FROM settings WHERE key = 'daily_publish_count'").get() as { value: string } | undefined;
  const logStart = (conn.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM operation_logs").get() as { id: number }).id;
  const failed = await createResumeFixture("review", []);
  const late = await createResumeFixture("thumbnailing", []);
  const topicIds = [failed.topicId, late.topicId];
  const draftIds = [failed.draftId, late.draftId];
  let recoverFailing = false;
  const imageCalls: number[] = [];
  const suggestions: number[] = [];
  const newDrafts: number[] = [];
  const services: NonNullable<Parameters<typeof runAutopilotOnce>[0]> = {
    startDraftGeneration(topicId) {
      newDrafts.push(topicId);
      const draftId = Number(conn.prepare("INSERT INTO drafts (topic_id, title, body_md) VALUES (?, 'new draft', 'new body')").run(topicId).lastInsertRowid);
      draftIds.push(draftId);
      conn.prepare("UPDATE topics SET status = 'thumbnailing' WHERE id = ?").run(topicId);
      const job = getOrCreateJob(jobKey("draft", topicId), "draft").job;
      emitFinal(job, "done", "done", { draft_id: draftId });
      return { ok: true, job, created: true };
    },
    startImageGeneration(draftId, options) {
      assert.equal(options?.onlyMissing, true);
      imageCalls.push(draftId);
      return startImageGeneration(draftId, {
        ...options,
        generate: async function* (_context, sections) {
          for (const section of sections) {
            if (draftId === failed.draftId && !recoverFailing) {
              yield { ...section, status: "failed", error: "retry later" };
            } else {
              const dir = dataPath("thumbnails", String(draftId));
              await fs.mkdir(dir, { recursive: true });
              await fs.writeFile(path.join(dir, "test.jpg"), "image");
              yield { ...section, status: "done", imageUrl: `/api/drafts/${draftId}/thumbnails/images/test.jpg` };
            }
          }
        },
      });
    },
    async waitForGenerationJob(job) { await waitForJobFinal(job); },
    async runSuggest(need) {
      assert.equal(typeof need, "number", "full mode requests an exact total");
      if (typeof need !== "number") return [];
      suggestions.push(need);
      const added: number[] = [];
      for (let i = 0; i < need; i++) {
        const id = Number(conn.prepare("INSERT INTO topics (title, category, status) VALUES ('replacement', '생활건강::몸 건강정보', 'queued')").run().lastInsertRowid);
        topicIds.push(id);
        added.push(id);
      }
      return added;
    },
    async runPublishViaJob() { return { success: 0, failed: 0, total: 0 }; },
  };
  try {
    conn.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('daily_publish_count', '2')").run();
    const before = getAutopilotPreview();
    assert.equal(before.publishCandidates, 0);
    assert.equal(before.plan.find((step) => step.type === "resume-images")?.count, 2);
    await runAutopilotOnce(services);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(suggestions, [1], "failed saved work must not block replenishment");
    assert.deepEqual(imageCalls, [failed.draftId, late.draftId, draftIds[2]]);
    assert.deepEqual(newDrafts, [topicIds[2]], "saved drafts must never be rewritten");
    assert.deepEqual(conn.prepare("SELECT body_md FROM drafts WHERE id = ?").get(late.draftId), { body_md: late.body });
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(late.topicId), { status: "review_done" });
    assert.equal(getAutopilotPreview().publishCandidates, 2);

    // Ready stock fills the budget, so another run must not drain incomplete backlog.
    await runAutopilotOnce(services);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(suggestions, [1]);
    assert.equal(imageCalls.filter((id) => id === failed.draftId).length, 1);
    assert.equal(imageCalls.filter((id) => id === late.draftId).length, 1);
    recoverFailing = true;
    conn.prepare("UPDATE settings SET value = '3' WHERE key = 'daily_publish_count'").run();
    await runAutopilotOnce(services);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reviewCompletionIssues(failed.topicId), []);
    assert.deepEqual(suggestions, [1]);
    assert.equal(newDrafts.length, 1);

    // A completed draft left queued is reused, and preview must not promise a rewrite.
    conn.prepare("UPDATE topics SET status = 'queued' WHERE id = ?").run(failed.topicId);
    const completedPreview = getAutopilotPreview();
    assert.equal(completedPreview.plan.find((step) => step.type === "draft-images")?.count, 0);
    assert.equal(completedPreview.plan.find((step) => step.type === "resume-images")?.count, 1);
    const callsBefore = imageCalls.length;
    await runAutopilotOnce(services);
    assert.equal(imageCalls.length, callsBefore);
    assert.equal(newDrafts.length, 1);
    assert.deepEqual(conn.prepare("SELECT status FROM topics WHERE id = ?").get(failed.topicId), { status: "review_done" });

    // A later topic's live job must be detected before starting the first topic's recovery.
    conn.prepare("DELETE FROM draft_body_images WHERE draft_id = ?").run(failed.draftId);
    conn.prepare("UPDATE topics SET status = 'review' WHERE id = ?").run(failed.topicId);
    const liveDraft = getOrCreateJob(jobKey("draft", late.topicId), "draft").job;
    try {
      await runAutopilotOnce(services);
      assert.equal(imageCalls.length, callsBefore);
      assert.deepEqual(suggestions, [1]);
    } finally {
      emitFinal(liveDraft, "cancelled", "cancelled", { message: "test cleanup" });
      removeJob(liveDraft.key);
    }

    // A timed-out waiter must not release the running image job or create replacement work.
    removeJob(jobKey("thumbnails", failed.draftId));
    let timedOutJob: ReturnType<typeof getOrCreateJob>["job"] | undefined;
    let timedOutLease: ReturnType<typeof tryAcquireDraftImageLock> = null;
    let pendingRun: ReturnType<typeof runAutopilotOnce> | undefined;
    try {
      pendingRun = runAutopilotOnce({
        ...services,
        startImageGeneration(draftId) {
          assert.equal(draftId, failed.draftId);
          timedOutLease = tryAcquireDraftImageLock(draftId, "test timeout");
          assert.ok(timedOutLease);
          timedOutJob = getOrCreateJob(jobKey("thumbnails", draftId), "thumbnails").job;
          return { ok: true, job: timedOutJob, created: true };
        },
        async waitForGenerationJob() { throw new Error("test wait timed out"); },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(timedOutJob?.status, "running");
      assert.equal(currentDraftImageOperation(failed.draftId), "test timeout");
      assert.equal(newDrafts.length, 1);
      assert.deepEqual(suggestions, [1]);
    } finally {
      if (timedOutJob) {
        emitFinal(timedOutJob, "cancelled", "cancelled", { message: "test cleanup" });
        removeJob(timedOutJob.key);
      }
      if (timedOutLease) releaseDraftImageLock(timedOutLease);
      await pendingRun;
    }
  } finally {
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const id of topicIds) {
      removeJob(jobKey("draft", id));
      conn.prepare("DELETE FROM topics WHERE id = ?").run(id);
    }
    for (const id of draftIds) removeJob(jobKey("thumbnails", id));
    if (dailyBefore) conn.prepare("UPDATE settings SET value = ? WHERE key = 'daily_publish_count'").run(dailyBefore.value);
    else conn.prepare("DELETE FROM settings WHERE key = 'daily_publish_count'").run();
    conn.prepare("DELETE FROM operation_logs WHERE id > ?").run(logStart);
  }
}

function testGenerationJobReuse() {
  const topicId = 910001;
  const draftId = 910002;
  const draftKey = jobKey("draft", topicId);
  const imageKey = jobKey("thumbnails", draftId);
  const draftJob = getOrCreateJob(draftKey, "draft").job;
  const imageJob = getOrCreateJob(imageKey, "thumbnails").job;
  try {
    const draftResult = startDraftGeneration(topicId);
    assert.ok(draftResult.ok);
    assert.equal(draftResult.created, false);
    assert.equal(draftResult.job, draftJob);

    const imageResult = startImageGeneration(draftId);
    assert.ok(imageResult.ok);
    assert.equal(imageResult.created, false);
    assert.equal(imageResult.job, imageJob);
  } finally {
    emitFinal(draftJob, "cancelled", "cancelled", { message: "테스트 정리" });
    emitFinal(imageJob, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(draftKey);
    removeJob(imageKey);
  }
}

function testDraftGenerationStateGuard() {
  const conn = db();
  const topic = conn
    .prepare(
      `INSERT INTO topics (title, keyword, category, difficulty, status)
       VALUES (?, ?, ?, 1, 'review')`
    )
    .run("생성 상태 가드", "생성가드", "생활건강::몸 건강정보");
  const topicId = Number(topic.lastInsertRowid);
  try {
    const result = startDraftGeneration(topicId);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.status, 409);
    const missingImage = startImageGeneration(99999999);
    assert.equal(missingImage.ok, false);
    if (!missingImage.ok) assert.equal(missingImage.status, 404);
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

async function testAutopilotGenerationBoundary() {
  const source = await fs.readFile(path.join(process.cwd(), "src", "lib", "autopilot.ts"), "utf8");
  assert.match(source, /startDraftGeneration\(id\)/);
  assert.match(source, /startImageGeneration\(draft\.draft_id, \{ onlyMissing: true \}\)/);
  assert.doesNotMatch(source, /selfFetch\(["'`]\/api\/draft\//);
  assert.doesNotMatch(source, /selfFetch\(["'`]\/api\/drafts\/.*thumbnails/);
  assert.doesNotMatch(source, /consumeSse/);
  assert.match(source, /err instanceof GenerationTimeoutError\) run\.paused = true/);
  assert.match(source, /await drainOwnedGeneration\(generation\)/);
}

function testSseClientParser() {
  const parser = new SseParser();
  assert.deepEqual(parser.push('event: progress\r\ndata: {"done":'), []);
  const first = parser.push('1}\r\n\r\nevent: partial\ndata: {"message":"일부 실패"}\n\n');
  assert.equal(first.length, 2);
  assert.equal(first[0].type, "progress");
  assert.deepEqual(first[0].data, { done: 1 });
  assert.equal(first[1].type, "partial");

  const multiline = parser.push('event: done\ndata: {"total":\ndata: 2}\n\n');
  assert.equal(multiline[0].type, "done");
  assert.deepEqual(multiline[0].data, { total: 2 });

  assert.deepEqual(parser.push('event: error\ndata: {"message":"boom"}'), []);
  const final = parser.finish();
  assert.equal(final[0].type, "error");
  assert.deepEqual(final[0].data, { message: "boom" });
}

async function testUiAccessibilityContracts() {
  const root = process.cwd();
  const [editPage, neighborsPage, sessionControl, errorPage, globalError, loadingPage, notFoundPage, topicCard, regenerateRoute] = await Promise.all([
    fs.readFile(path.join(root, "src/app/[account]/edit/[id]/page.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/[account]/neighbors/page.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/naver-session-control.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/error.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/global-error.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/loading.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/not-found.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/home/topic-card.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/drafts/[id]/body-images/regenerate/route.ts"), "utf8"),
  ]);
  assert.match(editPage, /role="dialog"/);
  assert.match(editPage, /aria-modal="true"/);
  assert.match(editPage, /event\.key === "Escape"/);
  assert.match(neighborsPage, /role="tablist"/);
  assert.match(neighborsPage, /role="tabpanel"/);
  assert.match(neighborsPage, /aria-selected=\{selected\}/);
  // 자동 저장은 localStorage를 읽은 뒤·첫 동기화(입력한 적 없는 칸은 서버 값 채택) 뒤에만 켜진다.
  assert.match(neighborsPage, /localStorage\.getItem\(accountStorageKey\(account, storageKey\)\) === null/);
  assert.match(neighborsPage, /if \(!scheduleSynced \|\| pendingSchedules\.length === 0\) return;/);
  assert.ok(
    neighborsPage.indexOf("const [storageReady, setStorageReady]") > neighborsPage.lastIndexOf("usePersistedState("),
    "storageReady timer must be registered after every persisted input"
  );
  assert.match(sessionControl, /htmlFor="naver-credential-id"/);
  assert.match(errorPage, /unstable_retry/);
  assert.match(errorPage, /onClick=\{retry \?\? unstable_retry\}/);
  assert.match(globalError, /onClick=\{retry \?\? unstable_retry\}/);
  assert.match(globalError, /<html lang="ko">/);
  assert.match(loadingPage, /role="status"/);
  assert.match(notFoundPage, /href="\/"/);
  assert.match(topicCard, /group-focus-within:opacity-100/);
  assert.match(regenerateRoute, /if \(result\.status !== "done"\)/);
  assert.ok(
    regenerateRoute.indexOf('if (result.status !== "done")') < regenerateRoute.indexOf('SELECT payload FROM draft_body_images'),
    "failed regeneration must return before overwriting cached payload"
  );
}

function testHomePureHelpers() {
  const topic = (id: number, status: TopicRow["status"], category = UI_SUGGEST_CATEGORIES[0]): TopicRow => ({
    id,
    title: `주제 ${id}`,
    keyword: `키워드 ${id}`,
    category,
    difficulty: 1,
    status,
    draft_id: null,
    scheduled_at: null,
    schedule_status: null,
    reservation_block_reason: null,
    naver_post_url: null,
    topic_source: null,
    topic_intent: null,
    topic_cluster: null,
    topic_strategy: null,
    suggestion_score: null,
    suggestion_reason: null,
    competition_score: null,
    competition_summary: null,
  });
  const topics = [topic(1, "queued"), topic(2, "review"), topic(3, "archived")];
  const grouped = groupBySection(topics);
  // 빈 카테고리 그룹은 만들지 않는다(카테고리별 추천 버튼 제거, 2026-09-25).
  assert.deepEqual(grouped.candidates.map((group) => group.category), [...new Set([topics[0].category, topics[1].category])]);
  assert.deepEqual(grouped.candidates[0].items.map((item) => item.id), [2, 1]);
  assert.equal(sectionOf("archived"), null);
  assert.deepEqual(filterTopics(topics, "키워드 2", "all", "all").map((item) => item.id), [2]);
  assert.equal(publishStepLabel("fill-title"), "제목 입력");
  assert.ok(publishStepPercent("click-final-publish") > publishStepPercent("navigate"));
}

async function testHomeModuleBoundaries() {
  const root = process.cwd();
  const homeDir = path.join(root, "src", "app", "home");
  const files = (await fs.readdir(homeDir)).filter((file) => /\.(ts|tsx)$/.test(file));
  for (const file of files) {
    const source = await fs.readFile(path.join(homeDir, file), "utf8");
    assert.doesNotMatch(source, /from ["'][^"']*home-client["']/, `${file} must not import HomeClient`);
  }
  const homeClient = await fs.readFile(path.join(root, "src", "app", "home-client.tsx"), "utf8");
  assert.match(homeClient, /const creatingRef = useRef/);
  assert.match(homeClient, /const \[publishProgressMap, setPublishProgressMap\]/);
  assert.doesNotMatch(homeClient, /function PublishButton\(/);
  assert.doesNotMatch(homeClient, /function TopicCard\(/);
  const page = await fs.readFile(path.join(root, "src", "app", "[account]", "page.tsx"), "utf8");
  assert.match(page, /import type \{ TopicRow \} from "\.\.\/home\/types"/);

  const [publishControl, preflightRoute, draftGeneration, imageGeneration, backupScript] = await Promise.all([
    fs.readFile(path.join(homeDir, "publish-control.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/publish/preflight/route.ts"), "utf8"),
    fs.readFile(path.join(root, "src/lib/draft-generation.ts"), "utf8"),
    fs.readFile(path.join(root, "src/lib/image-generation.ts"), "utf8"),
    fs.readFile(path.join(root, "scripts/backup.ts"), "utf8"),
  ]);
  assert.match(publishControl, /pendingScheduleCount/);
  assert.match(preflightRoute, /미처리 예약/);
  assert.ok(
    draftGeneration.indexOf("await llmStream.finalMessage()") < draftGeneration.indexOf('DELETE FROM drafts WHERE topic_id = ?'),
    "old drafts must be deleted only after generation succeeds"
  );
  assert.doesNotMatch(imageGeneration, /DELETE FROM draft_body_images/);
  assert.match(backupScript, /\^\\d\{8\}-\\d\{6\}\$/);
}

function testTopicStrategyScoring() {
  // 키워드의 정보성 표지가 제목보다 먼저다(2026-11-04).
  assert.equal(inferTopicIntent("바나나 효능과 부작용 알아봐요", "바나나 효능"), "benefit");
  assert.equal(inferTopicIntent("모과차 효능, 목 칼칼한 환절기에 마셔볼까", "모과차 효능"), "benefit");
  assert.equal(inferTopicIntent("바나나 효능과 부작용 알아봐요", null), "side_effect");
  assert.equal(inferTopicIntent("김장봉투 고르는 기준, 김치 소분할 때", "김장봉투"), "comparison");

  const result = scoreTopicSuggestion({
    title: "바나나 보관방법 갈변 막는 법",
    keyword: "바나나 보관방법",
    category: "생활건강::몸 건강정보",
    rationale: "자동완성에서 보관 의도가 확인됨",
    trends: [{ text: "바나나", source: "datalab-food", meta: "식품 인기 3위" }],
    longtails: ["바나나 효능", "바나나 보관방법", "바나나 칼로리"],
    existing: [
      { title: "바나나 효능 부작용 정리", keyword: "바나나 효능", category: "생활건강::몸 건강정보" },
    ],
    competition: { opportunityScore: 62, summary: "경쟁 보통: 상위 10개 중 키워드일치 2, 의도일치 1" },
  });

  assert.equal(result.intent, "storage");
  assert.equal(result.cluster, "바나나");
  assert.equal(result.strategy, "trend");
  assert.match(result.source, /autocomplete/);
  assert.ok(result.score >= 70);

  // 검색량·광고경쟁 가중 — 종전에는 최종 선별 점수에 수요가 전혀 반영되지 않아
  // 8월 발행의 41%가 월 500 미만 키워드였다. 스윗스팟(2k~20k)·경쟁 낮음이 앞서야 한다.
  const base = {
    title: "바나나 보관방법 갈변 막는 법",
    keyword: "바나나 보관방법",
    category: "생활건강::몸 건강정보",
    trends: [] as { text: string }[],
    longtails: [] as string[],
    existing: [] as { title: string; keyword: string | null; category: string }[],
  };
  const sweetSpot = scoreTopicSuggestion({ ...base, volume: { monthlyTotal: 5_400, compIdx: "낮음" } });
  const tiny = scoreTopicSuggestion({ ...base, volume: { monthlyTotal: 120, compIdx: "높음" } });
  const noVolume = scoreTopicSuggestion({ ...base });
  assert.ok(sweetSpot.score > noVolume.score, "스윗스팟 검색량은 가산돼야 한다");
  assert.ok(tiny.score < noVolume.score, "무수요·경쟁 높음은 감점돼야 한다");
  assert.equal(sweetSpot.score - noVolume.score, 16); // 수요 +10, 경쟁 낮음 +6
  assert.equal(noVolume.score - tiny.score, 18); // 수요 -10, 경쟁 높음 -8
  assert.match(sweetSpot.reason, /검색량 월 5,400/);
  assert.match(sweetSpot.reason, /광고경쟁 낮음/);
  // compIdx가 없으면(자동완성 출처) 수요 가중만 반영된다.
  const noComp = scoreTopicSuggestion({ ...base, volume: { monthlyTotal: 5_400, compIdx: null } });
  assert.equal(noComp.score - noVolume.score, 10);
  assert.doesNotMatch(noComp.reason, /광고경쟁/);

  // 정보성/경험성 의도 구분 — 정보성은 두괄식 도입, 경험성은 체험 서사가 무기다.
  for (const intent of ["benefit", "side_effect", "cause", "how_to", "storage", "comparison"]) {
    assert.equal(isInformationalIntent(intent), true, `${intent}는 정보성이어야 한다`);
  }
  for (const intent of ["review", "psychology", "seasonal", "general", "후기"]) {
    assert.equal(isInformationalIntent(intent), false, `${intent}는 경험성이어야 한다`);
  }
}

function testSuggestionCategoryGuard() {
  const requested = ["생활건강::몸 건강정보"];
  assert.equal(validCategory("생활건강::몸 건강정보", requested), requested[0]);
  assert.equal(validCategory("리빙::리빙 정보", requested), requested[0]);
  assert.equal(validCategory("알 수 없는 카테고리", requested), requested[0]);
  // 대상이 여럿이면 모르는 카테고리를 첫 카테고리로 몰지 않고 제외한다(하위 이름이 맞으면 그쪽).
  const several = ["생활건강::몸 건강정보", "리빙::리빙 정보"];
  assert.equal(resolveSuggestionCategory("알 수 없는 카테고리", several), null);
  assert.equal(resolveSuggestionCategory("리빙 정보", several), "리빙::리빙 정보");
  assert.equal(resolveSuggestionCategory("생활건강::몸 건강정보", several), several[0]);
}

async function testSuggestionCountGuard() {
  const response = await suggestTopics(new Request("http://localhost/api/topics/suggest", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count: 11 }),
  }));
  assert.equal(response.status, 400);
}

function testBlogCompetitionScoring() {
  const html = [
    '<a class="title_link">바나나 효능 부작용 정리</a>',
    '<a class="title_link">바나나 보관방법 갈변 막는 법</a>',
    '<a class="title_link">바나나 냉장보관 해도 될까</a>',
    '{"source":"네이버 블로그","title":"<mark>바나나</mark> 냉동 보관 팁","titleHref":"https://blog.naver.com/a/1"}',
  ].join("\n");
  const titles = extractBlogSearchTitles(html);
  assert.deepEqual(titles, [
    "바나나 효능 부작용 정리",
    "바나나 보관방법 갈변 막는 법",
    "바나나 냉장보관 해도 될까",
    "바나나 냉동 보관 팁",
  ]);

  const result = scoreBlogCompetition({
    query: "바나나 보관방법",
    title: "바나나 보관방법 갈변 막는 법",
    keyword: "바나나 보관방법",
    titles,
  });
  assert.ok(result.opportunityScore < 65);
  assert.match(result.summary, /경쟁/);
}

function testTopicPortfolioSelection() {
  const items = [
    { category: "A", strategy: "trend" as const, score: 80, id: "trend" },
    { category: "A", strategy: "longtail" as const, score: 75, id: "longtail" },
    { category: "A", strategy: "evergreen" as const, score: 70, id: "evergreen" },
    { category: "A", strategy: "trend" as const, score: 95, id: "trend2" },
  ];
  const picked = selectTopicPortfolio(items, 3);
  assert.equal(picked.length, 3);
  assert.ok(picked.some((item) => item.strategy === "trend"));
  assert.ok(new Set(picked.map((item) => item.strategy)).size >= 2);

  // 카테고리별 차등 배분(Record) — 카테고리마다 다른 몫을 적용한다.
  const mixed = [
    ...items,
    { category: "B", strategy: "trend" as const, score: 90, id: "b-trend" },
    { category: "B", strategy: "longtail" as const, score: 60, id: "b-longtail" },
  ];
  const perCategory = selectTopicPortfolio(mixed, { A: 2, B: 1 });
  assert.equal(perCategory.filter((item) => item.category === "A").length, 2);
  assert.equal(perCategory.filter((item) => item.category === "B").length, 1);
  // 배분에 없는 카테고리는 0으로 취급해 아무것도 뽑지 않는다.
  assert.equal(selectTopicPortfolio(mixed, { A: 1 }).length, 1);
}

// 성과 기반 차등 배분 — 저성과 카테고리는 몫이 줄고, 상한 카테고리는 주 1~2건으로 묶인다.
function testCategoryAllocation() {
  // 2026-11-27에 더한 카테고리는 뺀다 — 아래 수치(상한 교착 재현 등)는 그 전 여섯 카테고리의 실측 이력이다.
  const cats = SUGGEST_CATEGORIES.filter((cat) => !OPTIONAL_CATEGORIES.includes(cat));
  const weightSum = cats.reduce((sum, c) => sum + categorySuggestWeight(c), 0);
  const alloc = allocateCategoryCounts(cats, 3);
  // 총량은 가중치 합에 비례한다 — 가중치 1.0 카테고리가 perCategory개를 받는 기준을 유지.
  const total = cats.reduce((sum, c) => sum + alloc[c], 0);
  assert.equal(total, Math.round(3 * weightSum));
  assert.equal(alloc["생활건강::몸 건강정보"], 3);
  assert.equal(alloc["생활건강::부모님 건강"], 3);
  // 마음건강 심리(0.3)·꿈 심리(0.35)는 실측 조회수가 낮아 몫을 깎는다.
  // 0.30 대 0.35는 한 회차의 정수 몫으로는 갈라지지 않는다 — 순서는 아래 누적 수렴 검증이 본다.
  assert.ok(alloc["생활건강::마음건강 심리"] < 3);
  assert.ok(alloc["생활건강::마음건강 심리"] <= alloc["생활건강::꿈 심리"]);
  // perCategory=0이면 전부 0.
  assert.deepEqual(allocateCategoryCounts(["생활건강::꿈 심리"], 0), { "생활건강::꿈 심리": 0 });

  // 회귀 방어 ① 반올림 누수 — 종전 Math.round(base*weight)는 base=3에서 0.5를 2로 부풀렸다.
  // 회차를 누적하면 실제 비중이 가중치 비율에 수렴해야 한다.
  const recent: Record<string, number> = Object.fromEntries(cats.map((c) => [c, 0]));
  for (let round = 0; round < 12; round++) {
    const step = allocateCategoryCounts(cats, 3, recent);
    for (const c of cats) recent[c] += step[c];
  }
  const totalMade = cats.reduce((sum, c) => sum + recent[c], 0);
  for (const c of cats) {
    const actualShare = recent[c] / totalMade;
    const targetShare = categorySuggestWeight(c) / weightSum;
    assert.ok(
      Math.abs(actualShare - targetShare) < 0.02,
      `${c} 실제 비중 ${actualShare.toFixed(3)} vs 목표 ${targetShare.toFixed(3)}`
    );
  }

  // 회귀 방어 ② 최소 1 하한 — 종전엔 perCategory=1 회차에서 전 카테고리가 1개씩 받아
  // 가중치가 완전히 무효화됐다. 이제 저가중치 카테고리는 그 회차를 건너뛴다.
  const thin = allocateCategoryCounts(cats, 1, recent);
  assert.ok(
    thin["생활건강::마음건강 심리"] < thin["생활건강::몸 건강정보"],
    "perCategory=1 회차에서도 가중치가 살아 있어야 한다"
  );

  // 회귀 방어 ③ 과대 표현 상계 — 이미 목표 점유율을 넘긴 카테고리는 다음 회차 몫이 0이 된다.
  const skewed: Record<string, number> = Object.fromEntries(cats.map((c) => [c, 0]));
  skewed["생활건강::마음건강 심리"] = 20;
  assert.equal(allocateCategoryCounts(cats, 3, skewed)["생활건강::마음건강 심리"], 0);

  // 단일 카테고리 수동 요청은 과거 실적에 눌리지 않는다(사용자가 명시적으로 그 몫을 원한 것).
  const single = allocateCategoryCounts(["생활건강::마음건강 심리"], 3, skewed);
  assert.ok(single["생활건강::마음건강 심리"] > 0);

  assert.equal(categoryWeeklyCap("생활건강::꿈 심리"), 1);
  assert.equal(categoryWeeklyCap("생활건강::마음건강 심리"), 2);
  assert.equal(categoryWeeklyCap("생활건강::몸 건강정보"), null);

  // 회귀 방어 ④ 상한 카테고리가 슬롯을 삼키는 교착 — 2026-09-02 실측 재현.
  // 주간 상한에 걸린 저가중치 카테고리는 상한 때문에 목표 점유율을 영구히 못 채워 결손 1·2위를
  // 독점한다. 상한을 배분 밖에서 깎으면 그 슬롯이 전부 증발해 추천이 0건이 됐다.
  const deadlock: Record<string, number> = {
    "생활건강::몸 건강정보": 13,
    "생활건강::생활건강 가이드": 12,
    "리빙::리빙 정보": 13,
    "생활건강::부모님 건강": 13,
    "생활건강::마음건강 심리": 2,
    "생활건강::꿈 심리": 1,
  };
  // 최근 7일 생성량이 상한과 같아 남은 몫 0 — 두 카테고리는 이번 회차에 뽑을 수 없다.
  const exhausted = { "생활건강::마음건강 심리": 0, "생활건강::꿈 심리": 0 };
  const rescued = allocateCategoryCounts(cats, 1, deadlock, exhausted);
  const rescuedTotal = cats.reduce((sum, c) => sum + rescued[c], 0);
  assert.equal(rescuedTotal, Math.round(1 * weightSum), "상한 소진분의 슬롯은 다른 카테고리로 흘러야 한다");
  assert.equal(rescued["생활건강::꿈 심리"], 0);
  assert.equal(rescued["생활건강::마음건강 심리"], 0);
  // 가장 뒤처진 가중치 1.0 카테고리(생활건강 가이드 12건)가 가장 많이 받는다.
  assert.ok(rescued["생활건강::생활건강 가이드"] >= rescued["생활건강::몸 건강정보"]);

  // 상한이 0이 아니라 일부 남은 경우엔 그 몫까지만 받는다.
  const partial = allocateCategoryCounts(cats, 2, deadlock, { "생활건강::꿈 심리": 1, "생활건강::마음건강 심리": 0 });
  assert.equal(partial["생활건강::꿈 심리"], 1);
  assert.equal(partial["생활건강::마음건강 심리"], 0);
  assert.equal(cats.reduce((sum, c) => sum + partial[c], 0), Math.round(2 * weightSum));

  // limits를 안 주면 종전 동작과 완전히 같아야 한다(가중치 수렴 로직 회귀 방어).
  assert.deepEqual(allocateCategoryCounts(cats, 3, deadlock, {}), allocateCategoryCounts(cats, 3, deadlock));
}

// 카테고리 정의의 단일 진실 원천 정합성 — 옵션/가이드/테마가 서로 어긋나면 발행이 조용히 깨진다.
function testCategoryDefinitionsConsistent() {
  for (const cat of CATEGORY_OPTIONS) {
    assert.ok(CATEGORY_GUIDES[cat], `가이드 없는 카테고리 옵션: ${cat}`);
  }
  for (const cat of SUGGEST_CATEGORIES) {
    assert.ok(CATEGORY_OPTIONS.includes(cat as (typeof CATEGORY_OPTIONS)[number]), `옵션에 없는 추천 카테고리: ${cat}`);
    assert.ok(categoryTheme(cat), `테마 없는 추천 카테고리: ${cat}`);
  }
  // 화면 필터용 목록은 추천 대상과 순서까지 일치해야 한다.
  assert.deepEqual(UI_SUGGEST_CATEGORIES, [...SUGGEST_CATEGORIES]);
  // 꿈 소재는 마음건강 심리에서 분리됐다 — 가이드가 다시 끌어오면 안 된다.
  assert.match(CATEGORY_GUIDES["생활건강::마음건강 심리"], /꿈 심리/);
  assert.match(CATEGORY_GUIDES["생활건강::꿈 심리"], /수면/);
  // 카테고리별 색상 스타일이 폴백(생활건강 일반)으로 새지 않아야 한다.
  assert.equal(categoryStyle("생활건강::꿈 심리").label, "꿈 심리");
  assert.equal(categoryStyle("생활건강::부모님 건강").label, "부모님 건강");
}

function testContentQuality() {
  const body = [
    "안녕하세요.",
    "오늘도 건강한 하루를 이야기하는",
    "테스트블로거입니다.",
    "마른기침 원인이 궁금해서 찾아오신 분들이 많습니다.",
    "저도 직접 오래가는 기침을 겪어 확인할 부분을 기록했습니다.",
    "",
    "## 마른기침 원인",
    "건조한 공기와 후비루가 흔한 원인입니다.",
    "",
    ":::quote",
    "기침은 기간과 동반 증상을 함께 봐야 합니다.",
    ":::",
    "",
    "## 집에서 할 수 있는 관리",
    "실내 습도를 조절하고 따뜻한 물을 조금씩 마십니다.",
    "",
    ":::quote",
    "따뜻한 물을 조금씩 자주 마셨습니다.",
    ":::",
    "",
    "## 병원에 가야 하는 경우",
    "2주 이상 지속되면 전문의 상담을 권합니다.",
    "질병관리청 자료를 참고하면 증상 지속 기간을 함께 확인하는 것이 좋습니다.",
    "",
    ":::quote",
    "오래가면 혼자 판단하지 않는 게 중요합니다.",
    ":::",
    "",
    "## 마무리",
    "마른기침은 원인이 다양해 몸 상태를 살피는 게 중요합니다.",
  ].join("\n");

  const candidates = buildTitleCandidates({ title: "마른기침 원인과 관리법", keyword: "마른기침 원인", bodyMd: body });
  assert.ok(candidates.length >= 3);
  assert.ok(candidates[0].score >= candidates[candidates.length - 1].score);

  const report = analyzeDraftQuality({ title: "마른기침 원인과 관리법", keyword: "마른기침 원인", bodyMd: body });
  assert.ok(report.overallScore >= 60);
  assert.ok(report.checks.some((check) => check.label === "근거/안전"));
  assert.ok(Array.isArray(report.recommendations));
  // AI 티 패턴 검사 — 구어 어미 남발 + 첫째/둘째 나열이 bad로 잡혀야 한다
  const aiTellBody = body + "\n\n좋더라고요.\n편하더라고요.\n낫더라고요.\n싸더라고요.\n**첫째, 습도.** 관리가 중요합니다. 둘째, 수분 섭취입니다.";
  const aiTellReport = analyzeDraftQuality({ title: "마른기침 원인과 관리법", keyword: "마른기침 원인", bodyMd: aiTellBody });
  const aiTellCheck = aiTellReport.checks.find((c) => c.label === "AI 티 패턴");
  assert.ok(aiTellCheck && aiTellCheck.status === "bad", "AI tell patterns must be flagged");
  const cleanCheck = analyzeDraftQuality({ title: "마른기침 원인과 관리법", keyword: "마른기침 원인", bodyMd: body }).checks.find((c) => c.label === "AI 티 패턴");
  assert.equal(cleanCheck?.status, "good");
}

function blueprintQualityBody(): string {
  return `제가 직접 처음 시도했을 때 실패한 이유를 기록했습니다.

## 처음 실패한 장면
당시 양을 잘못 잡아 불편을 직접 확인했습니다.

:::quote
첫 실패의 조건부터 적었습니다.
:::

## 조건을 바꾼 과정
저는 원인을 살핀 뒤 한 조건만 바꿔 다시 시도했습니다.

:::quote
한 번에는 한 조건만 바꿨습니다.
:::

## 다시 확인한 차이
같은 시간에 직접 비교했고 이전보다 나았지만 한계도 느꼈습니다.

:::quote
전후를 같은 기준으로 봤습니다.
:::

## 마지막 체크리스트
직접 다시 할 때 확인할 항목입니다.

:::quote
불편하면 바로 멈추기로 했습니다.
:::

- 첫 용량 확인
- 불편 신호 기록
- 한 조건만 변경

## 마무리
제 판단은 효과가 있었던 조정만 유지하고 불편하면 중단하는 것입니다.`;
}

function testBlueprintContentQuality() {
  const structure = STRUCTURE_ARCHETYPES[1];
  const blueprint = { experienceArchetype: "실패후조정", structureArchetype: structure };
  const goodBody = blueprintQualityBody();
  const good = analyzeDraftQuality({ title: "실패 뒤 조정한 기록", keyword: "조정 기록", bodyMd: goodBody, blueprint });
  for (const label of ["소제목 구조", "시각적 호흡", "체크리스트 계약", "마무리 계약"]) {
    assert.equal(good.checks.find((check) => check.label === label)?.status, "good", `${label} must be good`);
  }
  assert.equal(good.checks.find((check) => check.label === "경험 구성")?.status, "warn", "claimed experience needs a real record");

  const warnBody = goodBody
    .replace(/\n## 다시 확인한 차이[\s\S]*?:::quote\n전후를 같은 기준으로 봤습니다\.\n:::\n/, "\n")
    .replace("- 한 조건만 변경\n", "");
  const warn = analyzeDraftQuality({ title: "실패 뒤 조정한 기록", keyword: "조정 기록", bodyMd: warnBody, blueprint });
  assert.equal(warn.checks.find((check) => check.label === "소제목 구조")?.status, "warn");
  assert.equal(warn.checks.find((check) => check.label === "시각적 호흡")?.status, "warn");
  assert.equal(warn.checks.find((check) => check.label === "체크리스트 계약")?.status, "warn");
  const fakeQuote = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace(":::quote\n", ":::quoteX\n"),
    blueprint,
  });
  assert.equal(fakeQuote.checks.find((check) => check.label === "시각적 호흡")?.status, "warn");
  const unclosedQuote = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace(":::quote\n한 번에는 한 조건만 바꿨습니다.\n:::", ":::quote\n한 번에는 한 조건만 바꿨습니다."),
    blueprint,
  });
  assert.equal(unclosedQuote.checks.find((check) => check.label === "마크다운 블록")?.status, "bad");
  const scatteredChecklist = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace("- 첫 용량 확인\n- 불편 신호 기록\n- 한 조건만 변경", "- 첫 용량 확인\n설명 문장\n- 불편 신호 기록\n다른 설명\n- 한 조건만 변경"),
    blueprint,
  });
  assert.equal(scatteredChecklist.checks.find((check) => check.label === "체크리스트 계약")?.status, "warn");
  const quoteAfterChecklist = analyzeDraftQuality({
    title: "실패 뒤 조정한 기록",
    keyword: "조정 기록",
    bodyMd: goodBody.replace(
      ":::quote\n불편하면 바로 멈추기로 했습니다.\n:::\n\n- 첫 용량 확인\n- 불편 신호 기록\n- 한 조건만 변경",
      "- 첫 용량 확인\n- 불편 신호 기록\n- 한 조건만 변경\n\n:::quote\n불편하면 바로 멈추기로 했습니다.\n:::"
    ),
    blueprint,
  });
  assert.equal(quoteAfterChecklist.checks.find((check) => check.label === "체크리스트 계약")?.status, "warn");

  const badBody = `일반 원리를 설명합니다.

## 정보
기준입니다.

:::quote
짧은 정보입니다.
:::

## 사용법
방법입니다.

## 결론
내용을 요약합니다.`;
  const bad = analyzeDraftQuality({ title: "일반 정보", keyword: null, bodyMd: badBody, blueprint });
  for (const label of ["소제목 구조", "시각적 호흡", "체크리스트 계약", "마무리 계약"]) {
    assert.equal(bad.checks.find((check) => check.label === label)?.status, "warn", `${label} is advisory`);
  }
  assert.equal(bad.checks.find((check) => check.label === "경험 구성")?.status, "good", "absence of experience must not lower quality");
  assert.equal(bad.checks.find((check) => check.label === "본문 분량")?.status, "bad", "substantially incomplete text is still reported");

  const fallback = analyzeDraftQuality({ title: "기존 초안", keyword: null, bodyMd: goodBody.replace(/\n## 마지막 체크리스트[\s\S]*?(?=\n## 마무리)/, "") });
  assert.equal(fallback.checks.find((check) => check.label === "소제목 구조")?.status, "good");
  assert.equal(fallback.checks.find((check) => check.label === "시각적 호흡")?.status, "good");
  assert.equal(fallback.checks.some((check) => check.label === "체크리스트 계약"), false);
}

function testImagePrompts() {
  const ctx = {
    draftId: 1,
    title: "마른기침 원인과 집에서 하는 관리법",
    category: "생활건강::몸 건강정보",
    bodySummary: "마른기침이 오래갈 때 건조한 공기, 후비루, 역류성 식도염 같은 원인을 살피고 집에서 할 수 있는 관리법을 정리합니다.",
  };
  const cover = buildRepresentativePrompt(ctx);
  assert.match(cover, /본문 요약/);
  assert.match(cover, /성별·연령대/);
  assert.match(cover, /특정 연령대로 고정하지 않는다/);
  assert.doesNotMatch(cover, /40~50대/);
  assert.match(cover, /글자·로고·워터마크/);

  const body = buildBodyImagePrompt(ctx, "집에서 할 수 있는 관리", "실내 습도를 조절하고 따뜻한 물을 자주 마시는 내용입니다.");
  assert.match(body, /섹션 내용 요약/);
  assert.match(body, /실내 습도/);
  assert.match(body, /대표 이미지와 똑같은 구도/);
}

function testNeighborTemplateQuality() {
  const risky = analyzeTemplateRisk("잘 보고 구독하고 갑니다. 제 블로그도 놀러오세요 :) 반사 부탁드려요");
  assert.equal(risky.level, "risky");
  assert.ok(risky.reasons.includes("상호반응 요구"));
  assert.ok(risky.reasons.includes("자기 블로그 유도"));

  const warn = analyzeTemplateRisk("잘 봤어요!");
  assert.equal(warn.level, "warn");

  const summary = summarizeTemplateRisks(["좋은 글 잘 읽었습니다. 정리해주신 내용이 도움이 됐어요.", "공감 꾹 누르고 갑니다", "반사 부탁드려요"]);
  assert.deepEqual(summary, { risky: 1, warn: 1 });
}

// 2026-09-29 '블로그어뷰징(댓글)' 보호조치: 템플릿 30종을 9월에만 1,050번 돌려 썼다.
// 댓글은 AI로만 쓰고, 만들지 못하면 고정 문구로 대신하지 않고 그 글을 건너뛴다.
async function testAiOnlyComments() {
  // 본문을 못 읽으면 LLM을 부르지도 않고 '실패'(연속 실패 차단기 대상)로 돌아온다.
  const blank = { evaluate: async () => ({ title: "", excerpt: "" }) } as unknown as Parameters<typeof composeAiComment>[0];
  const outcome = await composeAiComment(blank);
  assert.equal(outcome.kind, "failed");

  // 이전 댓글과 겹치면 겹친 문장을 알려주고 다시 만든다 — 글을 건너뛰지 않는다(2026-09-29 사용자 결정).
  const post = { evaluate: async () => ({ title: "베란다 텃밭", excerpt: "방울토마토 키우기 ".repeat(10) }) } as unknown as Parameters<typeof composeAiComment>[0];
  const seen: string[][] = [];
  const scripted = (texts: string[]) => async (_: unknown, avoid: string[] = []) => {
    seen.push(avoid);
    return texts[seen.length - 1] ?? texts[texts.length - 1];
  };
  const similarity: Record<string, number> = { 겹침1: 0.8, 겹침2: 0.7, 겹침3: 0.9, 똑같음: 1 };
  const findSimilar = (text: string) => (text in similarity ? { source: "second_blog", text: `이전-${text}`, similarity: similarity[text] } : null);
  const texts = (...words: string[]) => words.map((w) => `${w} 댓글입니다. 방울토마토 키우는 과정이 재미있네요.`);
  const key = (text: string) => text.split(" ")[0];
  const findByWord = (text: string) => findSimilar(key(text));

  const retried = await composeAiComment(post, { generate: scripted(texts("겹침1", "새문장")), findSimilar: findByWord });
  assert.equal(retried.kind, "comment");
  assert.ok(retried.kind === "comment" && retried.comment.startsWith("새문장") && retried.attempts === 2 && !retried.note);
  assert.deepEqual(seen[1], ["이전-겹침1", texts("겹침1")[0]], "겹친 이전 문장과 방금 만든 문장을 둘 다 피하라고 알린다");

  seen.length = 0;
  const stuck = await composeAiComment(post, { generate: scripted(texts("겹침1", "겹침2", "겹침3")), findSimilar: findByWord });
  assert.equal(stuck.kind, "comment", "끝까지 겹쳐도 건너뛰지 않는다");
  assert.ok(stuck.kind === "comment" && stuck.comment.startsWith("겹침2") && /0\.70/.test(stuck.note ?? ""), "가장 덜 겹치는 후보를 쓴다");
  assert.equal(seen.length, 5, "최대 5번까지 만든다");

  seen.length = 0;
  const identical = await composeAiComment(post, { generate: scripted(texts("똑같음")), findSimilar: findByWord });
  assert.equal(identical.kind, "skip", "문장부호까지 똑같은 문장만 나오면 그것만은 쓰지 않는다");
  // 러너·라우트·스케줄·UI 어디에도 템플릿 경로가 남아 있으면 안 된다.
  for (const file of [
    "src/lib/naver-neighbor-comment.ts",
    "src/lib/naver-search-comment.ts",
    "src/lib/automation-schedule.ts",
    "src/app/api/neighbors/comment/route.ts",
    "src/app/api/neighbors/search-comment/route.ts",
    "src/app/[account]/neighbors/page.tsx",
  ]) {
    const source = await fs.readFile(path.join(process.cwd(), file), "utf8");
    assert.doesNotMatch(source, /pickCommentTemplate|commentTemplates:|aiComment[:,]|템플릿 랜덤/, `${file}에 템플릿 댓글 경로가 남아 있다`);
  }
}

// 네이버 다이얼로그 문구를 '계정 차단(중단)'과 '그 블로그 개별 설정(계속)'으로 가른다.
// 2026-07-31 사고: 계정 한도 응답 후에도 15회를 더 시도해 어뷰징 경고를 받았다.
function testAccountLevelCommentBlock() {
  assert.equal(isAccountLevelCommentBlock("이미 제한된 개수의 글을 등록하여 더이상 등록할 수 없습니다."), true);
  assert.equal(isAccountLevelCommentBlock("로그인이 필요합니다."), true);
  // 이웃 한 명의 스팸 차단 설정으로 전체 작업이 멈추면 안 된다.
  assert.equal(
    isAccountLevelCommentBlock("블로그 주인이 설정한 스팸 차단에 의해 댓글이 등록되지 않습니다."),
    false
  );
  assert.equal(isAccountLevelCommentBlock("댓글을 허용하지 않는 글입니다."), false);
}

function testNeighborLikeHistory() {
  const parsed = normalizePostIdentity("https://blog.naver.com/PostView.naver?blogId=test_blog&logNo=123456789");
  assert.deepEqual(parsed, {
    blogId: "test_blog",
    logNo: "123456789",
    postUrl: "https://blog.naver.com/test_blog/123456789",
  });

  const conn = db();
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ? AND log_no = ?").run("test_blog", "123456789");
  assert.equal(hasRecentLikeHistory("test_blog", "123456789"), false);
  recordLikeHistory({
    source: "feed",
    blogId: "test_blog",
    logNo: "123456789",
    postUrl: "https://blog.naver.com/test_blog/123456789",
    status: "failed",
    message: "공감 버튼 상태 확인 실패",
  });
  // 실패만 있으면 다음 실행에서 다시 시도할 수 있어야 한다.
  assert.equal(hasRecentLikeHistory("test_blog", "123456789"), false);
  recordLikeHistory({
    source: "search",
    blogId: "test_blog",
    logNo: "123456789",
    postUrl: "https://blog.naver.com/test_blog/123456789",
    keyword: "테스트",
    status: "liked",
    message: "테스트 기록",
  });
  assert.equal(hasRecentLikeHistory("test_blog", "123456789"), true);
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ? AND log_no = ?").run("test_blog", "123456789");
}

function testNeighborCommentAttemptHistory() {
  const conn = db();
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("comment_test_blog");
  assert.equal(hasRecentSearchCommentForBlog("comment_test_blog"), false);
  recordCommentAttempt({
    source: "search",
    blogId: "comment_test_blog",
    logNo: "987654321",
    postUrl: "https://blog.naver.com/comment_test_blog/987654321",
    keyword: "테스트",
    status: "commented",
    message: "댓글 등록 완료",
    commentText: "좋은 글 잘 읽었습니다.",
  });
  assert.equal(hasRecentSearchCommentForBlog("comment_test_blog"), true);
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("comment_test_blog");
}

function testSharedCommentHistory() {
  const conn = db();
  const blogId = "shared_comment_test";
  try {
    recordCommentAttempt({ source: "neighbor", blogId, logNo: "100", status: "commented" });
    assert.equal(hasCommentedOnPost(blogId, "100"), true);
    assert.equal(hasRecentSearchCommentForBlog(blogId), false, "neighbor history must not extend the search-only blog cooldown");
    recordCommentAttempt({ source: "search", blogId, logNo: "101", status: "commented" });
    assert.equal(hasCommentedOnPost(blogId, "101"), true);
    assert.equal(hasRecentSearchCommentForBlog(blogId), true);
    for (const status of ["failed", "skipped", "no-new-post"] as const) {
      recordCommentAttempt({ source: "search", blogId, logNo: "102", status });
    }
    assert.equal(hasCommentedOnPost(blogId, "102"), false);
    assert.equal(hasCommentedOnPost("different_blog", "100"), false);
    conn.prepare("UPDATE neighbor_comment_attempt_history SET attempted_at = '2000-01-01' WHERE blog_id = ?").run(blogId);
    assert.equal(hasRecentSearchCommentForBlog(blogId), false);
    assert.equal(hasCommentedOnPost(blogId, "101"), true, "post deduplication must outlive the blog cooldown");
    conn.prepare("INSERT INTO search_comment_history (blog_id, log_no, post_url) VALUES (?, '103', 'https://blog.naver.com/test/103')").run(blogId);
    conn.prepare("INSERT INTO neighbor_comment_history (blog_id, post_log_no, post_url, post_published_at) VALUES (?, '104', 'https://blog.naver.com/test/104', '2000-01-01')").run(blogId);
    assert.equal(hasCommentedOnPost(blogId, "103"), true, "older search-only records remain protected");
    assert.equal(hasCommentedOnPost(blogId, "104"), true, "older neighbor-only records remain protected");
    assert.equal(hasCommentedOnPost(blogId, "105"), false, "another post on the same blog is not a duplicate");
  } finally {
    for (const table of ["neighbor_comment_attempt_history", "search_comment_history", "neighbor_comment_history"]) {
      conn.prepare(`DELETE FROM ${table} WHERE blog_id = ?`).run(blogId);
    }
  }
}

function fakeCommentPage(options: { fallback?: boolean; onSubmit?: () => Promise<void>; failInput?: boolean } = {}) {
  const calls = { opened: 0, submitted: 0 };
  const open = {
    first() { return this; },
    async count() { return 1; },
    async click() { calls.opened++; },
  };
  const input = {
    last() { return this; },
    async waitFor() { if (options.failInput) throw new Error("input unavailable"); },
    async fill() {},
    async evaluate() { return ""; },
  };
  const upload = {
    first() { return this; },
    async count() { return options.fallback ? 0 : 1; },
    async click() { calls.submitted++; await options.onSubmit?.(); },
  };
  const fallback = { ...upload, filter() { return this; } };
  const page = {
    on() {}, off() {},
    async waitForTimeout() {},
    async evaluate() { return ""; },
    locator(selector: string) {
      if (selector.includes("write_textarea")) return input;
      if (selector.includes("u_cbox_btn_upload")) return upload;
      if (selector === "button") return fallback;
      return open;
    },
  } as unknown as import("playwright").Page;
  return { page, calls };
}

async function testConcurrentCommentWrites() {
  const conn = db();
  for (const fallback of [false, true]) {
    const blogId = `comment_concurrent_${fallback ? "fallback" : "primary"}`;
    const post: CommentPostInput = {
      source: fallback ? "search" : "neighbor", blogId, logNo: "123456789",
      postUrl: `https://blog.naver.com/${blogId}/123456789`, keyword: "테스트",
    };
    const other: CommentPostInput = { ...post, source: post.source === "search" ? "neighbor" : "search" };
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const submitting = new Promise<void>((resolve) => { entered = resolve; });
    const first = fakeCommentPage({ fallback, onSubmit: async () => { entered(); await barrier; } });
    const second = fakeCommentPage({ fallback: !fallback });
    const writing = writeComment(first.page, "첫 댓글입니다.", post);
    try {
      await submitting;
      assert.equal(hasCommentedOnPost(blogId, post.logNo), false, "history is recorded only after the existing success check");
      await assert.rejects(Promise.race([writing, Promise.reject(new Error("outer timeout"))]), /outer timeout/);
      await assert.rejects(writeComment(second.page, "중복 댓글입니다.", other), CommentSkippedError);
      assert.deepEqual(second.calls, { opened: 0, submitted: 0 });
      // The guard is post-specific: other posts retain their existing behavior.
      const another = fakeCommentPage();
      await writeComment(another.page, "다른 글 댓글입니다.", { ...other, logNo: "123456790", postUrl: `https://blog.naver.com/${blogId}/123456790` });
      assert.equal(another.calls.submitted, 1);
      release();
      await writing;
      assert.equal(first.calls.submitted, 1);
      assert.equal(hasCommentedOnPost(blogId, post.logNo), true);
      const history = conn.prepare(
        "SELECT source, keyword, comment_text FROM neighbor_comment_attempt_history WHERE blog_id = ? AND log_no = ? AND status = 'commented'"
      ).all(blogId, post.logNo);
      assert.deepEqual(history, [{ source: post.source, keyword: "테스트", comment_text: "첫 댓글입니다." }]);
      await assert.rejects(writeComment(second.page, "또 다른 댓글입니다.", other), CommentSkippedError);
      assert.equal(second.calls.submitted, 0);
    } finally {
      release();
      await writing;
      conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run(blogId);
    }
  }
}

async function testCommentWriteFailures() {
  const conn = db();
  const post: CommentPostInput = { source: "search", blogId: "comment_failure_test", logNo: "123456789", postUrl: "https://blog.naver.com/comment_failure_test/123456789" };
  try {
    const unknown = fakeCommentPage();
    await assert.rejects(writeComment(unknown.page, "댓글", { ...post, logNo: "" }), CommentSkippedError);
    assert.deepEqual(unknown.calls, { opened: 0, submitted: 0 });
    const broken = fakeCommentPage({ failInput: true });
    await assert.rejects(writeComment(broken.page, "댓글", post), /입력창이 열리지/);
    assert.equal(broken.calls.submitted, 0);
    assert.equal(hasCommentedOnPost(post.blogId, post.logNo), false);
    const retry = fakeCommentPage();
    await writeComment(retry.page, "재시도 댓글", post);
    assert.equal(retry.calls.submitted, 1);
    assert.equal(hasCommentedOnPost(post.blogId, post.logNo), true);

    conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run(post.blogId);
    conn.exec(`CREATE TEMP TRIGGER test_comment_history_failure BEFORE INSERT ON neighbor_comment_attempt_history
      BEGIN SELECT RAISE(ABORT, 'test history write failed'); END`);
    const submitted = fakeCommentPage();
    await assert.rejects(writeComment(submitted.page, "기록 실패 테스트", post), /test history write failed/);
    assert.equal(submitted.calls.submitted, 1);
    conn.exec("DROP TRIGGER test_comment_history_failure");
    const duplicate = fakeCommentPage();
    await assert.rejects(writeComment(duplicate.page, "다시 등록하면 안 됨", post), CommentSkippedError);
    assert.equal(duplicate.calls.submitted, 0, "a successful write with failed local history must stay protected in this process");
  } finally {
    conn.exec("DROP TRIGGER IF EXISTS test_comment_history_failure");
    conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run(post.blogId);
    globalThis.__commentPostClaims__?.delete(JSON.stringify([post.blogId, post.logNo]));
  }
}

function testNeighborActivitySummary() {
  const conn = db();
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ?").run("summary_like_blog");
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("summary_comment_blog");
  recordLikeHistory({
    source: "search",
    blogId: "summary_like_blog",
    logNo: "111111111",
    postUrl: "https://blog.naver.com/summary_like_blog/111111111",
    status: "liked",
  });
  recordCommentAttempt({
    source: "search",
    blogId: "summary_comment_blog",
    logNo: "222222222",
    postUrl: "https://blog.naver.com/summary_comment_blog/222222222",
    status: "failed",
    message: "댓글 등록 거부",
  });
  const summary = getNeighborActivitySummary(7);
  assert.ok(summary.likes7d >= 1);
  assert.ok(summary.failedComments7d >= 1);
  assert.ok(summary.recentSkips.some((item) => item.message === "댓글 등록 거부"));
  conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id = ?").run("summary_like_blog");
  conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id = ?").run("summary_comment_blog");
}

function testBuddyAddClassification() {
  // 2026-08-09 회귀: 그룹 정원이 차면 제출 후 이 원문이 뜬다. "이웃을 추가할 수 없"이
  // 들어 있어 예전엔 상대 블로그 탓("이웃 추가 불가 블로그")으로 오분류됐고, skipped라
  // 연속실패 차단도 안 걸려 방문 169명/성공 0명/건너뜀 167명이 났다.
  // 내 설정 문제라 후보를 바꿔도 재발하므로 fatal(즉시 중단)이어야 한다.
  assert.throws(
    () =>
      classifyBuddyAddText(
        "선택 그룹의 이웃수가 초과되어 이웃을 추가할 수 없습니다 다른 그룹을 선택해주세요"
      ),
    /포화 상태/,
    "그룹 포화는 fatal로 중단시켜야 함"
  );

  // 2026-10-05 회귀: 내 계정 이웃 수가 5,000명 한도를 넘으면 폼을 열자마자 이 원문이 뜬다.
  // "이웃을 추가할 수 없"에 걸려 상대 블로그 탓으로 225명을 헛방문했다 — 즉시 중단이어야 한다.
  assert.throws(
    () => classifyBuddyAddText("본문 바로가기 나의 이웃수가 5,000명이 초과되어 더 이상 이웃을 추가할 수 없습니다. 확인"),
    /5,000명/,
    "내 이웃 수 한도 초과는 fatal로 중단시켜야 함"
  );

  // 상대 블로그가 진짜로 막아둔 경우는 그대로 건너뜀이어야 한다(위 절이 삼켜선 안 됨).
  assert.deepEqual(classifyBuddyAddText("이웃을 추가할 수 없습니다."), {
    status: "skipped",
    message: "이웃 추가 불가 블로그",
  });
  assert.deepEqual(classifyBuddyAddText("서로이웃 신청을 받지 않는 블로그입니다."), {
    status: "skipped",
    message: "서로이웃 신청을 받지 않는 블로그",
  });
  assert.deepEqual(classifyBuddyAddText("이미 추가한 이웃입니다."), {
    status: "already-neighbor",
    message: "이미 추가한 이웃",
  });
  assert.deepEqual(classifyBuddyAddText("서로이웃 신청 진행중입니다."), {
    status: "already-pending",
    message: "서로이웃 신청 진행중",
  });
  // 정상 폼 본문은 아무 판정도 내리지 않아야 한다(실측 원문).
  assert.equal(
    classifyBuddyAddText(
      "이웃추가\n취소\n확인\n 이웃으로 추가합니다.\n 서로이웃을 신청합니다.\n그룹을 선택해주세요."
    ),
    null
  );
  // 제출 성공 원문도 오판되면 안 된다(실측 원문).
  assert.equal(classifyBuddyAddText("서로이웃 신청 완료\n닫기\n서로이웃을 신청하였습니다."), null);
}





function testAutopilotPreview() {
  const preview = getAutopilotPreview();
  assert.equal(typeof preview.publishCandidates, "number");
  // 보충 기준은 메인 '하루 발행 설정' 하나 — 내일 예약분과 함께 미리보기에 노출돼야 한다.
  assert.equal(typeof preview.dailyTarget, "number");
  assert.equal(typeof preview.tomorrowScheduled, "number");
  assert.ok(Array.isArray(preview.warnings));
  assert.ok(Array.isArray(preview.nextSteps));
  assert.ok(Array.isArray(preview.plan));
  assert.ok(preview.plan.some((step) => step.type === "publish"));
  assert.ok(preview.nextSteps.length > 0);
}


// 자동 발행은 사람 검수를 거치지 않는 것이 기본 — '검토 없이 예약 등록' 옵션은 없앴다(2026-08-30).
// 승격은 항상 돌고, 제목·본문·필수 이미지가 준비되지 않은 글만 review에 남는다.
async function testAutopilotAlwaysPromotes() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/autopilot.ts"), "utf8");
  assert.doesNotMatch(source, /skipReview|autopilot_skip_review/);
  const ui = await fs.readFile(path.join(process.cwd(), "src/app/autopilot-control.tsx"), "utf8");
  assert.doesNotMatch(ui, /skipReview|검토 없이 예약 등록/);
  const step = getAutopilotPreview().plan.find((s) => s.type === "promote-review");
  assert.ok(step, "promote-review 단계가 있어야 한다");
  assert.match(step.detail, /제목·본문·필수 이미지/);
  assert.equal(step.enabled, step.count > 0);
}




function testTopicDedupe() {
  const existing = [
    { title: "자두 효능과 제철 먹는 법, 변비에 좋은 이유", keyword: "자두 효능" },
    { title: "새벽에 자꾸 깨는 이유 5가지와 수면 관리법", keyword: "새벽에 깨는 이유" },
    { title: "올리브오일 효능과 요리 활용법", keyword: "올리브오일" },
  ];
  // 실제 사고 케이스: 하루 간격 자두 효능 재발행 → 차단되어야 한다
  const dup1 = findNearDuplicate({ title: "자두 효능과 변비, 중년 여성에게 좋은 이유", keyword: "자두 효능" }, existing);
  assert.ok(dup1, "keyword-identical duplicate must be blocked");
  // 키워드 없이도 사실상 같은 제목(소재 토큰 3개+)은 차단
  const dup2 = findNearDuplicate({ title: "새벽에 자꾸 깨는 이유와 수면 습관 관리법", keyword: null }, existing);
  assert.ok(dup2, "near-identical title must be blocked");
  assert.match(dup2!.reason, /^소재 토큰 겹침 \d+\([^)]+·[^)]+·[^)]+\)$/, "the overlapping words are named in the reason");
  // 소재 토큰 2개 겹침(같은 소재, 다른 각도)은 허용 — 사용자 판정(2026-07-03)
  const angle = findNearDuplicate({ title: "새벽에 깨는 이유와 다시 잠드는 법", keyword: null }, existing);
  assert.equal(angle, null, "different-angle topic must pass");
  // 같은 카테고리의 인접(비중복) 소재는 허용
  const ok1 = findNearDuplicate({ title: "참외 효능과 고르는 법, 여름 수분 보충", keyword: "참외 효능" }, existing);
  assert.equal(ok1, null, "adjacent topic must pass");
  // 어미만 다른 긴 키워드는 같은 검색어다(2027-01-02 소담이·차곡이 같은 날 중복). 낱말이 통째로 더해진 것은 다른 각도.
  const falling = [{ title: "높은 곳에서 떨어지다 깜짝 놀라 깨는 이유", keyword: "떨어지는 꿈 몸 움찔하며 깸" }];
  assert.ok(findNearDuplicate({ title: "잠들 무렵 추락하는 느낌", keyword: "떨어지는 꿈 몸 움찔" }, falling)?.reason.startsWith("어미만 다른 키워드"));
  assert.equal(findNearDuplicate({ title: "A", keyword: "리포좀 커큐민 효능 부작용" }, [{ title: "B", keyword: "리포좀 커큐민 효능" }]), null);
  assert.equal(findNearDuplicate({ title: "A", keyword: "새벽에 자꾸 깨는 이유" }, [{ title: "B", keyword: "새벽에 깨는 이유" }]), null);
  const ok2 = findNearDuplicate({ title: "수면 영양제 마그네슘 복용 시간", keyword: "마그네슘 수면" }, existing);
  assert.equal(ok2, null, "different angle topic must pass");
  // 12-06 실제 오탐 — 제목 문형·카테고리 공통어만 겹친 다른 소재는 통과해야 한다.
  const falsePositives: [string, string][] = [
    ["겨울 비트 먹고 소변이 빨갛다면, 놀라기 전에 확인할 것", "건강검진 재검 연락 받았다면, 놀라기 전에 확인할 3가지"],
    ["김장하고 남은 배추로 배추전, 질기지 않게 부치는 4단계", "김장 끝나고 남은 굵은소금, 눅눅하게 뭉치지 않게 보관하는 법"],
    ["겨울 딸기 한 알, 강아지에게 줘도 될까? 꼭지와 양 기준", "겨울 군고구마, 강아지에게 한 입 줘도 될까? 껍질과 양 기준"],
    ["강아지가 바닥에 엉덩이를 끌고 다닌다면, 병원 가야 할 때", "강아지 노란 토, 공복 때문일까 병원 가야 할까"],
    ["세탁기 동파 막는 법, 한파 오기 전 물 빼는 순서", "수도계량기 동파 예방, 한파 오기 전 해둘 것"],
    ["부모님 올해 검진 못 받았다면, 연말 전 확인할 것", "부모님 녹내장검사 비용, 연말 검진 때 같이 받을까"],
  ];
  for (const [candidate, existingTitle] of falsePositives) {
    assert.equal(findNearDuplicate({ title: candidate, keyword: null }, [{ title: existingTitle, keyword: null }]), null, `${candidate} ↔ ${existingTitle}`);
  }
  // 소재가 정말 같은 제목은 계속 막는다.
  assert.ok(findNearDuplicate({ title: "수도계량기 동파 예방법, 한파 전 보온재 감싸는 순서", keyword: null }, [{ title: "수도계량기 동파 예방, 보온재 감싸기 전 해둘 것", keyword: null }]),
    "same object + same fix (수도계량기·동파·보온재) is still a duplicate");
  assert.ok(findNearDuplicate({ title: "김장 양념 남은 것 냉동 보관, 소분 용기 고르기", keyword: null }, [{ title: "김장 양념 냉동 보관법, 소분해서 얼리는 요령", keyword: null }]),
    "same 소재(김장·양념·냉동·보관) is still a duplicate");
}

// 키워드 뒤에 긴 문장을 이어 붙인 제목은 감점(11-19) — 쉼표로 끊은 제목·짧은 제목·질문 부호가 있는 제목은 통과.
function testTitleRunOn() {
  assert.equal(titleRunOn("유산소운동 종류 잘못 골라 추운 날 집 홈트에서 무릎이 먼저 지쳤다면", "유산소운동 종류"), "unfinished");
  assert.equal(titleRunOn("소고기 무국 칼로리 낮다고 방심했다가 나트륨에서 놀란 한 그릇 기준", "소고기 무국 칼로리"), "no-break");
  assert.equal(titleRunOn("노인 폐렴 증상, 독감 나았다 싶어 기침만 넘기면 놓치는 것들", "노인 폐렴 증상"), null);
  assert.equal(titleRunOn("전기요금 계산기로 전기장판 한 달 얼마 나올까", "전기요금 계산기"), null);
  assert.equal(titleRunOn("미소된장 vs 한국 된장, 국 끓일 땐 이렇게 나눠 쓰면 편해요", "미소된장"), null);
}

function testRelatedPostScoring() {
  const strong = scoreRelatedPost({ sameCluster: true, usedCount: 0 });
  const weak = scoreRelatedPost({ sameCluster: false, usedCount: 5 });
  assert.ok(strong > weak);
  // 내용이 가까운 글이 먼저(11-19): 키워드가 겹치면 여러 번 쓰인 글도 안 쓰인 무관한 글을 이긴다.
  assert.ok(scoreRelatedPost({ sameCluster: false, usedCount: 4, keywordOverlap: 2 }) > scoreRelatedPost({ sameCluster: false, usedCount: 0 }));
  assert.ok(scoreRelatedPost({ sameCluster: false, usedCount: 0, titleOverlap: 1 }) > scoreRelatedPost({ sameCluster: false, usedCount: 0 }));
  assert.deepEqual([...relatedTokens("A형 독감 증상")].sort(), ["a형", "독감"], "흔한 말(증상)은 뺀다");
  assert.deepEqual([...relatedTokens("미끄럼방지테이프 계단 앞코에는 어느 쪽이 맞을까요")].sort(), ["계단", "미끄럼방지테이프", "앞코"], "조사·서술어는 뺀다");
  // 12-30: 카드 1개만, 내용이 가까운 글이 없으면 붙이지 않는다. 흔한 말·날짜만 겹친 글은 가까운 글이 아니다.
  assert.deepEqual([...relatedTokens("2027 12월31일 3가지 사용 준비 대상")], []);
  const post = (draftId: number, title: string) => ({ draftId, title, keyword: null, usedCount: 0, topicCluster: null });
  const posts = [post(1, "혈당측정기 사용 준비 12월 일정"), post(2, "편도결석 가글 순서"), post(3, "편도결석 생기는 이유")];
  const current = { topicCluster: null, title: "편도결석 흡입기 사용 12월", keyword: "편도결석 흡입기" };
  assert.deepEqual(pickRelatedPosts(posts, 1, current).map((item) => item.draftId), [2]);
  assert.deepEqual(pickRelatedPosts(posts.slice(0, 1), 1, current), []);
}

function testClosingStickerAndRelatedIntro() {
  assert.ok(isCautionLine("통증이 반복되거나 저림이 함께 온다면 복대보다 진료가 먼저예요."));
  assert.ok(isCautionLine("혈압 문제로 식단 관리를 하고 있다면 담당 의사와 먼저 상의해 보세요."));
  assert.ok(!isCautionLine("댁에서는 무국에 어떤 부위를 쓰세요?"));
  const intros = new Set([1, 2, 3, 4, 5, 6].map((id) => relatedIntroFor(id)));
  assert.equal(intros.size, 3, "안내 문구는 글마다 돌려 쓴다");
  assert.equal(relatedIntroFor(1078), relatedIntroFor(1078));
}

function testImageQuality() {
  const good = scoreImageQualityItem({ sectionIndex: -1, expected: true, imageUrl: "/x.jpg", status: "done", modelUsed: "gpt-image-2" });
  const bad = scoreImageQualityItem({ sectionIndex: 0, expected: true, imageUrl: null, status: "failed", error: "boom" });
  assert.equal(good.status, "good");
  assert.equal(bad.status, "bad");
  const report = analyzeImageQuality({
    expectedSlots: [{ sectionIndex: -1 }, { sectionIndex: 0 }],
    images: [{ sectionIndex: -1, heading: "", imageUrl: "/x.jpg", status: "done", modelUsed: "gpt-image-2" }],
  });
  assert.equal(report.status, "bad");
  assert.ok(report.recommendations.length > 0);
}

function testTopicUniverseDiscovery() {
  const entities = discoverEntities([
    { text: "스페클드 알더나무 차 효능", source: "trend", category: "식품" },
    { text: "스페클드 알더나무 차 부작용 식후", source: "autocomplete", category: "식품" },
    { text: "효능 추천 후기", source: "noise", category: "식품" },
  ]);
  assert.equal(entities.length, 1);
  assert.equal(entities[0].normalizedName, normalizeEntityName("스페클드 알더나무 차"));
  assert.deepEqual(entities[0].source, ["autocomplete", "trend"]);
  assert.equal(entities[0].evidence.length, 2);
  assert.ok(entities[0].aliases.some((alias) => alias.includes("부작용")));

  const protectedNames = discoverEntities([
    { text: "아이폰 사용법", source: "autocomplete", category: "리빙" },
    { text: "아침햇살 효능", source: "trend", category: "식품" },
    { text: "알로에 효능", source: "autocomplete", category: "식품" },
    { text: "알로에 효능은", source: "trend", category: "식품" },
    { text: "오메가 효능", source: "autocomplete", category: "영양제" },
    { text: "마그네슘 복용 시간", source: "autocomplete", category: "영양제" },
    { text: "마그네슘 복용 시간은 언제", source: "trend", category: "영양제" },
    { text: "마그네슘 효능에는", source: "trend", category: "영양제" },
    { text: "마그네슘 효능으로는", source: "autocomplete", category: "영양제" },
    { text: "감자 효능과 보관방법", source: "autocomplete", category: "식품" },
  ]);
  assert.ok(protectedNames.some((entity) => entity.canonicalName === "아이폰"));
  assert.ok(protectedNames.some((entity) => entity.canonicalName === "아침햇살"));
  assert.ok(protectedNames.some((entity) => entity.canonicalName === "알로에"));
  assert.ok(protectedNames.some((entity) => entity.canonicalName === "오메가"));
  assert.ok(protectedNames.some((entity) => entity.canonicalName === "마그네슘"));
  assert.equal(protectedNames.filter((entity) => entity.canonicalName === "마그네슘").length, 1);
  assert.ok(protectedNames.some((entity) => entity.canonicalName === "감자"));
  assert.equal(protectedNames.filter((entity) => entity.canonicalName === "알로에").length, 1);
}

function testTopicUniverseFingerprint() {
  const base = {
    entity: "  마그네슘! ",
    intent: "benefit",
    angle: "수면 도움",
    situation: { audience: "직장인", timing: "저녁", environment: null, constraint: null, goal: null, trigger: null },
  };
  assert.equal(buildTopicFingerprint(base), buildTopicFingerprint({ ...base, entity: "마그네슘" }));
  assert.notEqual(buildTopicFingerprint(base), buildTopicFingerprint({ ...base, angle: "복용 안전" }));
  assert.notEqual(
    buildTopicFingerprint(base),
    buildTopicFingerprint({ ...base, situation: { ...base.situation, timing: "아침" } })
  );
}

function testTopicUniverseBlueprintContracts() {
  assert.ok(EXPERIENCE_ARCHETYPES.length >= 20);
  assert.ok(TITLE_ARCHETYPES.length >= 15);
  assert.ok(INTRO_ARCHETYPES.length >= 12);
  assert.ok(STRUCTURE_ARCHETYPES.length >= 10);
  for (const structure of STRUCTURE_ARCHETYPES) {
    assert.ok(structure.h2Count >= 4 && structure.h2Count <= 7);
    assert.ok(structure.quoteCount >= 3 && structure.quoteCount <= 5);
    assert.equal(structure.preClosingChecklist, true);
    assert.equal(structure.closing.required, true);
    assert.equal(structure.imageForEveryNonClosingH2, true);
  }

  const first = buildTopicBlueprint({
    title: "저녁에 마그네슘을 처음 먹어본 직장인의 수면 후기",
    keyword: "마그네슘 후기",
    category: "건강",
    intent: "review",
    cluster: "마그네슘",
  });
  const avoided = buildTopicBlueprint({
    title: "저녁에 마그네슘을 처음 먹어본 직장인의 수면 후기",
    keyword: "마그네슘 후기",
    category: "건강",
    intent: "review",
    cluster: "마그네슘",
    recentArchetypes: [first.experienceArchetype, first.titleArchetype, first.introArchetype, first.structureArchetype.id],
  });
  assert.notEqual(avoided.experienceArchetype, first.experienceArchetype);
  assert.notEqual(avoided.titleArchetype, first.titleArchetype);
  assert.notEqual(avoided.introArchetype, first.introArchetype);
  assert.notEqual(avoided.structureArchetype.id, first.structureArchetype.id);
  assert.equal(first.situation.audience, "직장인");
  assert.equal(first.situation.timing, "저녁");
  assert.equal(first.visualPlan.imageForEveryNonClosingH2, true);
  assert.equal(first.visualPlan.expectedNonClosingH2Images, first.structureArchetype.h2Count - 1);
  assert.equal(first.visualPlan.expectedTotalImages, first.structureArchetype.h2Count);
  assert.ok(first.visualPlan.sceneRolePool.length >= 6);
  const scenes = [first.visualPlan.representative, ...first.visualPlan.sceneRolePool];
  assert.ok(new Set(scenes.map((scene) => scene.role)).size >= 7);
  assert.ok(new Set(scenes.map((scene) => scene.shotType)).size >= 4);
  assert.ok(new Set(scenes.map((scene) => `${scene.subject}:${scene.action}`)).size >= 7);

  const saturatedRecent = [
    first.experienceArchetype,
    first.titleArchetype,
    first.introArchetype,
    first.structureArchetype.id,
    ...EXPERIENCE_ARCHETYPES,
    ...TITLE_ARCHETYPES,
    ...INTRO_ARCHETYPES,
    ...STRUCTURE_ARCHETYPES.map((structure) => structure.id),
  ];
  const saturated = buildTopicBlueprint({
    title: "저녁에 마그네슘을 처음 먹어본 직장인의 수면 후기",
    keyword: "마그네슘 후기",
    category: "건강",
    intent: "review",
    cluster: "마그네슘",
    recentArchetypes: saturatedRecent,
  });
  assert.notEqual(saturated.experienceArchetype, first.experienceArchetype);
  assert.notEqual(saturated.titleArchetype, first.titleArchetype);
  assert.notEqual(saturated.introArchetype, first.introArchetype);
  assert.notEqual(saturated.structureArchetype.id, first.structureArchetype.id);

  // 정보성 의도는 정답 선행 호환 인트로 틀에서만 뽑는다 — 서사형 틀(구체적장면·관찰메모)이
  // 정보성 키워드에 체험 일기 도입을 붙이던 것을 차단(2026-08-31 개편).
  const answerFirst = new Set<string>(ANSWER_FIRST_INTRO_ARCHETYPES);
  for (const intent of ["how_to", "cause", "benefit", "side_effect", "storage", "comparison"]) {
    const blueprint = buildTopicBlueprint({
      title: "아파트관리비조회 방법과 확인 기준",
      keyword: "아파트관리비조회",
      category: "리빙::리빙 정보",
      intent,
    });
    assert.ok(answerFirst.has(blueprint.introArchetype), `${intent} 의도가 서사형 인트로(${blueprint.introArchetype})를 받았다`);
  }
  assert.ok(ANSWER_FIRST_INTRO_ARCHETYPES.every((archetype) => (INTRO_ARCHETYPES as readonly string[]).includes(archetype)));
}

function testTopicUniverseDeterminism() {
  assert.equal(candidatePoolTarget(4), 240);
  assert.equal(candidatePoolTarget(10), 450);
  assert.equal(candidatePoolTarget(12), 540);
  const input = {
    title: "장마철 베란다에서 빨래건조대 보관 방법",
    keyword: "빨래건조대 보관방법",
    category: "리빙",
    intent: "storage",
    cluster: "빨래건조대",
    rationale: "보관 공간이 부족해서 개선하려고 찾음",
  };
  const one = buildTopicBlueprint(input);
  const two = buildTopicBlueprint(input);
  assert.deepEqual(one, two);
  assert.equal(
    buildTopicBlueprint({ ...input, rationale: "40대 직장인 관심도가 높은 자동완성" }).fingerprint,
    buildTopicBlueprint({ ...input, rationale: "트렌드에서 발견" }).fingerprint
  );
  assert.deepEqual(summarizeBlueprintDiversity([one, two]), {
    archetypeCounts: {
      [one.experienceArchetype]: 2,
      [one.titleArchetype]: 2,
      [one.introArchetype]: 2,
      [one.structureArchetype.id]: 2,
    },
    entityCounts: { 빨래건조대: 2 },
    angleCounts: { "보관 조건과 품질 유지": 2 },
  });
}

function testSectionStructureAssembler() {
  for (const structure of STRUCTURE_ARCHETYPES) {
    const input = {
      structure,
      subject: "마그네슘 복용 시간",
      sourceKey: "마그네슘 복용 시간|건강",
      experienceArchetype: "시간대비교",
      experienceMoments: EXPERIENCE_PROFILES.시간대비교.bodyMoments,
      closingDirection: EXPERIENCE_PROFILES.시간대비교.closingDirection,
      imageRoles: ["context", "detail", "process", "comparison", "result", "caution"],
    } as const;
    const snapshot = JSON.stringify(input);
    const first = assembleSectionStructure(input);
    const second = assembleSectionStructure(input);
    assert.deepEqual(first, second);
    assert.equal(JSON.stringify(input), snapshot);
    assert.equal(first.sections.length, structure.h2Count);
    assert.equal(first.sections.at(-1)?.heading, "마무리");
    assert.equal(first.sections.at(-1)?.imageRole, null);
    const nonClosing = first.sections.slice(0, -1);
    assert.equal(nonClosing.reduce((sum, section) => sum + section.quoteCount, 0), structure.quoteCount);
    assert.equal(nonClosing.filter((section) => section.checklist).length, 1);
    assert.equal(nonClosing.at(-1)?.checklist, true);
    assert.ok(nonClosing.every((section) => section.imageRole));
    assert.ok(nonClosing.filter((section) => section.experienceMoment).length >= 2);
    assert.equal(new Set(first.sections.map((section) => section.heading)).size, first.sections.length);
    const prompt = buildSectionStructurePrompt(first);
    assert.match(prompt, /H2 구조 조립 필수 계약/);
    assert.doesNotMatch(prompt, /글자 하나도 바꾸지 않는다/);
    assert.match(prompt, /주제 핵심어\(마그네슘 복용 시간\)/);
    assert.ok(nonClosing.every((section) => prompt.includes(`역할 예시: ${section.heading}`)));
    assert.match(prompt, /## 마무리 \(이 소제목은 글자 그대로\)/);
  }

  const structure = STRUCTURE_ARCHETYPES[1];
  const plan = assembleSectionStructure({
    structure,
    subject: "장마철 보관",
    sourceKey: "장마철 보관|리빙",
    experienceArchetype: "실패후조정",
    experienceMoments: EXPERIENCE_PROFILES.실패후조정.bodyMoments,
    closingDirection: EXPERIENCE_PROFILES.실패후조정.closingDirection,
    imageRoles: ["context", "detail", "process", "comparison"],
  });
  const body = [
    "저는 장마철 보관에 실패해서 직접 다시 확인했습니다.",
    ...plan.sections.flatMap((section) => {
      const lines = [`## ${section.heading}`, section.experienceMoment ? `저는 직접 ${section.experienceMoment}` : section.purpose];
      for (let index = 0; index < section.quoteCount; index++) lines.push(":::quote", `확인한 기준 ${index + 1}입니다.`, ":::");
      if (section.checklist) lines.push("- 보관 장소 확인", "- 습도 확인", "- 상태 변화 기록");
      return lines;
    }),
  ].join("\n");
  const blueprint = {
    experienceArchetype: "실패후조정",
    structureArchetype: { ...structure, sectionPlan: plan },
  };
  const good = analyzeDraftQuality({ title: "장마철 보관 경험", keyword: "장마철 보관", bodyMd: body, blueprint });
  assert.equal(good.checks.find((check) => check.label === "H2 청사진")?.status, "good");
  // 소제목을 주제에 맞게 새로 쓴 것은 계약 위반이 아니다 — 개수·마무리 위치·인용구 배치만 본다.
  const renamed = analyzeDraftQuality({
    title: "장마철 보관 경험",
    keyword: "장마철 보관",
    bodyMd: body.replace(`## ${plan.sections[0].heading}`, "## 장마철 옷장 보관, 습기 먹은 첫 주"),
    blueprint,
  });
  assert.equal(renamed.checks.find((check) => check.label === "H2 청사진")?.status, "good");
  const closingChanged = analyzeDraftQuality({
    title: "장마철 보관 경험",
    keyword: "장마철 보관",
    bodyMd: body.replace("## 마무리", "## 정리해 보면"),
    blueprint,
  });
  assert.equal(closingChanged.checks.find((check) => check.label === "H2 청사진")?.status, "warn");
  const sectionDropped = analyzeDraftQuality({
    title: "장마철 보관 경험",
    keyword: "장마철 보관",
    bodyMd: body.replace(`## ${plan.sections[0].heading}\n`, ""),
    blueprint,
  });
  assert.equal(sectionDropped.checks.find((check) => check.label === "H2 청사진")?.status, "warn");
}

function testSectionHeadingRepair() {
  const plan = assembleSectionStructure({
    structure: STRUCTURE_ARCHETYPES[1],
    subject: "집진드기 침구 세탁",
    sourceKey: "집진드기|리빙",
    experienceArchetype: "한달관찰",
    experienceMoments: EXPERIENCE_PROFILES.한달관찰.bodyMoments,
    closingDirection: EXPERIENCE_PROFILES.한달관찰.closingDirection,
    imageRoles: ["context"],
  });
  const words = sectionTopicWords({ title: "집진드기 침구 세탁, 60도 물과 2주 주기", keyword: "집진드기 침구 세탁" });
  assert.ok(words.includes("집진드기") && words.includes("침구") && words.includes("세탁"));

  // 역할 예시를 그대로 옮긴 소제목은 주제를 붙여 고친다. 마무리는 손대지 않는다.
  const generic = [
    "도입 문단입니다.",
    ...plan.sections.map((section) => `## ${section.heading}\n본문입니다.`),
    "### 세부 항목은 그대로",
  ].join("\n");
  const fixed = repairSectionHeadings(generic, plan, words);
  const headings = extractBodyHeadings(fixed.bodyMd).map((item) => item.heading);
  assert.equal(headings.length, plan.sections.length);
  assert.equal(headings.at(-1), "마무리");
  assert.ok(headings.slice(0, -1).every((heading) => words.some((word) => heading.includes(word))), headings.join(" / "));
  assert.ok(fixed.repaired.length > 0);
  assert.match(fixed.bodyMd, /^### 세부 항목은 그대로$/m);
  assert.match(fixed.bodyMd, /^도입 문단입니다\.$/m);

  // 주제에 맞게 새로 쓴 소제목은 핵심어가 2개 이상 들어 있으면 그대로 둔다.
  const specific = [
    "## 집진드기 때문에 침구를 다시 본 날",
    "## 60도 물로 빨아 본 첫 주",
    "## 세탁 주기를 2주로 줄여 본 결과",
    "## 햇볕 건조만으로는 부족했던 이유",
    "## 마무리",
  ].join("\n");
  assert.deepEqual(repairSectionHeadings(specific, plan, words), { bodyMd: specific, repaired: [] });

  // 핵심어가 든 소제목이 2개가 안 되면 모자란 만큼만 앞에서부터 주제를 붙인다.
  const vague = ["## 처음 알게 된 사실", "## 물 온도를 바꿔 본 첫 주", "## 침구를 줄여 본 결과", "## 마무리"].join("\n");
  const vagueFixed = repairSectionHeadings(vague, plan, ["집진드기", "침구", "세탁"]);
  assert.deepEqual(extractBodyHeadings(vagueFixed.bodyMd).map((item) => item.heading), [
    "집진드기 침구 세탁, 처음 알게 된 사실",
    "물 온도를 바꿔 본 첫 주",
    "침구를 줄여 본 결과",
    "마무리",
  ]);
}

function testExperienceArchetypeProfiles() {
  assert.equal(Object.keys(EXPERIENCE_PROFILES).length, 22);
  assert.deepEqual(Object.keys(EXPERIENCE_PROFILES).toSorted(), [...EXPERIENCE_ARCHETYPES].toSorted());
  for (const id of EXPERIENCE_ARCHETYPES) {
    const experienceProfile = getExperienceProfile(id);
    assert.ok(experienceProfile);
    assert.equal(experienceProfile.id, id);
    assert.ok(experienceProfile.label.trim());
    assert.ok(experienceProfile.introDirection.trim());
    assert.ok(experienceProfile.bodyMoments.length >= 2);
    assert.ok(experienceProfile.closingDirection.trim());
    assert.ok(experienceProfile.detailAxes.length >= 4);
    assert.ok(experienceProfile.avoidPhrases.length >= 2);
    assert.ok(experienceProfile.signals.length >= 2);
  }
  assert.ok(new Set(Object.values(EXPERIENCE_PROFILES).map((item) => item.outcomeTone)).size >= 6);
  assert.equal(getExperienceProfile("없는유형"), null);

  const requested = resolveExperiencePlan({
    requestedArchetype: "중단",
    title: "같은 제목",
    keyword: "같은 키워드",
    recentArchetypes: ["중단"],
  });
  assert.equal(requested.archetype, "중단");
  assert.equal(requested.outcomeTone, "stopped");
  const incompatibleRequested = resolveExperiencePlan({
    requestedArchetype: "공복식후비교",
    title: "관계 갈등을 정리한 경험",
    keyword: "관계 갈등",
    recentArchetypes: [],
    intent: "psychology",
  });
  assert.notEqual(incompatibleRequested.archetype, "공복식후비교");

  const recent = ["첫시도", "중단"];
  const input = { title: "저녁 루틴을 직접 바꿔 본 기록", keyword: "저녁 루틴", recentArchetypes: recent } as const;
  const snapshot = [...recent];
  const first = resolveExperiencePlan(input);
  const second = resolveExperiencePlan(input);
  assert.deepEqual(first, second);
  assert.ok(!recent.includes(first.archetype));
  assert.deepEqual(recent, snapshot);

  const saturatedRecent = [...EXPERIENCE_ARCHETYPES];
  const saturatedSnapshot = [...saturatedRecent];
  const saturated = resolveExperiencePlan({
    title: "포화 이력에서 선택",
    recentArchetypes: saturatedRecent,
  });
  assert.equal(saturated.archetype, EXPERIENCE_ARCHETYPES.at(-1));
  assert.deepEqual(saturatedRecent, saturatedSnapshot);
}

function testExperiencePromptContract() {
  const plan = resolveExperiencePlan({ requestedArchetype: "실패후조정", title: "실패 뒤 조정", recentArchetypes: [] });
  const snapshot = JSON.stringify(plan);
  const prompt = buildExperiencePrompt(plan, { h2Count: 6, quoteCount: 4 });
  const metadata = buildExperienceMetadata(plan, STRUCTURE_ARCHETYPES[2]);
  assert.match(prompt, /경험 구성 참고 계획/);
  assert.match(prompt, /화자의 1인칭 경험 장면으로 연다/);
  assert.match(prompt, /쇼핑 상품 사용 후기와 치료 효과/);
  assert.match(prompt, /H2 6개\(4~7개\)/);
  assert.match(prompt, /인용구 4개는 참고이며 필요 없으면 생략/);
  assert.match(prompt, /체크리스트/);
  assert.match(prompt, /closing/);
  assert.match(prompt, /소제목 뒤에 사진 2~3장과 체크리스트 카드가 자동으로 붙는다/);
  assert.equal(JSON.stringify(plan), snapshot);
  assert.deepEqual(JSON.parse(JSON.stringify(metadata)), metadata);
  assert.equal(metadata.archetype, "실패후조정");
  assert.equal(metadata.structure.closingRequired, true);
  assert.equal(metadata.structure.imageForEveryNonClosingH2, true);
}

function testDraftUserPromptContract() {
  const baseBlueprint = {
    ...buildTopicBlueprint({
      title: "장마철 보관에 실패한 뒤 다시 정리한 경험",
      keyword: "장마철 보관",
      category: "리빙::리빙 정보",
      intent: "storage",
    }),
    experienceArchetype: "실패후조정",
  };
  const plan = resolveExperiencePlan({
    requestedArchetype: baseBlueprint.experienceArchetype,
    title: "장마철 보관에 실패한 뒤 다시 정리한 경험",
    keyword: "장마철 보관",
    recentArchetypes: ["첫시도", "중단"],
  });
  const structure = STRUCTURE_ARCHETYPES[1];
  const sectionPlan = assembleSectionStructure({
    structure,
    subject: baseBlueprint.entity.canonicalName,
    sourceKey: "장마철 보관|리빙",
    experienceArchetype: plan.archetype,
    experienceMoments: plan.profile.bodyMoments,
    closingDirection: plan.profile.closingDirection,
    imageRoles: baseBlueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
  });
  const blueprint = {
    ...baseBlueprint,
    structureArchetype: { ...structure, sectionPlan },
  };
  const experiencePrompt = buildExperiencePrompt(plan, {
    h2Count: blueprint.structureArchetype.h2Count,
    quoteCount: blueprint.structureArchetype.quoteCount,
  });
  const prompt = buildDraftUserPrompt({
    id: 1,
    title: "장마철 보관에 실패한 뒤 다시 정리한 경험",
    keyword: "장마철 보관",
    category: "리빙::리빙 정보",
    difficulty: 2,
    status: "drafting",
    topic_intent: "storage",
    topic_cluster: "장마철 보관",
    suggestion_reason: "보관 실수 검색 의도",
  }, blueprint, experiencePrompt, ["첫시도", "중단"]);

  assert.match(prompt, /실패 뒤 방법을 바꾼 경험 \(실패후조정\)/);
  assert.match(prompt, /화자의 1인칭 경험 장면으로 연다/);
  assert.match(prompt, /최근 실제 초안 경험 유형[\s\S]*첫시도, 중단/);
  assert.match(prompt, /H2 5개, :::quote 4개/);
  assert.match(prompt, /소제목 뒤에 사진 2~3장과 체크리스트 카드가 자동 배치/);
  assert.match(prompt, /Blueprint 구조 계약은 아래 일반 카테고리 가이드보다 우선/);
  // storage는 정보성 의도 — 본문도 첫 H2에서 답을 먼저 내야 한다.
  assert.match(prompt, /\[정보성 검색 의도 계약\]/);
  assert.match(prompt, /첫 번째 H2는 핵심 키워드를 그대로 담고 검색 질문 자체에 답합니다/);
  assert.match(prompt, /H2 구조 조립 필수 계약/);
  assert.ok(sectionPlan.sections.slice(0, -1).every((section) => prompt.includes(`역할 예시: ${section.heading}`)));
  assert.match(prompt, /주제 핵심어\(장마철, 보관/);
  assert.match(prompt, /<title>\/<tags>\/<body>/);

  const studioSelection = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: blueprint.primaryQuery,
    entity: blueprint.entity,
    intent: blueprint.intent,
    angle: blueprint.angle,
    assignedTitleArchetype: blueprint.titleArchetype,
    assignedIntroArchetype: blueprint.introArchetype,
  }), "test-studio", "candidate unavailable");
  const studioPrompt = buildDraftUserPrompt({
    id: 1,
    title: "장마철 보관에 실패한 뒤 다시 정리한 경험",
    keyword: "장마철 보관",
    category: "리빙::리빙 정보",
    difficulty: 2,
    status: "drafting",
    topic_intent: "storage",
    topic_cluster: "장마철 보관",
    suggestion_reason: "보관 실수 검색 의도",
  }, blueprint, experiencePrompt, ["첫시도", "중단"], studioSelection);
  assert.match(studioPrompt, /\[확정 제목·도입 계약\]/);
  assert.ok(studioPrompt.includes(`선택 제목 archetype: ${studioSelection.selectedTitleArchetype}`));
  assert.ok(studioPrompt.includes(`선택 도입 archetype: ${studioSelection.selectedIntroArchetype}`));
  assert.ok(studioPrompt.includes(`정확한 제목: ${studioSelection.selectedTitle}`));
  assert.ok(studioPrompt.includes(studioSelection.selectedIntro));
  assert.match(studioPrompt, /<title>에는 위 정확한 제목을 글자 하나도 바꾸지 말고 출력/);
  assert.match(studioPrompt, /<body>는 위 정확한 조립 도입으로 시작/);
  assert.equal(
    buildDraftUserPrompt({
      id: 1, title: "장마철 보관에 실패한 뒤 다시 정리한 경험", keyword: "장마철 보관",
      category: "리빙::리빙 정보", difficulty: 2, status: "drafting", topic_intent: "storage",
      topic_cluster: "장마철 보관", suggestion_reason: "보관 실수 검색 의도",
    }, blueprint, experiencePrompt, ["첫시도", "중단"], null),
    prompt,
    "studio null must preserve the existing writer prompt"
  );
}

async function testDraftContentStudioSourceContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/draft-generation.ts"), "utf8");
  assert.match(source, /loadRecentDraftTitleIntroSnapshots\(conn, 30, topic\.id\)/);
  assert.match(source, /generateContentStudioSelection\(\{[\s\S]*?signal: abortController\.signal/);
  assert.match(source, /messages\.stream\([\s\S]*?\{ signal: abortController\.signal \}/);
  assert.match(source, /studioSelection = null/);
  assert.match(source, /const finalTitle = studioSelection\?\.selectedTitle \?\? onTopicWriterTitle\(parsed\.title, studioContext\)/);
  assert.match(source, /replaceBodyIntro\(normalizedBodyMd, studioSelection\.selectedIntro\)/);
  assert.ok(
    source.indexOf("replaceBodyIntro(normalizedBodyMd, studioSelection.selectedIntro)") < source.indexOf("const quality = analyzeDraftQuality"),
    "selected intro must be installed before quality analysis"
  );
  assert.match(source, /quality_report, title_candidates, generation_choices, generated_at/);
  assert.match(source, /studioSelection \? JSON\.stringify\(studioSelection\) : null/);
  assert.match(source, /studioModel:[\s\S]*studioFallback:[\s\S]*studioTitleArchetype:[\s\S]*studioIntroArchetype:[\s\S]*writerTitleOverridden:/);
  assert.match(source, /sectionSourceKey[\s\S]*sectionPlan\.sourceKey !== sectionSourceKey/);
  assert.doesNotMatch(
    source.match(/if \(experiencePlan\.archetype !== blueprint\.experienceArchetype\) \{[\s\S]*?\n  \}/)?.[0] ?? "",
    /insertTopicBlueprint/,
    "experience correction must not persist a stale section plan before rebuilding it"
  );
  assert.ok(
    source.indexOf("await llmStream.finalMessage()") < source.indexOf("const replaceDrafts = conn.transaction"),
    "draft replacement transaction must start only after writer completion"
  );
  assert.ok(
    source.indexOf('SELECT id FROM drafts WHERE topic_id = ?') < source.indexOf('DELETE FROM drafts WHERE topic_id = ?'),
    "old draft ids must remain captured inside the replacement transaction"
  );
}

async function testDraftGenerationChoicesUiContract() {
  const root = process.cwd();
  const [page, route, bodyImagesRoute] = await Promise.all([
    fs.readFile(path.join(root, "src/app/[account]/edit/[id]/page.tsx"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/drafts/[id]/route.ts"), "utf8"),
    fs.readFile(path.join(root, "src/app/api/drafts/[id]/body-images/route.ts"), "utf8"),
  ]);
  assert.match(page, /generation_choices: string \| null/);
  assert.match(page, /function parseGenerationChoices/);
  assert.match(page, /<GenerationChoicesPanel choices=\{generationChoices\} draft=\{draft\} \/>/);
  assert.match(page, /생성 후 편집됨/);
  assert.match(page, /전체 제목 후보/);
  assert.match(page, /전체 도입 후보/);
  assert.match(page, /<StructurePlanPanel plan=\{draft\.experience_metadata\?\.structure\.sectionPlan\}/);
  assert.match(page, /H2 구조 계획/);
  assert.match(page, /구조 편집됨/);
  assert.match(page, /apiFetch\(`\/api\/drafts\/\$\{id\}\/body-images`/);
  const patchPayload = page.match(/body: JSON\.stringify\(\{([\s\S]*?)\}\),/)?.[1] ?? "";
  assert.ok(patchPayload);
  assert.doesNotMatch(patchPayload, /generation_choices/);
  assert.match(route, /for \(const k of \["title", "body_md", "tags", "meta_description", "tistory_category"\]\)/);
  assert.doesNotMatch(route, /\["title", "body_md", "tags", "meta_description", "tistory_category", "generation_choices"\]/);
  assert.match(bodyImagesRoute, /storedImage\?\.heading === s\.heading/);
}

async function testChecklistCard() {
  const md = [
    "후킹", "", "안녕하세요.", "", "## 하나", "본문", "", "## 둘", "본문", "", "## 셋", "본문", "", "## 넷", "본문", "",
    "## 기억할 것", "정리합니다.", "", "- 물을 먼저 마셨다", "- **습도**를 확인했다", "- 청을 줄였다", "", "## 마무리", "끝",
  ].join("\n");
  assert.deepEqual(checklistSection(md), { sectionIndex: 4, items: ["물을 먼저 마셨다", "습도를 확인했다", "청을 줄였다"] });
  assert.ok(!bodyImageHeadings(md).some((heading) => heading.sectionIndex === 4));
  assert.equal(checklistSection(md.replace("- 청을 줄였다\n", "")), null, "2 items are not a checklist");
  assert.equal(checklistSection(md.replace("- 청을 줄였다", "- 청을 줄였다\n\n뒤에 문장")), null, "list must end the section");
  assert.deepEqual(wrapCardText("가나다 라마바 사아자", 6), ["가나다", "라마바", "사아자"]);
  const card = await renderChecklistCard(["물을 먼저 마셨다", "습도를 확인했다", "청을 줄였다"], { title: "체크리스트", footer: "테스트", theme: CHECKLIST_CARD_THEMES.main });
  assert.equal((await sharp(card).metadata()).width, 1024);
}

async function testThumbnailCopy() {
  const anchors = ["모과차 효능", "모과차"];
  assert.deepEqual(parseThumbnailCopy("<line1>모과차 효능</line1><line2>부작용부터 보세요</line2>", anchors),
    { lines: ["모과차 효능", "부작용부터 보세요"], accent: "모과차 효능", source: "model" });
  assert.equal(parseThumbnailCopy("<line1>모과차 효능 무조건</line1><line2>보세요</line2>", anchors), null);
  assert.equal(parseThumbnailCopy("<line1>환절기 목 관리</line1><line2>이 순서로 하세요</line2>", anchors), null);
  assert.equal(parseThumbnailCopy("<line1>모과차 효능</line1><line2>환절기에 처음 마신다면 꼭 알아둘 것</line2>", anchors), null);
  const fallback = fallbackThumbnailCopy("모과차 효능, 목 칼칼한 환절기에 처음 마신다면 알아둘 것", "모과차 효능");
  assert.equal(fallback.lines[0], "모과차 효능");
  assert.ok([...fallback.lines[1].replace(/\s/g, "")].length <= 11);
  assert.equal(fallback.accent, "모과차 효능");
  const viaModel = await generateThumbnailCopy("모과차 효능, 목 칼칼한 환절기에", "모과차 효능", "모과차",
    async () => "<line1>모과차 효능</line1><line2>목 칼칼할 때 순서</line2>");
  assert.equal(viaModel.source, "model");
  const onError = await generateThumbnailCopy("모과차 효능, 목 칼칼한 환절기에", "모과차 효능", null, async () => { throw new Error("offline"); });
  assert.equal(onError.source, "fallback");
  assert.deepEqual(splitAccent("부작용과 모과차 고르기", "모과차 효능"), [
    { text: "부작용과 ", accent: false }, { text: "모과차", accent: true }, { text: " 고르기", accent: false },
  ]);
  assert.equal(thumbnailTheme("ai_daily").layout, "bottom-box", "소담이 자막은 아래(위쪽 띠는 얼굴을 가림, 11-17)");
  assert.equal(thumbnailTheme("hodubangjeong"), THUMBNAIL_THEMES.main);
  const base = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#888" } }).jpeg().toBuffer();
  const out = await applyThumbnailCopyOverlay(base, viaModel, THUMBNAIL_THEMES.moscato21);
  assert.equal((await sharp(out).metadata()).width, 64);
}

function testRelatedQueries() {
  assert.deepEqual(relatedQuerySeeds("5등급 요양원 비용", "5등급 요양원 비용"), ["5등급 요양원 비용", "5등급 요양원"]);
  // 긴 키워드는 앞머리로만 줄인다. 낱말 하나("고르는")로 찾으면 다른 소재가 섞인다.
  assert.deepEqual(relatedQuerySeeds("고양이 털 흡입기 고르는 기준", "고양이 털 흡입기"), ["고양이 털 흡입기 고르는 기준", "고양이 털 흡입기", "고양이 털"]);
  assert.deepEqual(relatedQuerySeeds("모과차 효능", null), ["모과차 효능", "모과차"]);
  assert.deepEqual(selectRelatedQueries("모과차 효능", [
    ["모과차 효능", ["모과차 효능", "모과차 효능 부작용", "다이소 모과차", "모과차 효능 노래"]],
    ["모과차", ["모과차 만드는 법", "유자차"]],
  ]), ["모과차 효능 부작용", "모과차 만드는 법"]);
  const context = contentStudioContext({ primaryQuery: "모과차 효능", relatedQueries: ["모과차 효능 부작용", "모과차 만드는 법"] });
  assert.deepEqual(relatedQueryTails(context), ["부작용", "만드는", "법"].filter((word) => [...word].length >= 2));
  const [front, back] = scoreTitleCandidates([
    { id: "front", text: "모과차 효능과 부작용, 환절기에 마시는 법", archetype: context.assignedTitleArchetype },
    { id: "back", text: "환절기에 마시는 모과차 효능, 알아둘 것", archetype: context.assignedTitleArchetype },
  ], context);
  assert.ok(front.reasons.includes("keyword first +6"));
  assert.ok(front.reasons.some((reason) => reason.startsWith("related query +")));
  assert.ok(!back.reasons.includes("keyword first +6"));
}

function testWritingCleanup() {
  assert.equal(limitExampleMarkers("예를 들어 A.\n그리고 예를 들어, B.\n(예를 들면 C)"), "예를 들어 A.\n그리고 B.\n(C)");
  const lead = "대부분은 피로 때문에 생겨요.\n잠을 설치면 살펴볼 만해요.\n이 글은 원인을 먼저 정리해요.\n저도 한동안 밤마다 그랬어요.\n가볍게 넘길 때와 아닐 때가 달라요.\n이어서 구분 기준을 나눠볼게요.";
  assert.equal(stripIntroPreviewLines(lead), "대부분은 피로 때문에 생겨요.\n잠을 설치면 살펴볼 만해요.\n저도 한동안 밤마다 그랬어요.\n가볍게 넘길 때와 아닐 때가 달라요.");
  // 지우면 4줄 미만이 되면 원문을 유지한다.
  const short = "A예요.\n이 글은 B를 정리해요.\nC예요.\nD예요.";
  assert.equal(stripIntroPreviewLines(short), short);
}

function testDraftSystemPromptContract() {
  // 2026-11-04: 생활 경험은 허용, 쇼핑 상품 사용 후기·치료 효과 체험만 금지.
  assert.match(draftSystemPrompt(), /화자\(블로거\)의 1인칭 경험을 자연스럽게 씁니다/);
  assert.match(draftSystemPrompt(), /① 쇼핑 상품 체험/);
  assert.match(draftSystemPrompt(), /② 치료 효과 체험/);
  assert.match(draftSystemPrompt(), /해요체 중심/);
  assert.doesNotMatch(draftSystemPrompt(), /구체 경험 \*\*2회 이상/);
  assert.match(draftSystemPrompt(), /소제목\(`##`\) 4~7개/);
  assert.match(draftSystemPrompt(), /0~3개 권장/);
  assert.match(draftSystemPrompt(), /마무리" \*\*직전 섹션\*\*은 체크리스트/);
  assert.match(draftSystemPrompt(), /비마무리 H2별 이미지는 자동으로 붙으므로/);
}

function testExperienceCompositionInspection() {
  const experienceProfile = EXPERIENCE_PROFILES.실패후조정;
  const good = inspectExperienceComposition(`제가 처음 직접 시도했을 때는 기대와 달리 실패했습니다.

## 처음 실패한 장면
당시 양을 잘못 잡았고, 저는 불편을 직접 확인했습니다.

## 조건을 바꾼 재시도
원인을 기록한 뒤 한 조건을 바꿔 다시 시도했습니다.

## 전후 차이
제가 같은 시간에 비교했더니 이전보다 나았지만 한계도 느꼈습니다.

## 최종 판단
저는 직접 비교한 경험을 바탕으로 다음에는 같은 조건을 유지하되 불편하면 중단하겠습니다.`, experienceProfile);
  assert.equal(good.status, "good");
  assert.equal(good.metrics.introExperience, true);
  assert.ok(good.metrics.experiencedBodySections >= 2);
  assert.equal(good.metrics.closingExperience, true);
  assert.equal(good.metrics.closingJudgment, true);
  assert.ok(good.metrics.signalMatches.length > 0);

  const warn = inspectExperienceComposition(`제가 직접 해봤습니다.

## 첫 장면
저는 같은 시간에 직접 확인했습니다.

## 두 번째 장면
제가 다른 조건에서 직접 비교했습니다.

## 마무리
제 판단은 이 조건을 선택해 유지하는 것입니다.`, experienceProfile);
  assert.equal(warn.status, "bad");
  assert.equal(warn.metrics.introExperience, true);
  assert.equal(warn.metrics.experiencedBodySections, 2);
  assert.equal(warn.metrics.signalMatches.length, 0);

  const bad = inspectExperienceComposition(`일반적인 원리와 기준을 설명합니다.

## 사용법
정해진 순서를 안내합니다.

## 정리
주의사항을 요약합니다.`, experienceProfile);
  assert.equal(bad.status, "bad");
  assert.equal(bad.metrics.experienceMarkerCount, 0);

  // 단독 "봤·보니·샀·당시"는 일반 서술이라 1인칭과 함께 있어도 경험으로 세지 않는다.
  const narration = inspectExperienceComposition(`저는 TV에서 봤는데 당시 연구가 많았습니다.

## 배경
제가 알고 보니 많은 분들이 이미 샀다고 합니다.

## 정리
저는 기준만 요약합니다.`, experienceProfile);
  assert.equal(narration.metrics.experienceMarkerCount, 0);
  const attached = inspectExperienceComposition(`저는 아침에 마셔 보니 속이 편했습니다.

## 고른 과정
제가 두 제품을 사 봤고 성분표를 살펴봤어요.

## 정리
저는 이 조건을 유지하겠습니다.`, experienceProfile);
  assert.equal(attached.metrics.introExperience, true);
  assert.equal(attached.metrics.experiencedBodySections, 1);
}

function testTopicUniverseStore() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const firstSeen = "2000-01-01 00:00:00";
    const candidate = discoverEntities([{ text: "아비시니안 오일 효능", source: "trend", category: "뷰티" }])[0];
    const entityId = upsertContentEntity(conn, candidate);
    conn.prepare("UPDATE content_entities SET first_seen_at = ? WHERE id = ?").run(firstSeen, entityId);
    upsertContentEntity(conn, {
      ...candidate,
      aliases: [...candidate.aliases, "아비시니안오일"],
      source: "autocomplete",
      evidence: ["아비시니안 오일 가격 비교"],
    });
    const entityRow = conn.prepare("SELECT aliases, source, first_seen_at AS firstSeen FROM content_entities WHERE id = ?")
      .get(entityId) as { aliases: string; source: string; firstSeen: string };
    assert.equal(entityRow.firstSeen, firstSeen);
    assert.ok((JSON.parse(entityRow.aliases) as string[]).includes("아비시니안오일"));
    assert.deepEqual(JSON.parse(entityRow.source), {
      sources: ["autocomplete", "trend"],
      evidence: ["아비시니안 오일 가격 비교", "아비시니안 오일 효능"],
    });

    const blueprint = buildTopicBlueprint({
      title: "아비시니안 오일 효능과 사용 후기",
      keyword: "아비시니안 오일 효능",
      category: "뷰티",
      intent: "benefit",
      cluster: "아비시니안 오일",
    });
    const experienceProfile = getExperienceProfile(blueprint.experienceArchetype);
    assert.ok(experienceProfile);
    const sectionPlan = assembleSectionStructure({
      structure: blueprint.structureArchetype,
      subject: blueprint.entity.canonicalName,
      sourceKey: "아비시니안 오일|뷰티",
      experienceArchetype: blueprint.experienceArchetype,
      experienceMoments: experienceProfile.bodyMoments,
      closingDirection: experienceProfile.closingDirection,
      imageRoles: blueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
    });
    const plannedBlueprint = {
      ...blueprint,
      structureArchetype: { ...blueprint.structureArchetype, sectionPlan },
    };
    const insertTopic = conn.prepare("INSERT INTO topics (title, category) VALUES (?, '뷰티')");
    const topicOne = Number(insertTopic.run("shadow one").lastInsertRowid);
    const topicTwo = Number(insertTopic.run("shadow two").lastInsertRowid);
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        structureArchetype: { ...blueprint.structureArchetype, h2Count: 3 },
      }),
      /H2·인용구·체크리스트/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        visualPlan: { ...blueprint.visualPlan, sceneRolePool: [] },
      }),
      /visual plan/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        visualPlan: {
          ...blueprint.visualPlan,
          sceneRolePool: blueprint.visualPlan.sceneRolePool.map(() => blueprint.visualPlan.sceneRolePool[0]),
        },
      }),
      /visual plan/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        experienceArchetype: "지원하지않는경험",
      }),
      /archetype/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...plannedBlueprint,
        structureArchetype: {
          ...plannedBlueprint.structureArchetype,
          sectionPlan: { ...sectionPlan, experienceArchetype: "다른경험" },
        },
      }),
      /H2 섹션 계획/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...plannedBlueprint,
        structureArchetype: {
          ...plannedBlueprint.structureArchetype,
          sectionPlan: {
            ...sectionPlan,
            sections: sectionPlan.sections.map((section) => section.heading === "마무리" ? { ...section, quoteCount: 1 } : section),
          },
        },
      }),
      /H2 섹션 계획/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        structureArchetype: { ...blueprint.structureArchetype, label: "다른 구조" },
      }),
      /archetype/
    );
    assert.throws(
      () => insertTopicBlueprint(conn, topicOne, {
        ...blueprint,
        visualPlan: {
          ...blueprint.visualPlan,
          diversity: { ...blueprint.visualPlan.diversity, variedActions: false as true },
        },
      }),
      /visual plan/
    );
    insertTopicBlueprint(conn, topicOne, plannedBlueprint);
    insertTopicBlueprint(conn, topicTwo, blueprint);
    insertTopicBlueprint(conn, topicOne, { ...plannedBlueprint, primaryQuery: "수정된 질의" });
    const rows = conn.prepare("SELECT topic_id AS topicId, primary_query AS primaryQuery, fingerprint, situation, seasonal_context AS season, visual_plan AS visual FROM topic_blueprints ORDER BY topic_id")
      .all() as { topicId: number; primaryQuery: string; fingerprint: string; situation: string; season: string; visual: string }[];
    assert.equal(rows.length, 2);
    assert.equal(rows[0].primaryQuery, "수정된 질의");
    assert.equal(rows[0].fingerprint, rows[1].fingerprint);
    assert.deepEqual(JSON.parse(rows[0].situation), blueprint.situation);
    assert.deepEqual(JSON.parse(rows[0].season), blueprint.seasonalContext);
    assert.deepEqual(JSON.parse(rows[0].visual), blueprint.visualPlan);
    assert.deepEqual(loadTopicBlueprint(conn, topicOne)?.structureArchetype.sectionPlan, sectionPlan);
    conn.prepare(
      `UPDATE topic_blueprints
       SET experience_archetype = ?, title_archetype = ?, intro_archetype = ?, structure_archetype = ?
       WHERE topic_id = ?`
    ).run("최근 경험", "최근 제목", "최근 도입", JSON.stringify({ ...blueprint.structureArchetype, id: "recent-structure" }), topicTwo);
    assert.deepEqual(loadRecentArchetypes(conn, 1), ["최근 경험", "최근 제목", "최근 도입", "recent-structure"]);
    assert.equal(loadRecentArchetypes(conn, 0).length, 0);
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicOne);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints WHERE topic_id = ?").get(topicOne) as { count: number }).count, 0);
  } finally {
    conn.close();
  }
}

function testTopicUniverseReadHelpers() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    const insertTopic = conn.prepare("INSERT INTO topics (title, category) VALUES (?, '건강')");
    const oldTopic = Number(insertTopic.run("오래된 draft").lastInsertRowid);
    const newTopic = Number(insertTopic.run("최신 draft").lastInsertRowid);
    const queuedTopic = Number(insertTopic.run("draft 없는 queued blueprint").lastInsertRowid);
    const oldBlueprint = buildTopicBlueprint({ title: "일주일 동안 직접 기록", category: "건강", intent: "review" });
    const newBlueprint = buildTopicBlueprint({ title: "중단한 직접 경험", category: "건강", intent: "review" });
    const queuedBlueprint = buildTopicBlueprint({ title: "아직 생성하지 않은 경험", category: "건강", intent: "review" });
    insertTopicBlueprint(conn, oldTopic, { ...oldBlueprint, experienceArchetype: "일주일기록" });
    insertTopicBlueprint(conn, newTopic, { ...newBlueprint, experienceArchetype: "중단" });
    insertTopicBlueprint(conn, queuedTopic, { ...queuedBlueprint, experienceArchetype: "첫시도" });

    const loaded = loadTopicBlueprint(conn, oldTopic);
    assert.ok(loaded);
    assert.deepEqual(loaded, { ...oldBlueprint, experienceArchetype: "일주일기록" });
    assert.equal(loadTopicBlueprint(conn, 999_999), null);

    const insertDraft = conn.prepare(
      "INSERT INTO drafts (topic_id, title, body_md, generated_at) VALUES (?, ?, '# body', ?)"
    );
    insertDraft.run(oldTopic, "old", "2026-07-10 10:00:00");
    insertDraft.run(newTopic, "new", "2026-07-11 10:00:00");
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn), ["중단", "일주일기록"]);
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn, 30, newTopic), ["일주일기록"]);
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn, 1), ["중단"]);
    assert.deepEqual(loadRecentDraftExperienceArchetypes(conn, 0), []);

    conn.prepare("UPDATE topic_blueprints SET situation = '{\"audience\":42}' WHERE topic_id = ?").run(oldTopic);
    assert.equal(loadTopicBlueprint(conn, oldTopic), null);
    conn.prepare("UPDATE topic_blueprints SET situation = ? WHERE topic_id = ?").run(JSON.stringify(oldBlueprint.situation), oldTopic);
    conn.prepare("UPDATE topic_blueprints SET visual_plan = '{}' WHERE topic_id = ?").run(oldTopic);
    assert.equal(loadTopicBlueprint(conn, oldTopic), null);
  } finally {
    conn.close();
  }
}

async function testDraftRouteExperienceMetadata() {
  const conn = db();
  const topic = conn.prepare(
    `INSERT INTO topics (title, keyword, category, difficulty, status)
     VALUES (?, ?, ?, 1, 'review')`
  ).run("실패 뒤 조건을 바꾼 기록", "조건 조정", "생활건강::생활건강 가이드");
  const topicId = Number(topic.lastInsertRowid);
  try {
    const generatedBlueprint = Array.from({ length: 50 }, (_, index) => buildTopicBlueprint({
      title: `실패 뒤 조건을 바꾼 기록 ${index}`,
      keyword: `조건 조정 ${index}`,
      category: "생활건강::생활건강 가이드",
      intent: "how_to",
    })).find((candidate) => candidate.structureArchetype.h2Count === 5 && candidate.structureArchetype.quoteCount === 4);
    assert.ok(generatedBlueprint);
    const sectionPlan = assembleSectionStructure({
      structure: generatedBlueprint.structureArchetype,
      subject: generatedBlueprint.entity.canonicalName,
      sourceKey: "조건 조정|생활건강",
      experienceArchetype: "실패후조정",
      experienceMoments: EXPERIENCE_PROFILES.실패후조정.bodyMoments,
      closingDirection: EXPERIENCE_PROFILES.실패후조정.closingDirection,
      imageRoles: generatedBlueprint.visualPlan.sceneRolePool.map((scene) => scene.role),
    });
    const blueprint = {
      ...generatedBlueprint,
      experienceArchetype: "실패후조정",
      structureArchetype: { ...generatedBlueprint.structureArchetype, sectionPlan },
    };
    insertTopicBlueprint(conn, topicId, blueprint);
    const draft = conn.prepare(
      `INSERT INTO drafts (topic_id, title, body_md, tags, meta_description, tistory_category, generated_at)
       VALUES (?, ?, ?, '', '', ?, datetime('now'))`
    ).run(topicId, "조건 조정 초안", blueprintQualityBody(), "생활건강::생활건강 가이드");
    const draftId = Number(draft.lastInsertRowid);

    const getResponse = await getDraft(new Request(`http://localhost/api/drafts/${draftId}`), {
      params: Promise.resolve({ id: String(draftId) }),
    });
    const getPayload = await getResponse.json() as { experience_metadata: ReturnType<typeof buildExperienceMetadata> | null };
    assert.equal(getResponse.status, 200);
    assert.equal(getPayload.experience_metadata?.archetype, "실패후조정");
    assert.equal(getPayload.experience_metadata?.structure.id, STRUCTURE_ARCHETYPES[1].id);
    assert.deepEqual(getPayload.experience_metadata?.structure.sectionPlan, sectionPlan);

    const patchResponse = await patchDraft(new Request(`http://localhost/api/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ body_md: blueprintQualityBody(), experience_metadata: { archetype: "중단" } }),
    }), { params: Promise.resolve({ id: String(draftId) }) });
    const patchPayload = await patchResponse.json() as {
      quality_report: string;
      experience_metadata: ReturnType<typeof buildExperienceMetadata> | null;
    };
    assert.equal(patchPayload.experience_metadata?.archetype, "실패후조정");
    const quality = JSON.parse(patchPayload.quality_report) as ReturnType<typeof analyzeDraftQuality>;
    assert.equal(quality.checks.find((check) => check.label === "소제목 구조")?.message, "소제목 5개 / 계약 5개");
    assert.notEqual(quality.checks.find((check) => check.label === "경험 구성")?.status, "bad");

    const metadataOnlyResponse = await patchDraft(new Request(`http://localhost/api/drafts/${draftId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ experience_metadata: { archetype: "중단" } }),
    }), { params: Promise.resolve({ id: String(draftId) }) });
    const metadataOnly = await metadataOnlyResponse.json() as { experience_metadata: ReturnType<typeof buildExperienceMetadata> | null };
    assert.equal(metadataOnly.experience_metadata?.archetype, "실패후조정");
  } finally {
    conn.prepare("DELETE FROM topics WHERE id = ?").run(topicId);
  }
}

function testTopicUniverseBackfill() {
  const conn = new Database(":memory:");
  try {
    conn.pragma("foreign_keys = ON");
    migrateDatabase(conn);
    conn.prepare(
      `INSERT INTO topics (title, keyword, category, topic_intent, topic_cluster)
       VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)`
    ).run(
      "마그네슘 복용시간과 저녁 루틴",
      "마그네슘 복용시간",
      "생활건강::몸 건강정보",
      "how_to",
      "마그네슘",
      "장마철 빨래건조대 보관 방법",
      "빨래건조대 보관방법",
      "리빙::리빙 정보",
      "storage",
      "빨래건조대"
    );
    assert.deepEqual(backfillTopicUniverse(conn), { candidates: 2, inserted: 2, failed: 0, upgradedVisualPlans: 0 });
    assert.deepEqual(backfillTopicUniverse(conn), { candidates: 0, inserted: 0, failed: 0, upgradedVisualPlans: 0 });
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM topic_blueprints").get() as { count: number }).count, 2);
    assert.equal((conn.prepare("SELECT COUNT(*) AS count FROM content_entities").get() as { count: number }).count, 2);
    const sources = conn.prepare("SELECT source FROM content_entities ORDER BY id").all() as { source: string }[];
    assert.ok(sources.every((row) => (JSON.parse(row.source).sources as string[]).includes("topic-backfill")));
  } finally {
    conn.close();
  }
}

async function testTopicSuggestionShadowContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
  const dedupe = source.indexOf("findNearDuplicate(");
  const portfolio = source.indexOf("selectTopicPortfolio(");
  const diversePortfolio = source.indexOf("selectDiverseTopicPortfolio(");
  const topicInsert = source.indexOf("INSERT INTO topics (");
  assert.match(source, /buildTopicBlueprint\(/);
  assert.match(source, /insertTopicBlueprint\(conn, topicId, blueprint\)/);
  assert.match(source, /ORDER BY id DESC/);
  assert.ok(dedupe >= 0 && dedupe < portfolio, "dedupe must remain before portfolio selection");
  assert.ok(portfolio < topicInsert, "portfolio selection must remain before topic insertion");
  assert.ok(portfolio < diversePortfolio && diversePortfolio < topicInsert, "diversity selection must run after baseline portfolio and before insert");
  assert.ok(source.indexOf("buildTopicBlueprint(") < topicInsert, "blueprints must be built before the transaction insert");
  assert.ok(source.indexOf("insertTopicBlueprint(conn, topicId, blueprint)") > topicInsert, "blueprints must be stored after each topic insert");
  assert.doesNotMatch(source.slice(0, portfolio), /fingerprint/);
  assert.match(source, /shadowEntityErrors\+\+/);
  assert.match(source, /shadowBlueprintErrors\+\+/);
  assert.match(source, /entityStoreErrors: shadowEntityErrors/);
  assert.match(source, /picked = baselinePicked/);
  // 성과 기반 차등 배분: 카테고리별 몫(allocation)을 만들고, 생성량은 그 중 최대치 기준.
  // balanceCounts(최근 14일 실적)를 함께 넘겨야 회차별 반올림 오차가 다음 회차에서 상계된다.
  // 주간 상한은 배분 인자(weeklyLimits)로 넘겨야 한다 — 배분 결과를 밖에서 깎으면 그 슬롯이
  // 사라져 추천이 0건이 된다(2026-09-02 교착).
  assert.match(source, /allocateCategoryCounts\(requestedCategories, perCategory, balanceCounts, weeklyLimits, total\)/);
  assert.match(source, /balanceCounts = recentTopicCountsByCategoryForTrack\(14, "search", \{ since: CATEGORY_BALANCE_SINCE \}\)/);
  // 주간 상한은 갈래·기준 시각과 무관하게 실제 7일을 센다.
  assert.match(source, /weeklyCounts = recentTopicCountsByCategory\(7\)/);
  const allocationCall = source.indexOf("allocateCategoryCounts(requestedCategories");
  assert.ok(
    source.indexOf("weeklyLimits[cat] = remaining") >= 0 &&
      source.indexOf("weeklyLimits[cat] = remaining") < allocationCall,
    "주간 상한 남은 몫은 배분 호출 전에 계산돼야 한다"
  );
  assert.doesNotMatch(source, /allocation\[cat\] = Math\.min/);
  assert.match(source, /calculateGenerationTarget\(maxAllocation\)/);
  assert.match(source, /selectTopicPortfolio\(preliminary, allocation\)/);
  assert.match(source, /categoryWeeklyCap\(cat\)/);
  const focusSelection = source.indexOf("picked = selectEditorialFocus(");
  assert.ok(source.indexOf("gated.push(s)") < focusSelection && diversePortfolio < focusSelection);
  assert.ok(focusSelection < topicInsert, "temporary focus applies only to gated new candidates");
  assert.match(source, /seasonPromptLines\(input.now, input.activeSeasons, !focusInstructions\)/);
  assert.match(source, /if \(blueprint.seasonalContext.editorialFocus\) throw error/);
  assert.doesNotMatch(source, /UPDATE topics|UPDATE topic_blueprints|DELETE FROM topics/);
}

function diversityBlueprint(overrides: Partial<DiversityBlueprintSnapshot> = {}): DiversityBlueprintSnapshot {
  return {
    category: "health",
    entity: "magnesium",
    intent: "how_to",
    angle: "timing",
    situationKey: "{}",
    fingerprint: "magnesium|how_to|timing",
    experienceArchetype: "first",
    titleArchetype: "question",
    introArchetype: "scene",
    structureArchetype: "structure-1",
    ...overrides,
  };
}

function diversityCandidate<T>(
  item: T,
  baselineScore: number,
  originalIndex: number,
  overrides: Partial<DiversityCandidate<T>> = {}
): DiversityCandidate<T> {
  return {
    item,
    category: "health",
    strategy: "evergreen",
    baselineScore,
    blueprint: diversityBlueprint(),
    originalIndex,
    ...overrides,
  };
}

function testTopicDiversitySizing() {
  assert.deepEqual(diversityWindowSizes(4), { short: 12, medium: 56, long: 180 });
  assert.deepEqual(diversityWindowSizes(10), { short: 30, medium: 140, long: 450 });
  assert.equal(calculateGenerationTarget(5), 15);
  assert.equal(calculateGenerationTarget(5, { retentionBps: 100 }), 24);
  assert.equal(calculateGenerationTarget(5, { retentionBps: 100, max: 20 }), 20);
  assert.equal(calculateGenerationTarget(100), 24);
}

function testTopicDiversityScoring() {
  const recent = diversityBlueprint();
  const profile = buildRecentDiversityProfile([recent], 4);
  const same = diversityCandidate("same", 80, 0);
  const differentAngle = diversityCandidate("different-angle", 80, 1, {
    blueprint: diversityBlueprint({
      angle: "dosage",
      fingerprint: "magnesium|how_to|dosage",
      experienceArchetype: "adjustment",
      titleArchetype: "comparison",
      introArchetype: "question",
      structureArchetype: "structure-2",
    }),
  });
  const unseen = diversityCandidate("unseen", 80, 2, {
    blueprint: diversityBlueprint({
      entity: "vitamin-d",
      angle: "sunlight",
      fingerprint: "vitamin-d|how_to|sunlight",
      experienceArchetype: "observation",
      titleArchetype: "guide",
      introArchetype: "change",
      structureArchetype: "structure-3",
    }),
  });
  const sameScore = scoreCandidateDiversity(same, profile, []);
  const differentAngleScore = scoreCandidateDiversity(differentAngle, profile, []);
  const unseenScore = scoreCandidateDiversity(unseen, profile, []);
  assert.equal(sameScore.adjustment, -24);
  assert.ok(differentAngleScore.adjustment > sameScore.adjustment);
  assert.ok(unseenScore.adjustment > 0);
  assert.ok(unseenScore.reasons.some((reason) => reason.includes("unseen entity")));

  const withoutBatch = scoreCandidateDiversity(differentAngle, buildRecentDiversityProfile([], 4), []);
  const withBatch = scoreCandidateDiversity(differentAngle, buildRecentDiversityProfile([], 4), [same]);
  assert.ok(withBatch.adjustment < withoutBatch.adjustment);
  assert.ok(withBatch.reasons.some((reason) => reason.includes("batch entity")));
}

function testTopicDiversityPortfolio() {
  const candidates: DiversityCandidate<string>[] = [];
  const strategies = ["trend", "evergreen", "longtail", "experiment"] as const;
  let index = 0;
  for (const category of ["health", "living"]) {
    for (const strategy of strategies) {
      for (let n = 0; n < 4; n++) {
        candidates.push(diversityCandidate(`${category}-${strategy}-${n}`, 100 - n, index++, {
          category,
          strategy,
          blueprint: diversityBlueprint({
            category,
            entity: `${category}-entity-${strategy}-${n}`,
            angle: `angle-${strategy}-${n}`,
            fingerprint: `${category}-${strategy}-${n}`,
          }),
        }));
      }
    }
  }
  const result = selectDiverseTopicPortfolio(candidates, 10, buildRecentDiversityProfile([], 4));
  assert.equal(result.selected.length, 20);
  assert.deepEqual(result.summary.categories, { health: 10, living: 10 });
  assert.equal(new Set(result.selected).size, result.selected.length);
  assert.ok((result.summary.strategies.trend ?? 0) >= 2);
  assert.ok((result.summary.strategies.evergreen ?? 0) >= 6);
  assert.ok((result.summary.strategies.longtail ?? 0) >= 4);

  const profile = buildRecentDiversityProfile([diversityBlueprint()], 4);
  const highBaseline = diversityCandidate("high", 130, 0);
  const diverse = diversityCandidate("diverse", 90, 1, {
    blueprint: diversityBlueprint({ entity: "new", angle: "new", fingerprint: "new" }),
  });
  assert.deepEqual(selectDiverseTopicPortfolio([highBaseline, diverse], 1, profile).selected, ["high"]);
  const protectedHigh = diversityCandidate("protected-high", 100, 0);
  const lowerByThirteen = diversityCandidate("lower-by-thirteen", 87, 1, {
    blueprint: diversityBlueprint({ entity: "fresh", angle: "fresh", fingerprint: "fresh" }),
  });
  assert.deepEqual(
    selectDiverseTopicPortfolio([protectedHigh, lowerByThirteen], 1, profile).selected,
    ["protected-high"]
  );
}

function testTopicDiversityDeterminism() {
  const candidates = [
    diversityCandidate("first", 90, 0, { blueprint: null }),
    diversityCandidate("second", 90, 1, { blueprint: null }),
    diversityCandidate("first", 100, 2, { blueprint: null }),
  ];
  const before = structuredClone(candidates);
  const profile = buildRecentDiversityProfile([], 4);
  const first = selectDiverseTopicPortfolio(candidates, 3, profile);
  const second = selectDiverseTopicPortfolio(candidates, 3, profile);
  assert.deepEqual(first, second);
  assert.deepEqual(candidates, before);
  assert.deepEqual(first.selected, ["first", "second"]);
  assert.deepEqual(first.diagnostics.map((item) => item.adjustment), [0, 0]);
}

function testTopicDiversitySyntheticPool() {
  const strategies = ["trend", "evergreen", "longtail", "experiment"] as const;
  const candidates = Array.from({ length: 70 }, (_, index) => {
    const category = `category-${index % 5}`;
    return diversityCandidate(index, 100 - (index % 11), index, {
      category,
      strategy: strategies[index % strategies.length],
      blueprint: diversityBlueprint({
        category,
        entity: `entity-${index % 14}`,
        angle: `angle-${index % 9}`,
        fingerprint: `fingerprint-${index}`,
        experienceArchetype: `experience-${index % 8}`,
        titleArchetype: `title-${index % 7}`,
        introArchetype: `intro-${index % 6}`,
        structureArchetype: `structure-${index % 5}`,
      }),
    });
  });
  const result = selectDiverseTopicPortfolio(candidates, 6, buildRecentDiversityProfile([], 10));
  assert.equal(result.selected.length, 30);
  assert.deepEqual(Object.values(result.summary.categories), [6, 6, 6, 6, 6]);
  assert.ok(result.summary.uniqueEntities >= 10);
  assert.ok(result.summary.uniqueAngles >= 7);
  assert.ok(result.summary.uniqueArchetypes >= 15);
}

function testTopicDiversityStore() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE topics (id INTEGER PRIMARY KEY, category TEXT NOT NULL, status TEXT NOT NULL);
      CREATE TABLE content_entities (id INTEGER PRIMARY KEY, normalized_name TEXT NOT NULL);
      CREATE TABLE topic_blueprints (
        topic_id INTEGER PRIMARY KEY, entity_id INTEGER NOT NULL, intent TEXT NOT NULL, angle TEXT NOT NULL,
        situation TEXT NOT NULL, fingerprint TEXT NOT NULL, experience_archetype TEXT NOT NULL,
        title_archetype TEXT NOT NULL, intro_archetype TEXT NOT NULL, structure_archetype TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO topics VALUES (1, 'health', 'published'), (2, 'living', 'queued');
      INSERT INTO content_entities VALUES (1, 'older-entity'), (2, 'newer-entity');
      INSERT INTO topic_blueprints VALUES
        (1, 1, 'how_to', 'timing', '{"timing":"morning","audience":"adult"}', 'older', 'exp-1', 'title-1', 'intro-1', '{"id":"structure-1"}', '2026-01-02'),
        (2, 2, 'review', 'cost', 'malformed', 'newer', 'exp-2', 'title-2', 'intro-2', 'malformed', '2026-01-01');
    `);
    const profile = loadRecentDiversityProfile(conn, 4);
    assert.deepEqual(profile.long.records.map((record) => record.entity), ["older-entity", "newer-entity"]);
    assert.equal(profile.long.records[0].structureArchetype, "structure-1");
    assert.equal(profile.long.records[0].situationKey, '{"audience":"adult","timing":"morning"}');
    assert.equal(profile.long.records[1].situationKey, "");
    assert.equal(profile.long.records[1].structureArchetype, "");
  } finally {
    conn.close();
  }
}

function contentStudioContext(overrides: Partial<ContentStudioContext> = {}): ContentStudioContext {
  return {
    primaryQuery: "루테인 후기",
    entity: "루테인",
    intent: "후기",
    angle: "직접 먹어본 변화와 아쉬운 점",
    assignedTitleArchetype: "경험고백형",
    assignedIntroArchetype: "구체적장면",
    experienceProfile: {
      id: "일주일기록",
      outcomeTone: "mixed",
      signals: ["기록", "며칠"],
      detailAxes: ["복용 시점", "불편 정도"],
    },
    experienceDetailAxes: ["아침 식후", "눈의 피로"],
    recentSnapshots: [],
    ...overrides,
  };
}

function contentStudioXml(titleCount = 8, introCount = 3): string {
  const titles = Array.from({ length: titleCount }, (_, index) =>
    `<title id="t${index + 1}" archetype="${index === 0 ? "경험고백형" : "질문해결형"}">루테인 후기 후보 ${index + 1} 직접 살펴본 이야기</title>`
  ).join("\n");
  const intros = Array.from({ length: introCount }, (_, index) =>
    `<intro id="i${index + 1}" archetype="${index === 0 ? "구체적장면" : "독자질문"}"><hook>루테인 후기를 확인한 장면 ${index + 1}입니다.</hook><lead>처음 기준을 기록했어요.\n아침 식후에 직접 먹어봤습니다.\n며칠 동안 느낌을 살펴봤어요.\n아쉬운 점도 함께 남겨볼게요.</lead></intro>`
  ).join("\n");
  return `<candidates version="1">\n${titles}\n${intros}\n</candidates>`;
}

function replaceOnce(source: string, search: string, replacement: string): string {
  const index = source.indexOf(search);
  assert.notEqual(index, -1);
  return `${source.slice(0, index)}${replacement}${source.slice(index + search.length)}`;
}

function testContentStudioParser() {
  assert.deepEqual(parseContentStudioXml(contentStudioXml(8, 3)).titles.length, 8);
  const maximum = parseContentStudioXml(contentStudioXml(12, 5));
  assert.equal(maximum.titles.length, 12);
  assert.equal(maximum.intros.length, 5);

  // 하한은 넉넉하게 받는다 — 후보가 몇 개 모자란다고 배치를 버리면 고정 깡통 제목(fallback)으로 새기 때문이다.
  assert.equal(parseContentStudioXml(contentStudioXml(7, 3)).titles.length, 7);
  assert.equal(parseContentStudioXml(contentStudioXml(8, 8)).intros.length, 8);
  assert.throws(() => parseContentStudioXml(contentStudioXml(3, 3)), /4~12/);
  assert.throws(() => parseContentStudioXml(contentStudioXml(8, 9)), /2~8/);
  assert.throws(() => parseContentStudioXml(contentStudioXml(8, 1)), /2~8/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), 'id="t2"', 'id="t1"')), /중복 candidate id/);
  // 문구 결함(중복·마크업·여러 줄)은 그 후보만 버린다 — 하나 때문에 배치 전체를 fallback으로 보내지 않는다.
  assert.equal(parseContentStudioXml(replaceOnce(contentStudioXml(), "후보 2", "후보 1")).titles.length, 7);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(4, 3), "후보 2", "후보 1")), /4~12.*중복된 title/);
  assert.equal(parseContentStudioXml(`후보를 정리했습니다.\n${contentStudioXml()}\n이상입니다.`).titles.length, 8);
  // 모델이 열거에 없는 archetype을 발명하면 그 후보만 건너뛴다(종전엔 배치 전체를 버렸다).
  const invented = parseContentStudioXml(
    replaceOnce(contentStudioXml(9, 4), 'archetype="경험고백형"', 'archetype="없는유형"')
  );
  assert.equal(invented.titles.length, 8);
  assert.ok(invented.titles.every((candidate) => candidate.archetype !== "없는유형"));
  const inventedIntro = parseContentStudioXml(
    replaceOnce(contentStudioXml(8, 4), 'archetype="구체적장면"', 'archetype="없는유형"')
  );
  assert.equal(inventedIntro.intros.length, 3);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "<title ", "<unknown ")), /잘못된 tag|허용되지 않는 tag/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "\n<title", "외부문자\n<title")), /외부 text/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "\n<title", "\n<!-- no -->\n<title")), /주석/);
  assert.throws(() => parseContentStudioXml(replaceOnce(contentStudioXml(), "루테인 후기 후보", "<![CDATA[루테인]]> 후기 후보")), /CDATA/);
  assert.equal(parseContentStudioXml(replaceOnce(contentStudioXml(), "루테인 후기 후보", "## 루테인 후기 후보")).titles.length, 7);
  assert.throws(() => parseContentStudioXml(`${contentStudioXml()}${" ".repeat(31 * 1024)}`), /30KB/);

  const entities = parseContentStudioXml(contentStudioXml().replace("루테인 후기 후보 1", "루테인 &amp; 후기 후보 1"));
  assert.match(entities.titles[0].text, /루테인 & 후기/);
  assert.equal(parseContentStudioXml(`\`\`\`xml\n${contentStudioXml()}\n\`\`\``).titles.length, 8);
  assert.equal(parseContentStudioXml(contentStudioXml().replace('version="1"', "version='1'")).titles.length, 8);
  assert.match(parseContentStudioXml(contentStudioXml().replace("루테인 후기 후보 1", "루테인 &#38; 후기 후보 1")).titles[0].text, /&/);
  assert.equal(parseContentStudioXml(contentStudioXml().replace("루테인 후기 후보 1", "루테인 후기\n후보 1")).titles.length, 7);
  assert.equal(parseContentStudioXml(contentStudioXml().replace("루테인 후기를 확인한 장면 1입니다.", "루테인 후기\nhook 1")).intros.length, 2);
}

function testContentStudioIntroReplacement() {
  const hook = "루테인을 아침 식후에 처음 꺼낸 날이었어요.";
  const lead = "기준을 먼저 적었습니다.\n직접 먹어봤어요.\n며칠 동안 살펴봤습니다.\n아쉬운 점도 기록했어요.";
  const intro = assembleCanonicalIntro(hook, lead);
  assert.equal(intro, `${hook}\n\n안녕하세요.\n오늘도 건강한 하루를 이야기하는\n테스트블로거입니다.\n\n${lead}`);
  const body = "기존 인트로\r\n### H3는 본문 시작이 아님\r\n:::quote\r\n## 가짜 H2\r\n:::\r\n## 실제 H2\r\n본문";
  const replaced = replaceBodyIntro(body, intro);
  assert.equal(replaced, `${intro}\n\n## 실제 H2\n본문`);
  assert.equal(replaced.match(/안녕하세요\./g)?.length, 1);
  assert.throws(() => replaceBodyIntro("### H3만 있음\n본문", intro), /H2가 없습니다/);
  assert.throws(() => replaceBodyIntro(":::quote\n## 닫히지 않은 가짜 H2", intro), /닫히지 않았습니다/);
  const codeFence = "기존 도입\n\n```md\n## 코드 안 가짜 H2\n```\n\n## 실제 H2\n본문";
  assert.equal(replaceBodyIntro(codeFence, intro), `${intro}\n\n## 실제 H2\n본문`);
  const longFence = "기존 도입\n\n````md\n```\n## 네 개 fence 안 가짜 H2\n```\n````\n\n## 실제 H2\n본문";
  assert.equal(replaceBodyIntro(longFence, intro), `${intro}\n\n## 실제 H2\n본문`);
}

function testContentStudioScoring() {
  const context = contentStudioContext({
    primaryQuery: "루테인 직접 후기",
    recentSnapshots: [{
      title: "루테인 직접 후기, 며칠 기록하며 살펴본 변화",
      intro: assembleCanonicalIntro("루테인을 아침 식후에 꺼낸 날이었어요.", "처음 기준을 기록했어요.\n아침 식후에 먹었습니다.\n며칠 동안 살펴봤어요.\n불편 정도도 남겼습니다."),
      titleArchetype: "경험고백형",
      introArchetype: "구체적장면",
    }],
  });
  const titleInputs = [
    { id: "gap", text: "루테인을 며칠 먹고 남기는 직접 경험 후기", archetype: "경험고백형" },
    { id: "other", text: "루테인을 며칠 먹고 남기는 직접 경험 후기와 기록", archetype: "질문해결형" },
    { id: "recent", text: "루테인 직접 후기, 며칠 기록하며 살펴본 변화", archetype: "경험고백형" },
    { id: "formula", text: "루테인 직접 후기, 며칠 기록하며 확인한 변화", archetype: "경험고백형" },
    { id: "claim", text: "루테인으로 눈 피로를 무조건 해결한 직접 후기", archetype: "경험고백형" },
  ];
  const scoredTitles = scoreTitleCandidates(titleInputs, context);
  assert.ok(scoredTitles.find((item) => item.id === "gap")!.reasons.some((reason) => reason.includes("keyword token")));
  assert.ok(scoredTitles.find((item) => item.id === "gap")!.score > scoredTitles.find((item) => item.id === "other")!.score);
  assert.ok(scoredTitles.find((item) => item.id === "recent")!.reasons.some((reason) => reason.includes("recent similarity")));
  assert.ok(scoredTitles.find((item) => item.id === "formula")!.reasons.some((reason) => reason.includes("recent formula")));
  assert.equal(scoredTitles.find((item) => item.id === "claim")!.rejected, true);
  assert.equal(formulaSignature(titleInputs[2].text), formulaSignature(titleInputs[3].text));
  // 공식 표지가 없는 제목끼리는 '공식 반복'으로 감점하지 않는다.
  const plainContext = contentStudioContext({
    primaryQuery: "루테인 섭취 시간",
    recentSnapshots: [{ ...context.recentSnapshots[0], title: "루테인 아침 식후 섭취 기록" }],
  });
  const [plain] = scoreTitleCandidates([{ id: "plain", text: "루테인 섭취 시간 아침과 저녁 정리", archetype: "경험고백형" }], plainContext);
  assert.equal(formulaSignature("루테인 아침 식후 섭취 기록"), "PLAIN");
  assert.ok(!plain.reasons.some((reason) => reason.includes("recent formula")));
  assert.ok(textSimilarity(titleInputs[2].text, titleInputs[3].text) > 0.5);
  // 끝맺음 공식 반복 — PLAIN 제목이라도 최근 10편에 같은 맺음이 2번 이상이면 감점한다(2026-10-06).
  const endingContext = contentStudioContext({
    primaryQuery: "파스 붙이는 시간",
    recentSnapshots: ["양배추효능, 많이 먹으면 다 좋은 줄 알았는데 아니었어요", "베란다창문청소, 물만 세게 뿌리면 되는 줄 알았는데 아니었어요"]
      .map((title) => ({ ...context.recentSnapshots[0], title })),
  });
  assert.deepEqual(titleEndingFamilies("파스 붙이는 시간, 오래 붙일수록 낫는 줄 알았는데 아니었어요"), ["오해반전"]);
  const [reversal, fresh] = scoreTitleCandidates([
    { id: "reversal", text: "파스 붙이는 시간, 오래 붙일수록 낫는 줄 알았는데 아니었어요", archetype: "경험고백형" },
    { id: "fresh", text: "파스 붙이는 시간, 하루 몇 시간까지 괜찮을까요", archetype: "경험고백형" },
  ], endingContext);
  assert.ok(reversal.reasons.some((reason) => reason.includes("recent ending 오해반전")));
  assert.ok(!fresh.reasons.some((reason) => reason.includes("recent ending")));
  assert.match(buildContentStudioCandidatePrompt(endingContext), /ending: 오해반전/);
  assert.doesNotMatch(buildContentStudioCandidatePrompt(plainContext), /최근 제목에 이미 여러 번 쓴 끝맺음/);
  const englishIntent = scoreTitleCandidates([
    { id: "review", text: "루테인을 직접 먹어본 후기와 아쉬웠던 점", archetype: "경험고백형" },
  ], { ...context, intent: "review" });
  assert.ok(englishIntent[0].reasons.some((reason) => reason.includes("intent")));

  const introBase = {
    hook: "루테인 직접 후기를 남기려고 아침 식후에 꺼냈어요.",
    lead: "처음 기준을 기록했어요.\n아침 식후에 직접 먹었습니다.\n며칠 동안 눈의 피로를 살펴봤어요.\n불편 정도와 아쉬운 점도 남겼습니다.",
  };
  const intros = scoreIntroCandidates([
    { id: "assigned", ...introBase, archetype: "구체적장면" },
    { id: "other", hook: `${introBase.hook} 다른 날`, lead: introBase.lead, archetype: "독자질문" },
    { id: "recent", hook: "루테인을 아침 식후에 꺼낸 날이었어요.", lead: "처음 기준을 기록했어요.\n아침 식후에 먹었습니다.\n며칠 동안 살펴봤어요.\n불편 정도도 남겼습니다.", archetype: "구체적장면" },
  ], context);
  assert.ok(intros.find((item) => item.id === "assigned")!.score > intros.find((item) => item.id === "other")!.score);
  assert.ok(!intros.find((item) => item.id === "assigned")!.reasons.some((reason) => reason.includes("experience detail")));
  assert.ok(intros.find((item) => item.id === "recent")!.reasons.some((reason) => reason.includes("recent similarity")));

  // 모든 의도에서 근거 없는 경험 신호 가산을 끈다 — 프롬프트는 정답 선행을 요구하는데
  // 채점기가 체험 일기 어휘("기록"·"며칠")에 가산하면 둘이 싸운다.
  const informationalIntros = scoreIntroCandidates(
    [{ id: "assigned", ...introBase, archetype: "구체적장면" }],
    { ...context, intent: "how_to" }
  );
  assert.ok(!informationalIntros[0].reasons.some((reason) => reason.includes("experience detail")));
  assert.equal(informationalIntros[0].rejected, false);

  // 키워드 요구는 후크 한 줄이 아니라 도입부(hook+lead) 전체에 걸린다. 홈피드가 보여주는 유일한
  // 문장인 후크를 키워드 창고로 쓰지 않아도 되게 하려는 것 — 종전엔 조사만 붙어도("폐건전지는" !==
  // "폐건전지") 탈락했고, 인트로가 전멸하면 제목까지 fallback(고정 깡통 제목)으로 갈아치워졌다.
  const particleContext = contentStudioContext({
    primaryQuery: "폐건전지 버리는법",
    entity: "폐건전지 버리는법",
    angle: "직접 버려본 방법과 헷갈렸던 점",
    experienceDetailAxes: ["분리수거함 위치", "봉투 종류"],
  });
  const particleLead = "저는 처음엔 그냥 종량제 봉투에 넣었어요.\n직접 주민센터 수거함을 찾아가 봤습니다.\n봉투 종류를 잘못 골라 되돌아온 적도 있어요.\n헷갈렸던 기준을 정리해 남겨봅니다.";
  const keywordLead = `폐건전지 버리는법을 그때 처음 찾아봤어요.\n${particleLead}`;
  const particleIntros = scoreIntroCandidates([
    { id: "particle", hook: "폐건전지는 그냥 버려도 된다고 생각했는데, 실제로는 달랐어요.", lead: keywordLead, archetype: "구체적장면" },
    { id: "leadonly", hook: "재활용 표시를 한참 들여다보다가 결국 손을 놨어요.", lead: keywordLead, archetype: "구체적장면" },
    { id: "hookonly", hook: "저는 폐건전지를 아무 데나 버려도 되는 줄 알았어요.", lead: particleLead, archetype: "구체적장면" },
    { id: "keywordless", hook: "재활용 표시가 너무 작아서 한참 들여다봤어요.", lead: particleLead, archetype: "구체적장면" },
  ], particleContext);
  // 조사가 붙은 자연스러운 후크가 통과하고, 후크 가산점도 받는다.
  const particle = particleIntros.find((item) => item.id === "particle")!;
  assert.equal(particle.rejected, false);
  assert.ok(particle.reasons.some((reason) => reason.startsWith("hook keyword")));
  // 후크가 키워드를 안 써도 lead가 담고 있으면 통과한다. 단 후크 가산점 6점은 못 받는다.
  const leadOnly = particleIntros.find((item) => item.id === "leadonly")!;
  assert.equal(leadOnly.rejected, false);
  assert.ok(!leadOnly.reasons.some((reason) => reason.startsWith("hook keyword")));
  assert.equal(particle.score - leadOnly.score, 6);
  // 반대로 lead가 키워드를 안 써도 후크가 담고 있으면 통과한다.
  assert.equal(particleIntros.find((item) => item.id === "hookonly")!.rejected, false);
  // 도입부 어디에도 키워드가 없으면 그대로 탈락이다(규칙을 없앤 게 아니라 후크→도입부로 옮겼을 뿐).
  const keywordless = particleIntros.find((item) => item.id === "keywordless")!;
  assert.equal(keywordless.rejected, true);
  assert.ok(keywordless.rejectionReasons.some((reason) => reason.startsWith("intro must contain")));
}

function testContentStudioSelection() {
  const context = contentStudioContext();
  const candidates = parseContentStudioXml(contentStudioXml());
  const before = structuredClone(candidates);
  const first = selectContentStudio(candidates.titles, candidates.intros, context);
  const second = selectContentStudio(candidates.titles, candidates.intros, context);
  assert.deepEqual(first, second);
  assert.deepEqual(candidates, before);
  assert.ok(first);
  assert.ok(first.title.score >= 55);
  assert.ok(first.intro.score >= 55);
}

function testContentStudioBelowThresholdRescue() {
  // draft 392 실측 재현: 인트로는 통과하는데 하드탈락 아닌 제목이 전부 55점 미만이라
  // fallback 템플릿 제목(검색 노출률 17pp 낮음)으로 새던 케이스 — 최고점 LLM 후보로 구제한다.
  const repeated = "직접 확인한 며칠 기록, 루테인 후기";
  const context = contentStudioContext({
    recentSnapshots: [{ title: repeated, intro: "", titleArchetype: null, introArchetype: null }],
  });
  const titles = [
    { id: "low", text: repeated, archetype: "경험고백형" },
    { id: "claim", text: "루테인 후기, 눈 피로를 무조건 해결하는 방법", archetype: "경험고백형" },
  ];
  const intros = [{
    id: "good",
    hook: "루테인 직접 후기를 남기려고 아침 식후에 꺼냈어요.",
    lead: "처음 기준을 기록했어요.\n아침 식후에 직접 먹었습니다.\n며칠 동안 눈의 피로를 살펴봤어요.\n불편 정도와 아쉬운 점도 남겼습니다.",
    archetype: "구체적장면",
  }];
  const scoredTitles = scoreTitleCandidates(titles, context);
  const low = scoredTitles.find((item) => item.id === "low")!;
  assert.equal(low.rejected, false);
  assert.ok(low.score < 55, `low title must sit below the threshold (got ${low.score})`);
  assert.equal(scoredTitles.find((item) => item.id === "claim")!.rejected, true);
  // 엄격 선택은 실패하지만 구제 선택은 성공해야 한다.
  assert.equal(selectContentStudio(titles, intros, context), null);
  const choices = createContentStudioSelection({ titles, intros }, context, "test");
  assert.equal(choices.fallback, false);
  assert.equal(choices.fallbackReason, null);
  assert.equal(choices.belowThreshold, true);
  assert.equal(choices.selectedTitleId, "low");
  assert.equal(choices.selectedIntroId, "good");
  // 정상 통과 케이스에서는 belowThreshold가 남지 않는다.
  const normal = createContentStudioSelection(parseContentStudioXml(contentStudioXml()), contentStudioContext(), "test");
  assert.equal(normal.fallback, false);
  assert.equal(normal.belowThreshold, undefined);
}

function testContentStudioFallback() {
  const context = contentStudioContext();
  const first = buildFallbackStudioCandidates(context);
  const second = buildFallbackStudioCandidates(context);
  assert.deepEqual(first, second);
  assert.equal(first.titles.length, 8);
  assert.equal(first.intros.length, 3);
  assert.ok(first.titles.every((item) => !/\d/.test(item.text)));

  // 접미사는 주제마다 회전한다 — 동점 tie-break가 id 순이라 회전이 없으면 항상 fallback-title-1의
  // 접미사("직접 확인한 선택 기준")만 뽑혀서 실측상 2종에 쏠렸다.
  const leadTitle = (query: string) =>
    buildFallbackStudioCandidates(contentStudioContext({ primaryQuery: query })).titles[0].text;
  const rotated = new Set(
    ["루테인 후기", "폐건전지 버리는법", "응급실 가야하는 증상", "무릎 통증 원인", "전기요금 절약"].map(leadTitle)
  );
  assert.ok(rotated.size >= 3);
  // 같은 주제는 항상 같은 결과(해시 기반이라 무작위가 아니다).
  assert.equal(leadTitle("폐건전지 버리는법"), leadTitle("폐건전지 버리는법"));

  const choices = createContentStudioSelection(null, context, "fallback", "invalid XML");
  assert.equal(choices.schemaVersion, 1);
  assert.equal(choices.fallback, true);
  assert.ok(choices.titles.some((item) => item.id === choices.selectedTitleId));
  assert.ok(choices.intros.some((item) => item.id === choices.selectedIntroId));
  assert.equal(choices.selectedTitle, choices.titles.find((item) => item.id === choices.selectedTitleId)?.text);
  assert.equal(choices.selectedIntro, choices.intros.find((item) => item.id === choices.selectedIntroId)?.assembled);
  assert.equal(choices.selectedIntro.match(/안녕하세요\./g)?.length, 1);

  const oneCharacter = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: "눈",
    entity: "눈",
  }), "fallback", "candidate unavailable");
  assert.ok(oneCharacter.selectedTitle);
  assert.match(oneCharacter.selectedIntro, /눈/);
  const longQuery = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: "아침마다 눈이 침침하고 피곤할 때 확인하고 싶은 아주 긴 검색 문장",
    entity: "눈 피로",
  }), "fallback", "candidate unavailable");
  assert.ok([...longQuery.selectedTitle].length <= 38);
  const longEntity = createContentStudioSelection(null, contentStudioContext({
    primaryQuery: "초장문건강기능식품복합추출물원료정식명칭확인",
    entity: "초장문건강기능식품복합추출물원료정식명칭확인",
  }), "fallback", "candidate unavailable");
  assert.ok(longEntity.selectedTitle);
}

function testContentStudioGenericTitleRegression() {
  const context = contentStudioContext();
  const scored = scoreTitleCandidates([
    { id: "bad", text: "루테인 후기 왜 좋을까, 40대 50대가 찾는 이유", archetype: "질문해결형" },
    { id: "natural", text: "루테인을 직접 먹어본 뒤 달라진 점과 아쉬웠던 점", archetype: "경험고백형" },
  ], context);
  assert.ok(scored.find((item) => item.id === "bad")!.score < scored.find((item) => item.id === "natural")!.score);
}

function testTopicClusterKeepsCompoundWords() {
  // 2026-11-13 점검: replaceAll이 낱말 가운데 불용어까지 지워 손상된 군집명 10개 중 8개가 fallback으로 발행됐다.
  assert.equal(inferTopicCluster("집 정리 업체 비용, 맡기기 전에 확인할 것들", "집정리업체비용"), "집정리업체비용");
  assert.equal(inferTopicCluster("냉장고정리트레이 고르는 법", "냉장고정리트레이"), "냉장고정리트레이");
  assert.equal(inferTopicCluster("자기효능감 높이는 법", "자기효능감"), "자기효능감");
  assert.equal(inferTopicCluster("쌀 보관", "쌀보관용기"), "쌀보관용기");
  assert.equal(inferTopicCluster("옷장 정리", "옷장 정리법"), "옷장 정리법");
  // 낱말 전체이거나 끝에 붙은 불용어는 그대로 뗀다.
  assert.equal(inferTopicCluster("모과차", "모과차 효능"), "모과차");
  assert.equal(inferTopicCluster("옥수수", "옥수수효능"), "옥수수");
  assert.equal(inferTopicCluster("새벽", "새벽에 깨는 이유 5시"), "새벽에 깨는 5시");
  assert.equal(inferTopicCluster("고구마", "고구마 먹는 법"), "고구마");
}

function testContentStudioKeywordSatisfiesEntity() {
  // 2026-11-11 호두방정 draft 1042: 엔티티가 '집 업체비용'으로 깨져 키워드를 그대로 쓴 후보 11개가 모두 탈락했다.
  const context = contentStudioContext({ primaryQuery: "집정리업체비용", entity: "집 업체비용", intent: "general", topicTitle: "집 정리 업체 비용, 맡기기 전에 확인할 것들" });
  const [spaced, compact] = scoreTitleCandidates([
    { id: "spaced", text: "집 정리 업체 비용 비교 기준 4가지, 인원·시간·폐기물부터", archetype: "변화관찰형" },
    { id: "compact", text: "집정리업체비용 견적서에서 갈리는 항목 세 가지", archetype: "변화관찰형" },
  ], context);
  assert.ok(!spaced.rejectionReasons.includes("entity is required"));
  assert.ok(!compact.rejectionReasons.includes("entity is required"));
}

function testContentStudioCompoundEntitySplit() {
  // 2026-10-08 차곡이 실측: 키워드 '이명소리'에 후보 12개가 모두 'entity is required'로 탈락했다.
  const context = contentStudioContext({ primaryQuery: "이명소리", entity: "이명소리", intent: "cause", topicTitle: "귀에서 삐 소리 날 때, 이명 원인과 집에서 할 일" });
  const [split, together, missing] = scoreTitleCandidates([
    { id: "split", text: "귀에서 삐 소리 날 때, 이명 원인과 집에서 할 일", archetype: "경험고백형" },
    { id: "together", text: "이명소리 갑자기 커질 때, 집에서 먼저 확인할 것", archetype: "경험고백형" },
    { id: "missing", text: "귀에서 삐 하고 울릴 때, 원인과 집에서 할 일", archetype: "경험고백형" },
  ], context);
  assert.ok(!split.rejectionReasons.includes("entity is required"));
  assert.ok(!together.rejectionReasons.includes("entity is required"));
  assert.ok(missing.rejectionReasons.includes("entity is required"));

  // 2026-10-11 소담이 실측: 키워드 '곰팡이냄새제거'에 '곰팡이 냄새'를 쓴 후보 5개가 모두 탈락했다.
  const suffixed = contentStudioContext({ primaryQuery: "곰팡이냄새제거", entity: "곰팡이냄새제거", intent: "how_to", topicTitle: "옷장 곰팡이 냄새, 환절기 꺼낸 옷 손질 요령" });
  const [stem, other] = scoreTitleCandidates([
    { id: "stem", text: "환절기 옷 꺼낸 날부터 사흘, 옷장 곰팡이 냄새 빼는 손질 순서", archetype: "시간순서형" },
    { id: "other", text: "환절기 옷 꺼낸 날, 옷장 냄새 빼는 손질 순서", archetype: "시간순서형" },
  ], suffixed);
  assert.ok(!stem.rejectionReasons.includes("entity is required"));
  assert.ok(other.rejectionReasons.includes("entity is required"));
}

function testContentStudioTopicAngleTitle() {
  // 2026-10-03 실측: 주제의 '침구 세탁 온도와 주기'를 버리고 '출장 숙소' 제목이 뽑혔다.
  const context = contentStudioContext({
    primaryQuery: "집진드기",
    entity: "집진드기",
    intent: "general",
    angle: "핵심 정보와 적용 기준",
    topicTitle: "집진드기 없애는 법, 침구 세탁 온도와 주기",
  });
  assert.deepEqual(topicAngleStems("집진드기 없애는 법, 침구 세탁 온도와 주기", "집진드기"), ["없애", "침구", "세탁", "온도", "주기"]);
  assert.deepEqual(topicAngleStems("건다시마 표면 흰 가루, 곰팡이와 구별하는 법", "건다시마"), ["표면", "가루", "곰팡이", "구별"]);
  const scored = scoreTitleCandidates([
    { id: "drift", text: "집진드기, 출장 숙소에서는 이 조건부터 확인했어요", archetype: "경험고백형" },
    { id: "kept", text: "집진드기, 침구 세탁 온도부터 다시 확인했어요", archetype: "경험고백형" },
  ], context);
  const drift = scored.find((item) => item.id === "drift")!;
  const kept = scored.find((item) => item.id === "kept")!;
  assert.ok(drift.reasons.includes("topic angle missing -12"));
  assert.ok(drift.reasons.includes("scene not in topic -15"));
  assert.ok(kept.reasons.some((reason) => reason.startsWith("topic angle +")));
  assert.ok(kept.score > drift.score + 20);
  // 주제 제목이 없으면(구 호출부) 점수는 그대로다.
  const legacy = scoreTitleCandidates([{ id: "drift", text: "집진드기, 출장 숙소에서는 이 조건부터 확인했어요", archetype: "경험고백형" }], { ...context, topicTitle: undefined });
  assert.equal(legacy[0].score, drift.score + 27);
  // 주제에 장면이 있으면 감점하지 않는다.
  const trip = scoreTitleCandidates([{ id: "trip", text: "출장 숙소 집진드기, 침구부터 확인했어요", archetype: "경험고백형" }], { ...context, topicTitle: "출장 숙소 집진드기, 침구 확인하는 법" });
  assert.ok(!trip[0].reasons.includes("scene not in topic -15"));
  assert.ok(drift.offTopic);
  assert.ok(!kept.offTopic);

  // 감점만으로 끝나지 않는다: 후보가 전부 주제를 벗어나면 추천 주제 제목으로 고쳐서 고른다.
  const intro = { id: "i1", hook: "집진드기, 세탁만 하면 끝인 줄 알았어요", lead: "침구 세탁 온도부터 다시 봤습니다.\n60도 이상이 기준입니다.\n주기는 1~2주가 적당했어요.\n건조까지 확인해야 합니다.", archetype: "구체적장면" };
  const allDrifted = createContentStudioSelection({
    titles: [
      { id: "t1", text: "집진드기, 출장 숙소에서는 이 조건부터 확인했어요", archetype: "경험고백형" },
      { id: "t2", text: "집진드기, 짐 줄인 출장길에 챙긴 방법만 담았어요", archetype: "경험고백형" },
    ],
    intros: [intro],
  }, context, "test-model");
  assert.equal(allDrifted.selectedTitleId, "topic-title");
  assert.equal(allDrifted.selectedTitle, "집진드기 없애는 법, 침구 세탁 온도와 주기");
  assert.equal(allDrifted.fallback, false);
  // 긴 키워드 + 추천에서 완성된 제목: 키워드를 통째로 박은 후보보다 추천 제목을 쓴다(재채점해도 유지). 짧은 키워드는 예전 그대로 겨룬다.
  const drain = contentStudioContext({ primaryQuery: "욕실 배수구 막힘 뜨거운물 머리카락", entity: "욕실 배수구", topicTitle: "욕실 배수구가 막혔을 때 뜨거운 물 부어도 될까", topicTitleReady: true });
  const drainIntro = { id: "i1", hook: "욕실 배수구, 뜨거운 물만 부으면 되는 줄 알았어요", lead: "욕실 배수구 물이 천천히 내려갔습니다.\n머리카락이 먼저 걸려 있었어요.\n거름망부터 들어 올려 봤습니다.\n그다음에 물을 부어야 합니다.", archetype: "구체적장면" };
  const stuffed = { titles: [{ id: "t1", text: "욕실 배수구 막힘 뜨거운물 부어도 느릴 때 머리카락 빼기", archetype: drain.assignedTitleArchetype }], intros: [drainIntro] };
  const readyPick = createContentStudioSelection(stuffed, drain, "test-model");
  assert.equal(readyPick.selectedTitle, "욕실 배수구가 막혔을 때 뜨거운 물 부어도 될까");
  assert.equal(readyPick.fallback, false);
  assert.notEqual(createContentStudioSelection(stuffed, { ...drain, primaryQuery: "욕실 배수구" }, "test-model").selectedTitleId, "topic-title");
  // 길이·과장 검사에 걸린 추천 제목은 쓰지 않는다.
  assert.equal(createContentStudioSelection(stuffed, { ...drain, topicTitle: "배수구 막힘" }, "test-model").selectedTitleId, "t1");
  // 주제를 지킨 후보가 문턱 아래여도, 문턱을 넘은 이탈 후보보다 먼저 뽑힌다.
  const lowContext = { ...context, recentSnapshots: [{ title: "집진드기 침구, 그냥 빨면 되는 줄 알았어요", intro: "", titleArchetype: null, introArchetype: null }] };
  const lowTitles = [
    { id: "drift", text: "집진드기, 출장 숙소에서는 이 조건부터 확인했어요", archetype: "경험고백형" },
    { id: "low", text: "집진드기 침구, 그냥 빨면 되는 줄 알았어요", archetype: "질문해결형" },
  ];
  const lowScored = scoreTitleCandidates(lowTitles, lowContext);
  assert.ok(lowScored[1].score < 55 && lowScored[0].score > lowScored[1].score);
  assert.equal(selectContentStudio(lowTitles, [intro], lowContext)?.title.id ?? null, null);
  assert.equal(createContentStudioSelection({ titles: lowTitles, intros: [intro] }, lowContext, "test-model").selectedTitleId, "low");
  // 후보 생성 자체가 실패해도(fallback 템플릿) 주제 제목으로 고친다.
  const fallback = createContentStudioSelection(null, context, "test-model", "candidate unavailable");
  assert.ok(!fallback.titles.find((title) => title.id === fallback.selectedTitleId)?.offTopic);
  // 본문 작성 모델의 제목을 그대로 쓰는 경우도 같다.
  assert.equal(onTopicWriterTitle("집진드기, 출장 숙소에서는 이 조건부터 확인했어요", context), "집진드기 없애는 법, 침구 세탁 온도와 주기");
  assert.equal(onTopicWriterTitle("집진드기, 침구 세탁 온도부터 다시 확인했어요", context), "집진드기, 침구 세탁 온도부터 다시 확인했어요");
  assert.match(buildContentStudioCandidatePrompt(context), /topic title: 집진드기 없애는 법, 침구 세탁 온도와 주기/);
  assert.doesNotMatch(buildContentStudioCandidatePrompt({ ...context, topicTitle: undefined }), /topic title:/);
}

function testExperienceTopicContextGate() {
  // 출장·사용량 장면이 주제에 없으면 배정하지 않는다 — 요청된 유형이어도 다른 유형으로 바꾼다.
  const drifted = [
    { requestedArchetype: "출장중사용", title: "집진드기 없애는 법, 침구 세탁 온도와 주기", keyword: "집진드기", intent: "general" },
    { requestedArchetype: "출장중사용", title: "욕실 바닥 청소, 타일 줄눈 곰팡이 빨리 지우기", keyword: "욕실바닥청소", intent: "how_to" },
    { requestedArchetype: "용량조절", title: "아침마다 콧물 재채기, 환절기 비염 원인과 관리", keyword: "환절기 비염", intent: "how_to" },
  ];
  for (const item of drifted) {
    const plan = resolveExperiencePlan({ ...item, recentArchetypes: [] });
    assert.notEqual(plan.archetype, item.requestedArchetype, item.title);
  }
  for (const id of ["출장중사용", "공복식후비교", "보관실수", "용량조절"] as const) {
    assert.equal(isExperienceArchetypeTopicFit(id, { title: "집진드기 없애는 법, 침구 세탁 온도와 주기", keyword: "집진드기" }), false, id);
  }
  assert.equal(isExperienceArchetypeTopicFit("출장중사용", { title: "여행 갈 때 영양제 챙기는 법" }), true);
  assert.equal(isExperienceArchetypeTopicFit("공복식후비교", { title: "마그네슘 먹는 시간, 공복이 나을까" }), true);
  assert.equal(isExperienceArchetypeTopicFit("보관실수", { title: "건다시마 보관법, 흰 가루와 곰팡이 구별" }), true);
  assert.equal(isExperienceArchetypeTopicFit("보관실수", { title: "욕실 바닥 청소, 타일 줄눈 곰팡이 빨리 지우기", keyword: "욕실바닥청소" }), false);
  assert.equal(isExperienceArchetypeTopicFit("계절변화", { title: "아침마다 콧물 재채기, 환절기 비염 원인과 관리" }), true);
  assert.equal(isExperienceArchetypeTopicFit("첫시도", { title: "아무 주제" }), true);
  // 순환 선택에서도 빠진다.
  for (let index = 0; index < 40; index++) {
    const plan = resolveExperiencePlan({ title: `집안 청소 요령 ${index}`, keyword: "청소", recentArchetypes: [] });
    assert.ok(!["출장중사용", "공복식후비교", "보관실수", "용량조절", "시간대비교", "계절변화"].includes(plan.archetype), plan.archetype);
  }
}

function testContentStudioIntroExtraction() {
  const greeting = "안녕하세요.\n오늘도 건강한 하루를 이야기하는\n테스트블로거입니다.";
  const body = `후킹 문장\r\n\r\n${greeting.replace(/\n/g, "\r\n")}\r\n\r\n도입 문장\r\n\r\n\`\`\`md\r\n## fence 내부\r\n\`\`\`\r\n## 실제 본문\r\n내용`;
  const intro = extractBodyIntro(body);
  assert.equal(intro, `후킹 문장\n\n${greeting}\n\n도입 문장\n\n\`\`\`md\n## fence 내부\n\`\`\``);
  assert.equal(stripCanonicalGreeting(intro!), "후킹 문장\n\n도입 문장\n\n```md\n## fence 내부\n```");
  assert.equal(stripCanonicalGreeting(`${greeting}\n\n${greeting}`), greeting);
  assert.equal(extractBodyIntro("도입만 있고 H2 없음"), null);
  assert.equal(extractBodyIntro(":::quote\n## fence 내부"), null);
}

function testRecentTitleIntroSnapshots() {
  const conn = new Database(":memory:");
  try {
    conn.exec(`
      CREATE TABLE drafts (
        id INTEGER PRIMARY KEY, topic_id INTEGER NOT NULL, title TEXT, body_md TEXT,
        generated_at TEXT, updated_at TEXT
      );
      CREATE TABLE topic_blueprints (
        topic_id INTEGER PRIMARY KEY, title_archetype TEXT, intro_archetype TEXT
      );
      INSERT INTO topic_blueprints VALUES (1, '질문해결형', '독자질문');
      INSERT INTO drafts VALUES
        (1, 1, '  오래된 제목  ', '오래된 hook\n\n안녕하세요.\n오늘도 건강한 하루를 이야기하는\n테스트블로거입니다.\n\n오래된 lead\n\n## 본문', '2026-07-10', '2026-07-10'),
        (2, 2, ' 최신 제목 ', '최신 hook\n\n안녕하세요.\n오늘도 건강한 하루를 이야기하는\n테스트블로거입니다.\n\n최신 lead\n\n## 본문', '2026-07-11', '2026-07-11'),
        (3, 3, '잘못된 본문', ':::quote\n## 닫히지 않음', '2026-07-12', '2026-07-12'),
        (4, 4, 'placeholder', '도입\n\n## 본문', NULL, '2026-07-13');
    `);
    const snapshots = loadRecentDraftTitleIntroSnapshots(conn);
    assert.deepEqual(snapshots.map((snapshot) => snapshot.title), ["최신 제목", "오래된 제목"]);
    assert.equal(snapshots[0].intro, "최신 hook\n\n최신 lead");
    assert.deepEqual(
      { title: snapshots[0].titleArchetype, intro: snapshots[0].introArchetype },
      { title: null, intro: null }
    );
    assert.deepEqual(loadRecentDraftTitleIntroSnapshots(conn, 30, 2).map((snapshot) => snapshot.title), ["오래된 제목"]);
    assert.deepEqual(
      loadRecentDraftTitleIntroSnapshots(conn, 1).map((snapshot) => snapshot.title),
      ["최신 제목"],
      "malformed newest row is skipped and the next valid snapshot fills the limit"
    );
  } finally {
    conn.close();
  }
}

function testContentStudioGenerationPrompt() {
  const context = contentStudioContext({
    recentSnapshots: Array.from({ length: 13 }, (_, index) => ({
      title: `최근 제목 ${index + 1}`,
      intro: `최근 도입 ${index + 1}`,
      titleArchetype: null,
      introArchetype: null,
    })),
  });
  const prompt = buildContentStudioCandidatePrompt(context);
  assert.match(prompt, /assigned title archetype: 경험고백형/);
  assert.match(prompt, /assigned intro archetype: 구체적장면/);
  assert.match(prompt, /id: 일주일기록/);
  assert.match(prompt, /outcome: mixed/);
  assert.match(prompt, /signals: 기록, 며칠/);
  assert.match(prompt, /detailAxes: 복용 시점, 불편 정도, 아침 식후, 눈의 피로/);
  assert.match(prompt, /formula=/);
  assert.match(prompt, /introStart=최근 도입 1/);
  assert.doesNotMatch(prompt, /최근 제목 13/);
  assert.match(prompt, /8~12개/);
  assert.match(prompt, /6~8개/);
  // 키워드 규칙은 프롬프트에도 알려줘야 한다 — 채점기만 알고 있으면 모델이 맞출 수 없다.
  // 그리고 hook이 아니라 hook '또는' lead라는 점까지 말해야 후크를 키워드 창고로 쓰지 않는다.
  assert.match(prompt, /절반 이상이 hook 또는 lead 어딘가에/);
  assert.match(prompt, /홈피드 미리보기/);
  assert.match(prompt, /<candidates version="1">/);
  assert.match(prompt, /<hook>한 줄 hook<\/hook><lead>첫 문장\./);
  assert.match(prompt, /lead는 정확히 4~6개의 문장을 각각 별도의 줄로 씁니다/);
  // 2026-11-04 경험 허용: 비정보성 lead는 1인칭 경험을 요구하고, 글 소개 문장은 금지한다.
  assert.match(prompt, /lead에는 화자의 1인칭 직접 경험/);
  assert.match(prompt, /글을 소개·예고하는 문장은 쓰지 마세요/);
  assert.doesNotMatch(prompt, /정보성 검색 질문에 답하는 글/);

  // 정보성 의도는 정답 선행 계약으로 갈아탄다 — 지어낸 체험 일기("월요일부터 시작했어요")가
  // 검색 의도와 어긋나 노출·클릭을 죽이던 것이 2026-08 진단의 핵심.
  const informationalPrompt = buildContentStudioCandidatePrompt(contentStudioContext({ intent: "how_to" }));
  assert.match(informationalPrompt, /정보성 검색 질문에 답하는 글입니다\(intent: how_to\)/);
  assert.match(informationalPrompt, /첫 1~2줄에서 검색 질문에 대한 답의 핵심/);
  assert.match(informationalPrompt, /체험 서사로 답을 미루지 마세요/);
  assert.doesNotMatch(informationalPrompt, /lead에는 화자의 1인칭 직접 경험/);
}

async function testContentStudioGenerationAdapter() {
  const context = contentStudioContext();
  let requests = 0;
  const normal = await generateContentStudioSelection({
    context,
    generate: async (request) => {
      requests++;
      assert.equal(request.model, CONTENT_STUDIO_MODEL_ID);
      assert.ok(request.maxTokens <= 12000);
      return contentStudioXml();
    },
  });
  assert.equal(normal.fallback, false);
  assert.equal(normal.model, CONTENT_STUDIO_MODEL_ID);
  assert.equal(requests, 1);

  const thrown = await generateContentStudioSelection({
    context,
    generate: async () => { throw new Error("injected failure"); },
  });
  assert.equal(thrown.fallback, true);
  assert.equal(thrown.fallbackReason, "injected failure");

  const invalid = await generateContentStudioSelection({
    context,
    generate: async () => "not XML",
  });
  assert.equal(invalid.fallback, true);
  assert.match(invalid.fallbackReason ?? "", /root/);
}

async function testContentStudioGenerationAbort() {
  const aborted = new Error("stop");
  aborted.name = "AbortError";
  await assert.rejects(
    generateContentStudioSelection({ context: contentStudioContext(), generate: async () => { throw aborted; } }),
    (error) => error === aborted
  );

  const controller = new AbortController();
  controller.abort();
  let called = false;
  await assert.rejects(
    generateContentStudioSelection({
      context: contentStudioContext(),
      signal: controller.signal,
      generate: async () => { called = true; return contentStudioXml(); },
    }),
    (error: unknown) => error instanceof Error && error.name === "AbortError"
  );
  assert.equal(called, false);
}

function testKeywordFilters() {
  // 11-18 검색 댓글 키워드 '가정용 전동침대' → 결과가 판매 글이라 148건 건너뜀. 장비 구매 검색어는 거른다.
  for (const product of ["가정용 전동침대", "가정용전동침대", "업소용 냉장고", "모션침대", "리클라이너"]) {
    assert.ok(looksLikeProduct(product), `${product}는 상품으로 걸러야 함`);
  }
  for (const informational of ["침대 진드기 없애는 법", "전동침대 대여", "소파 냄새 제거"]) {
    assert.ok(!looksLikeProduct(informational), `${informational}는 정보성 질의로 살려야 함`);
  }
  // 정보성 질의는 통과해야 한다.
  for (const good of ["갱년기 불면증", "장기요양등급 신청", "이빨 빠지는 꿈", "치매 초기증상"]) {
    assert.ok(isUsableKeyword(good), `${good}는 사용 가능해야 함`);
    assert.ok(!looksLikeProduct(good), `${good}는 상품이 아님`);
    assert.ok(!isOffTopicKeyword(good), `${good}는 주제 이탈이 아님`);
  }

  // 상품 검색어 — 검색광고 연관키워드에서 대거 유입되던 실측 사례.
  for (const product of ["수면안대", "무드등", "슬리핑보틀", "마그네슘", "쌀20kg"]) {
    assert.ok(looksLikeProduct(product), `${product}는 상품으로 걸러야 함`);
  }

  // 수량·규격 표기 — 경계를 `\b`로 두면 한글 뒤에서 경계가 안 생겨 전부 통과한다.
  for (const product of ["계란 30개", "3개입", "빨래바구니 3단", "물티슈 10팩", "마스크 50매", "비타민 60정"]) {
    assert.ok(looksLikeProduct(product), `${product}는 수량 단위로 걸러야 함`);
  }
  // 숫자 뒤에 한글이 이어지면 단위가 아니라 다른 단어다 — 이걸 오탐하면 정보성 질의가 죽는다.
  for (const core of ["욕창 2단계", "치매 3개월", "빈혈 수치 5 증상", "당뇨 1형 차이", "30대 건강검진"]) {
    assert.ok(!looksLikeProduct(core), `${core}는 정보성 질의로 살려야 함`);
  }
  // 단, 원물·성분은 단일 토큰일 때만 상품이다. 정보성 조합은 살려야 한다 —
  // 필터에서 죽이면 발굴이 가져온 수요 신호까지 사라지고, 상품 프레임을 정보성 주제로
  // 바꿔 쓰는 건 suggest 프롬프트가 지시한다.
  for (const informational of ["사과 효능", "마그네슘 영양제", "마그네슘 부족 증상", "갱년기 영양제", "단백질 섭취"]) {
    assert.ok(!looksLikeProduct(informational), `${informational}는 정보성 질의로 살려야 함`);
  }
  // 수식어가 붙어도 상품인 것들(생활·잡화)은 여전히 걸러진다.
  for (const product of ["스타벅스 텀블러", "지압 슬리퍼", "실내 빨래건조대"]) {
    assert.ok(looksLikeProduct(product), `${product}는 상품으로 걸러야 함`);
  }

  // 상품 형태 접미사 — 검색광고가 공백 없이 붙여 주므로 blocklist 정확 일치로는 못 잡는다.
  // (2026-08-08 실측: 이것들이 6개 카테고리 중 3개의 상위 10개를 차지했다.)
  for (const product of [
    "무가당두유", "베지밀검은콩두유", "맥심아이스커피믹스", "도라지배즙",
    "아기물티슈", "대용량물티슈", "화장실청소세제", "진드기퇴치제", "소독티슈",
    "코골이양압기", "당뇨측정기", "과민성대장증후군유산균",
    "다이소냉장고정리함", "계란보관함", "코골이방지밴드", "치매예방퍼즐",
  ]) {
    assert.ok(looksLikeProduct(product), `${product}는 상품 접미사로 걸러야 함`);
  }
  // 감성 소재의 이미지·음악 질의 — 검색량은 있지만 심리 글감이 아니다.
  for (const nonTopic of ["새벽 감성 글귀", "새벽 감성 배경화면", "새벽 감성 팝송", "새벽 감성 노래"]) {
    assert.ok(looksLikeProduct(nonTopic), `${nonTopic}는 비정보성 질의로 걸러야 함`);
  }
  // 상품 명사가 붙어 쓰인 복합어 — 정확 일치로는 못 잡아 상위 10개를 채우고 있었다.
  for (const product of [
    "허리보호대", "러닝무릎보호대", "화장실제습기", "인버터제습기", "제습기공기청정기",
    "버넬섬유유연제", "아기섬유유연제", "욕창방지쿠션", "욕창연고", "물걸레청소포", "행주",
    "홍감자", "돼지감자", "깐마늘", "다진마늘",
  ]) {
    assert.ok(looksLikeProduct(product), `${product}는 상품 복합어로 걸러야 함`);
  }
  // 접미사 규칙이 핵심 주제어를 오탐하지 않아야 한다 — 이게 깨지면 카테고리가 통째로 빈다.
  for (const core of [
    "장기요양 신청", "혈액순환", "도라지청 효능", "치매 예방 게임", "갱년기 영양제",
    "코골이 원인", "당뇨 초기증상", "냉장고 정리 방법", "진드기 없애는 법", "가족 돌봄 지원 정책",
    "감자 효능", "마늘 효능", "제습기 없이 습도 낮추기", "무릎 통증 원인", "욕창 단계",
    "중성지방 낮추는 법", "위염 증상", "허리 통증 스트레칭",
  ]) {
    assert.ok(!looksLikeProduct(core), `${core}는 정보성 질의로 살려야 함`);
  }
  // 상호명·진료과·기관명 — 검색하면 기관 홈페이지가 걸린다(2026-08-08 실측: 건강관리협회).
  for (const shop of [
    "이천정형외과", "소화기내과", "심장내과전문의",
    "건강관리협회", "대구건강관리협회", "국민건강보험공단",
  ]) {
    assert.ok(looksLikeProduct(shop), `${shop}는 상호·기관명으로 걸러야 함`);
  }
  // 지역 지점 위치 질의 — 그 지역 주민만 찾는다. 시설 자체는 글감이지만 지점은 아니다.
  // (2026-08-08 실측: 부모님 건강 상위 10개 중 3개가 지역 치매안심센터였다.)
  for (const locator of [
    "부산 치매안심센터", "강남구 치매안심센터", "원주 치매안심센터",
    "부산치매안심센터", "경기 노인복지센터", "송파구 보건소",
  ]) {
    assert.ok(looksLikeProduct(locator), `${locator}는 지역 위치 질의로 걸러야 함`);
  }
  // 지역명이 없으면 제도·시설 이용법 질의다 — 이게 죽으면 돌봄 제도 글감이 사라진다.
  // (시설명 단독 '치매안심센터'는 기존 상호명 규칙대로 걸러진다 — 단독 명사로 검색하면
  //  블로그가 아니라 기관 페이지가 걸리고, 발굴 점수도 단독 명사에 감점을 준다.)
  for (const core of [
    "치매안심센터 이용 방법", "장기요양 등급판정", "노인복지관 프로그램",
    "보건소 무료 검진", "요양원 비용",
  ]) {
    assert.ok(!looksLikeProduct(core), `${core}는 제도 질의로 살려야 함`);
  }
  // 콘텐츠·인쇄물 꼬리 — 검색자가 원하는 건 우리 글이 아니라 볼 작품·받을 자료다.
  // 시공·견적·업체는 우리가 답할 수 있는 질의가 아니다(2026-08-08 실측: 화장실 청소 업체).
  for (const content of [
    "빈둥지증후군 영화", "인정욕구 책", "낙상 예방 포스터", "치매 드라마",
    "낙상 예방 교육 자료", "화장실 청소 업체", "욕실 리모델링 견적",
  ]) {
    assert.ok(looksLikeProduct(content), `${content}는 콘텐츠·업체 질의로 걸러야 함`);
  }
  // 약품·화학용품·잡화 접미사(2026-08-08 실측: 화장실탈취제·석회제거제·근육이완제·위생장갑).
  for (const product of [
    "화장실탈취제", "석회제거제", "근육이완제", "위생장갑", "실리콘장갑",
    "화장실 청소 스프레이", "차량용방향제",
  ]) {
    assert.ok(looksLikeProduct(product), `${product}는 상품 접미사로 걸러야 함`);
  }
  // '제'로 끝나는 정보성 주제어는 살려야 한다 — 접미사를 한 글자로 잡으면 여기가 무너진다.
  for (const core of ["소염제 부작용", "당뇨 식이 절제", "치매 예방", "카페인 절제 방법"]) {
    assert.ok(!looksLikeProduct(core), `${core}는 정보성 질의로 살려야 함`);
  }
  // '책'은 한글이 앞에 붙으면 꼬리가 아니다 — "노인 정책"을 상품으로 오인하면 안 된다.
  for (const core of ["노인 돌봄 정책", "가족 돌봄 대책"]) {
    assert.ok(!looksLikeProduct(core), `${core}는 정보성 질의로 살려야 함`);
  }
  // 약국·생활용품 시드의 제품명 변종 — 시드가 상품일 때 상단을 채운다.
  for (const product of ["일본파스", "로키소닌파스", "천연수세미", "수세미거치대", "실리콘고무장갑"]) {
    assert.ok(looksLikeProduct(product), `${product}는 제품명 변종으로 걸러야 함`);
  }
  // 같은 소재의 사용법 질의는 살려야 한다 — 접미사가 끝에 오지 않는다.
  for (const core of ["파스 붙이는 법", "파스 부작용", "수세미 세균", "고무장갑 냄새 제거"]) {
    assert.ok(!looksLikeProduct(core), `${core}는 정보성 질의로 살려야 함`);
  }

  // 주제 이탈 — hint '본인부담금'이 대출·보험을, '직장 상사'가 경조사비를,
  // '홍수 꿈'이 로또·해몽을 끌어온 실측 사례들.
  for (const off of [
    "삼성화재주택담보대출", "한화간병인보험", "부의금 액수", "조의금 봉투",
    "홍수 꿈 로또", "태몽 해몽", "치매 자격증", "요양원 최저가",
  ]) {
    assert.ok(isOffTopicKeyword(off), `${off}는 주제 이탈로 걸러야 함`);
  }
  // 회사·학교·기관 이름 — 구글 연관 급상승어는 음절 단위로 띄어 와서 주제 낱말('제철'·'수면')이 어절로 보인다(2026-11-07).
  for (const org of ["현대 제철 방문 신청", "현대 제철 당진 공장", "포항 제철 공업 고등학교", "대한 수면 학회", "서서울 생활 과학고", "동서 식품 인재상", "다이 소 수면 양말"]) {
    assert.ok(isOffTopicKeyword(org), `${org}는 기관·회사 이름이라 걸러야 함`);
  }
  for (const good of ["과메기 제철", "11 월 제철 과일", "수면 양말", "건강검진 공가 서류"]) {
    assert.ok(!isOffTopicKeyword(good), `${good}는 주제 이탈이 아님`);
  }

  // 공백 제거 비교형 — 검색광고가 "갱년기영양제"처럼 붙여 주므로 어절 비교로는 매칭이 안 된다.
  assert.equal(compactKeyword("갱년기 영양제"), "갱년기영양제");
  assert.equal(compactKeyword("수면·위생"), "수면위생");
  assert.equal(normalizeKeyword("  치매   초기증상 "), "치매 초기증상");
}

function volumeRow(keyword: string, monthlyTotal: number, compIdx: KeywordVolume["compIdx"]): KeywordVolume {
  return {
    keyword,
    monthlyPcQcCnt: Math.round(monthlyTotal / 3),
    monthlyMobileQcCnt: monthlyTotal - Math.round(monthlyTotal / 3),
    monthlyTotal,
    compIdx,
  };
}

function testKeywordDiscoveryRanking() {
  const category = "생활건강::부모님 건강";
  const hints = ["치매 초기증상", "장기요양등급"];
  const searchAdRows: KeywordVolume[] = [
    volumeRow("치매초기증상", 9_000, "낮음"), // 스윗스팟 + 경쟁 낮음 → 최상위
    volumeRow("치매검사비용", 4_000, "중간"),
    volumeRow("장기요양등급신청", 3_000, "낮음"),
    volumeRow("치매영양제", 12_000, "높음"), // 상품 → 제외
    volumeRow("삼성화재간병보험", 30_000, "낮음"), // 주제 이탈 → 제외
    volumeRow("치매초기증상테스트", 120, "낮음"), // MIN_VOLUME 미만 → 제외
    volumeRow("치매", 200_000, "높음"), // MAX_VOLUME 초과 → 제외
  ];
  // 한 시드가 결과를 독점하지 못하게 하는 상한(MAX_PER_HINT=6) 검증용으로 8개를 넣는다.
  const autocomplete = new Map<string, string[]>([
    ["치매 초기증상", [
      "치매 초기증상 20대", "치매 초기증상 자가진단", "치매 초기증상 기억력",
      "치매 초기증상 대화", "치매 초기증상 성격변화", "치매 초기증상 후각",
      "치매 초기증상 운전", "치매 초기증상 시간감각",
    ]],
    // 자동완성 접두사 드리프트 — 시드를 온전히 포함하지 않으면 버려야 한다.
    ["장기요양등급", ["장기요양등급 판정기준", "장기요양보호사 급여"]],
  ]);

  const ranked = rankDiscoveredKeywords(category, hints, searchAdRows, autocomplete);
  const keywords = ranked.map((item) => item.keyword);

  assert.ok(keywords.includes("치매초기증상"), "스윗스팟·저경쟁 키워드는 남아야 함");
  assert.equal(ranked[0].keyword, "치매초기증상", "검색량·경쟁도 최적 후보가 1위여야 함");
  for (const dropped of ["삼성화재간병보험", "치매초기증상테스트", "치매"]) {
    assert.ok(!keywords.includes(dropped), `${dropped}는 걸러져야 함`);
  }
  // "○○영양제"는 남기되 경쟁 '높음' 감점으로 뒤에 온다 — 상품 프레임을 정보성 주제로
  // 재구성하는 건 프롬프트의 몫이고, 여기서 죽이면 수요 신호까지 사라진다.
  const supplement = ranked.find((item) => item.keyword === "치매영양제");
  assert.ok(supplement, "성분·건기식 수요 신호는 유지해야 함");
  assert.ok(
    supplement!.score < ranked.find((item) => item.keyword === "치매초기증상")!.score,
    "경쟁 높음 상품 질의가 저경쟁 정보성 질의보다 앞서면 안 된다"
  );
  assert.ok(
    !keywords.includes("장기요양보호사 급여"),
    "시드를 온전히 포함하지 않는 자동완성 결과는 접두사 드리프트로 버려야 함"
  );
  assert.ok(keywords.includes("장기요양등급 판정기준"), "시드를 포함한 롱테일은 남아야 함");

  // 소재 상한(MAX_PER_HINT=4): 한 소재가 다른 소재를 밀어내지 못한다.
  // 시드 '치매 초기증상'은 후보 9개(연관 1 + 자동완성 8)를 냈지만 다른 소재가 다 나오기
  // 전까지는 4개만 자리를 차지한다 — 이 상한이 없으면 다양성 레이어가 정반대로 동작한다.
  const monopoly = "치매 초기증상";
  const lastOtherHint = ranked.findLastIndex((item) => item.hint !== monopoly);
  const monopolyAhead = ranked.slice(0, lastOtherHint).filter((item) => item.hint === monopoly).length;
  assert.ok(monopolyAhead <= 4, `한 소재가 상위 ${monopolyAhead}개를 독점했다`);
  // 상한 초과분은 버리지 않고 뒤로 밀린다(다른 소재가 부족할 때 채움용).
  assert.equal(ranked.filter((item) => item.hint === monopoly).length, 9);
  assert.ok(new Set(ranked.slice(0, 8).map((item) => item.hint)).size >= 3, "상위 구간에 여러 소재가 섞여야 함");

  // 카테고리 어휘와 연결되는지 표기 — 부모님 건강 어휘(치매·장기요양)에 닿는다.
  assert.ok(ranked.filter((item) => item.relevant).length >= 4);

  // 경쟁 '높음' 감점이 정보 의도 가점보다 커야 한다 — 아니면 두 신호가 상쇄돼 목록이
  // 전부 헤드 키워드로 채워지고, 상위 노출을 못 할 주제를 최우선으로 추천하게 된다.
  const competitive = rankDiscoveredKeywords(
    category,
    ["치매"],
    [volumeRow("치매초기증상", 9_000, "높음"), volumeRow("치매검사비용", 3_000, "낮음")],
    new Map()
  );
  assert.equal(
    competitive[0].keyword,
    "치매검사비용",
    "저경쟁 스윗스팟이 고경쟁 헤드보다 앞서야 함"
  );

  // 카테고리 이름이 한 글자여도 어휘 사전에 들어가야 한다.
  // (2026-08-08 회귀: length>=2 필터가 "꿈"을 떨어뜨려 '뱀 꿈'·'계단 꿈'이 꿈 심리
  //  카테고리에서 전부 비관련 판정을 받았다 — 비관련은 -18점이라 발굴 결과가 뒤로 밀린다.)
  const dreams = rankDiscoveredKeywords(
    "생활건강::꿈 심리",
    ["뱀 꿈"],
    [],
    new Map([["뱀 꿈", ["뱀 꿈 의미", "초록색 뱀 꿈"]]])
  );
  assert.ok(dreams.length >= 2, "꿈 자동완성 결과가 남아야 함");
  assert.ok(
    dreams.every((item) => item.relevant),
    "꿈 키워드는 꿈 심리 카테고리에서 관련으로 판정돼야 함"
  );

  // 정보 탐색 의도가 드러난 질의가 명사 단독보다 앞선다.
  // 검색광고는 명사 단독 검색어(버섯·수세미)를 상위에 몰아주는데 그건 구매·탐색 질의라
  // 정보성 글로는 이길 수 없다(2026-08-08 실측).
  const informational = rankDiscoveredKeywords(
    category,
    ["치매"],
    [volumeRow("치매초기증상", 5_000, "중간"), volumeRow("치매", 5_000, "중간")],
    new Map()
  );
  assert.equal(informational[0].keyword, "치매초기증상", "질문 형태 질의가 명사 단독보다 앞서야 함");
  assert.ok(
    informational[0].score - informational[1].score >= 20,
    "같은 검색량·경쟁도면 정보 의도 차이가 확실히 벌어져야 함"
  );

  // 프롬프트 표기: 검색량이 있으면 노출, 없으면 자동완성으로 표기.
  assert.match(formatDiscoveredKeyword(ranked[0]), /월 9,000.*경쟁 낮음/);
  assert.equal(
    formatDiscoveredKeyword({ ...ranked[0], monthlyTotal: null, compIdx: null }),
    "치매초기증상 (자동완성)"
  );
}

function testKeywordDiscoveryHints() {
  // 시드는 CATEGORY_THEMES exemplars에서만 나온다 — 내 블로그 글이 아니라 카테고리 정의가 출처다.
  // (테스트 DB는 topics가 비어 있어 커버리지가 전부 0이므로 fallback 경로까지 함께 검증된다.)
  for (const category of ["생활건강::꿈 심리", "생활건강::부모님 건강"]) {
    const theme = categoryTheme(category);
    assert.ok(theme, `${category} 테마 정의가 있어야 함`);
    const exemplars = new Set(theme!.themes.flatMap((group) => group.exemplars));
    const hints = discoveryHints(category, 5);
    assert.ok(hints.length > 0, `${category} 시드가 비면 발굴이 아무것도 못 한다`);
    assert.ok(hints.length <= 5);
    assert.equal(new Set(hints).size, hints.length, "시드는 중복되지 않아야 함");
    for (const hint of hints) {
      assert.ok(exemplars.has(hint), `${hint}는 카테고리 exemplar에서 와야 함(내 글이 아니라)`);
    }
  }
  assert.deepEqual(discoveryHints("없는::카테고리"), []);
}

function testTopicIntentBalance() {
  // 목표 분포는 합이 1이어야 한다 — 비율 계산의 기준.
  const sum = Object.values(INTENT_TARGET_MIX).reduce((acc, value) => acc + value, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `목표 분포 합이 1이 아님: ${sum}`);

  // 실측 편중 재현: 100개 중 how_to 51 + cause 24.
  const intents = [
    ...Array(51).fill("how_to"),
    ...Array(24).fill("cause"),
    ...Array(15).fill("benefit"),
    ...Array(10).fill("side_effect"),
  ] as string[];
  const balance = calculateIntentBalance(intents);

  const howTo = balance.find((item) => item.intent === "how_to")!;
  assert.equal(howTo.recentCount, 51);
  assert.ok(Math.abs(howTo.recentRatio - 0.51) < 1e-9);
  assert.ok(howTo.gap < 0, "과잉 의도는 gap이 음수");
  // 한 번도 안 쓴 의도는 부족분이 목표치 그대로.
  const comparison = balance.find((item) => item.intent === "comparison")!;
  assert.equal(comparison.recentCount, 0);
  assert.ok(comparison.gap > 0);
  // 정렬은 부족한 순.
  assert.ok(balance[0].gap >= balance[balance.length - 1].gap);

  const under = underusedIntents(balance, 4);
  assert.equal(under.length, 4);
  assert.ok(under.every((item) => item.gap > 0.01));
  assert.ok(under.some((item) => item.intent === "comparison"));
  assert.ok(!under.some((item) => item.intent === "how_to"), "과잉 의도가 '늘릴 의도'에 들면 안 됨");

  const over = overusedIntents(balance, 2);
  assert.ok(over.some((item) => item.intent === "how_to"));
  assert.ok(over[0].gap <= (over[1]?.gap ?? 0), "가장 과잉인 것이 앞에");

  // 점수 보정은 ±10으로 묶인다 — 검색량·경쟁도 신호를 뒤집으면 안 된다.
  const howToAdjustment = intentScoreAdjustment("how_to", balance);
  const comparisonAdjustment = intentScoreAdjustment("comparison", balance);
  assert.ok(howToAdjustment < 0 && howToAdjustment >= -10, `과잉 의도 감점 범위: ${howToAdjustment}`);
  assert.ok(comparisonAdjustment > 0 && comparisonAdjustment <= 10, `부족 의도 가점 범위: ${comparisonAdjustment}`);

  // 이력이 없으면 전부 목표치만큼 부족 — 어느 의도도 감점받지 않는다.
  const empty = calculateIntentBalance([]);
  assert.ok(empty.every((item) => item.recentRatio === 0 && item.gap > 0));
  assert.ok(intentScoreAdjustment("how_to", empty) > 0);
  // 알 수 없는 의도 문자열은 분모에만 반영되고 개별 항목으로는 세지 않는다.
  const unknown = calculateIntentBalance(["how_to", "legacy_value"]);
  assert.equal(unknown.find((item) => item.intent === "how_to")!.recentRatio, 0.5);
}

async function testTopicSuggestionDiscoveryContract() {
  const source = await fs.readFile(path.join(process.cwd(), "src/app/api/topics/suggest/route.ts"), "utf8");
  // 외부 검색 수요(발굴)가 프롬프트와 선별 점수 양쪽에 들어가야 한다.
  // 프롬프트 지시만으로는 LLM이 익숙한 how_to·기존 소재로 되돌아간다.
  assert.match(source, /discoverKeywordsByCategory\(targetCategories\)/);
  assert.match(source, /formatDiscoveredKeyword\(item\)/);
  assert.match(source, /getIntentBalance\(\)/);
  assert.match(source, /intentScoreAdjustment\(strategyResult\.intent, intentBalance\)/);

  // 발굴 결과가 롱테일 풀에 합쳐져 전략 채점에도 반영된다.
  assert.match(source, /longtailByCategory\[cat\] = \[\.\.\.new Set\(\[\.\.\.discovered/);

  // 모든 enrichSuggestion 호출이 intentBalance를 받는지 — 하나라도 빠지면
  // 후보 채점과 최종 저장 점수가 갈린다.
  const prompt = source.indexOf("## 검색 의도 균형");
  const preliminary = source.indexOf("const enrich = (s: Suggestion) => enrichSuggestion(");
  const enriched = source.indexOf("const enriched = picked.map(");
  assert.ok(prompt > 0 && preliminary > 0 && enriched > preliminary);
  for (const [label, start] of [["preliminary", preliminary], ["enriched", enriched]] as const) {
    const call = source.slice(start, start + 400);
    assert.match(call, /intentBalance/, `${label} 채점에 intentBalance가 빠졌다`);
    // 검색량이 선별 점수에 빠지면 게이트(하한 500)만 남아 500~2,000 저수요 키워드가
    // 스윗스팟과 같은 취급을 받는다 — 두 채점 모두 volume을 넘겨야 한다.
    assert.match(call, /volumes\.get\(normalizeAdKeyword\(s\.keyword \|\| s\.title\)\)/, `${label} 채점에 volume이 빠졌다`);
  }

  // 검색량 게이트 — 종전 하한 10은 무의미했다(8월 발행의 41%가 월 500 미만, 2026-08-31 실측).
  assert.match(source, /topicDemandTier\(/);
  assert.match(source, /supplementTopicPool\(preferred, reserve\.map\(enrich\), allocation\)/);

  // 관측성: 발굴이 실패하면 "0건"으로만 드러나므로 응답에 소스별 집계를 남긴다.
  assert.match(source, /discovery: summarizeDiscovery\(discoveredByCategory\)/);
  assert.match(source, /searchad: items\.filter/);
  assert.match(source, /intentBalance: intentBalance/);
}

async function testSearchFeederFallbackKeywords() {
  // 2026-10-06: '독감철 오기 전 가습기 세척'은 결과가 2건뿐이라 목표 47개 중 댓글 1개로 끝났다.
  assert.deepEqual(shortenSearchKeyword("독감철 오기 전 가습기 세척"), ["독감철 가습기 세척", "가습기 세척", "독감철 가습기"]);
  assert.deepEqual(shortenSearchKeyword("가습기 세척"), [], "2어절은 더 줄이지 않는다(1어절은 소재가 너무 넓다)");
  assert.deepEqual(buildFallbackKeywords("겨울 아이 감기 예방 습관"), ["감기 예방 습관", "아이 감기 예방", "겨울 아이 감기"], "줄인 검색어는 3개까지");
  assert.deepEqual(
    buildFallbackKeywords("독감철 오기 전 가습기 세척", ["가습기세척", "환절기 면역", "", "환절기 면역", "a", "b", "c", "d"]),
    ["독감철 가습기 세척", "가습기 세척", "독감철 가습기", "환절기 면역", "a", "b", "c"],
    "줄인 검색어 먼저, 띄어쓰기만 다른 중복은 빼고, 다른 후보는 4개까지"
  );

  // 결과가 바닥나면 다음 검색어로 다시 검색하고, 같은 블로거는 검색어가 바뀌어도 한 번만 나온다.
  const results: Record<string, { blogId: string; logNo: string }[]> = {
    A: [{ blogId: "alice", logNo: "1000001" }, { blogId: "bob", logNo: "1000002" }],
    B: [{ blogId: "bob", logNo: "1000003" }, { blogId: "carol", logNo: "1000004" }],
    C: [{ blogId: "dave", logNo: "1000005" }],
  };
  let current = "A";
  const visited: string[] = [];
  const page = {
    async goto(url: string) {
      current = decodeURIComponent(new URL(url).searchParams.get("searchValue") ?? "");
      visited.push(current);
    },
    async waitForLoadState() {},
    async waitForTimeout() {},
    async evaluate(fn: () => unknown) {
      if (!String(fn).includes("querySelectorAll")) return undefined;
      return results[current] ?? [];
    },
  };
  const steps: string[] = [];
  const feeder = createSearchFeeder(page as unknown as Parameters<typeof createSearchFeeder>[0], {
    dedupe: "blog",
    keyword: "A",
    fallbackKeywords: ["B", "C"],
    onStep: (message) => steps.push(message),
  });
  await feeder.prefetch(2);
  assert.equal(feeder.size(), 2, "첫 검색어로 목표가 차면 대체 검색어로 넘어가지 않는다");
  assert.deepEqual(visited, []);
  const posts = [];
  for (let post = await feeder.next(); post; post = await feeder.next()) posts.push(post);
  assert.deepEqual(
    posts.map((post) => `${post.keyword}:${post.blogId}`),
    ["A:alice", "A:bob", "B:carol", "C:dave"]
  );
  assert.deepEqual(visited, ["B", "C"]);
  assert.ok(steps.some((step) => step.includes("대체 검색어 'B'")));
}

async function testCleanedBlogIdsAcrossAccounts() {
  // 2026-11-13 사용자 결정: 한 계정에서 정리한 사람(오래 수락 안 함·활동 없음)은 다른 계정도 신청하지 않는다(양방향).
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cleaned-across-"));
  try {
    await withEnv({
      NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
      NAVER_SESSION_DIR: path.join(dir, "session"),
      NAVER_BACKUP_DIR: path.join(dir, "backups"),
      NAVER_BLOG_ID: "main_blog",
      NAVER_ACCOUNT_KEY: undefined,
    }, () => {
      addAccount({ blogId: "second_blog" });
      const insert = (id: string, status: string) =>
        db().prepare("INSERT INTO neighbor_request_history (blog_id, status) VALUES (?, ?)").run(id, status);
      runWithAccount("main_blog", () => {
        insert("Pruned_On_Main", "pruned");
        insert("cancelled_on_main", "cancelled");
        insert("accepted_on_main", "accepted");
        insert("pending_on_main", "requested");
      });
      runWithAccount("second_blog", () => {
        insert("pruned_on_second", "pruned");
        insert("own_accepted", "accepted");
      });

      const secondSkips = runWithAccount("second_blog", () => requestedBlogIds());
      assert.ok(secondSkips.has("pruned_on_main"), "다른 계정에서 활동 없음으로 지운 사람은 건너뛴다(소문자 비교)");
      assert.ok(secondSkips.has("cancelled_on_main"), "다른 계정에서 오래 수락 안 해 취소한 사람도 건너뛴다");
      assert.ok(!secondSkips.has("accepted_on_main"), "다른 계정의 수락 이웃은 공유하지 않는다 — 계정마다 이웃이 될 수 있다");
      assert.ok(!secondSkips.has("pending_on_main"), "다른 계정의 대기 중 신청도 공유하지 않는다");
      assert.ok(secondSkips.has("own_accepted"), "자기 계정 이력은 상태와 관계없이 전부 건너뛴다");

      const mainSkips = runWithAccount("main_blog", () => requestedBlogIds());
      assert.ok(mainSkips.has("pruned_on_second"), "반대 방향도 막는다");
      assert.deepEqual([...runWithAccount("main_blog", () => peerCleanedBlogIds())], ["pruned_on_second"], "자기 계정 것은 '다른 계정 정리'로 세지 않는다");
      for (const key of ["main_blog", "second_blog"]) runWithAccount(key, () => closeDb());
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testSearchKeywordUsageAcrossAccounts() {
  // 10-04 호두방정·10-05 소담이가 둘 다 '생강 효능'으로 서로이웃 신청을 돌았다.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "search-keyword-usage-"));
  try {
    await withEnv({
      NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
      NAVER_SESSION_DIR: path.join(dir, "session"),
      NAVER_BACKUP_DIR: path.join(dir, "backups"),
      NAVER_BLOG_ID: "main_blog",
      NAVER_ACCOUNT_KEY: undefined,
    }, () => {
      addAccount({ blogId: "second_blog" });
      const now = "datetime('now', 'localtime')";
      const old = "datetime('now', 'localtime', '-30 days')";
      runWithAccount("main_blog", () => {
        db().prepare(`INSERT INTO neighbor_request_history (blog_id, keyword, requested_at) VALUES ('a', '생강 효능', ${now})`).run();
        db().prepare(`INSERT INTO neighbor_request_history (blog_id, keyword, requested_at) VALUES ('b', '오래된 검색어', ${old})`).run();
        db().prepare(`INSERT INTO neighbor_like_history (source, blog_id, log_no, post_url, keyword, status, liked_at) VALUES ('search', 'c', '1', 'u', '가습기 세척', 'liked', ${now})`).run();
        db().prepare(`INSERT INTO neighbor_like_history (source, blog_id, log_no, post_url, keyword, status, liked_at) VALUES ('neighbor', 'd', '2', 'u', '이웃 하트', 'liked', ${now})`).run();
      });
      runWithAccount("second_blog", () => {
        db().prepare(`INSERT INTO neighbor_comment_attempt_history (source, blog_id, keyword, status, attempted_at) VALUES ('search', 'e', '구기자 효능', 'commented', ${now})`).run();
        // 결과가 없어 기록이 안 남은 자동실행 선정분도 뺀다.
        setSetting("automation_schedule_neighbor-search-like", JSON.stringify({ lastKeyword: "결과 없던 검색어", lastKeywordAt: new Date().toISOString() }));
        setSetting("automation_schedule_neighbor-request", JSON.stringify({ lastKeyword: "한 달 전 선정", lastKeywordAt: new Date(Date.now() - 30 * 86_400_000).toISOString() }));
      });
      const used = runWithAccount("second_blog", () => recentlyUsedSearchKeywords());
      assert.deepEqual([...used].sort(), ["가습기세척", "결과없던검색어", "구기자효능", "생강효능"]);

      // 키워드 선정·대체 검색어 모두 띄어쓰기만 다른 것까지 뺀다.
      assert.deepEqual(
        mixNeighborKeywords([["생강효능", 9], ["대추차 효능", 9]], [], [], used, 1),
        ["대추차 효능"]
      );
      assert.deepEqual(buildFallbackKeywords("독감철 오기 전 가습기 세척", ["구기자 효능", "대추차 효능"], used), [
        "독감철 가습기 세척",
        "독감철 가습기",
        "대추차 효능",
      ]);
      for (const key of ["main_blog", "second_blog"]) runWithAccount(key, () => closeDb());
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testNeighborKeywordMixContract() {
  // 수집·혼합 로직은 lib/neighbor-keywords.ts — 라우트와 자동실행 스케줄이 공유한다.
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/neighbor-keywords.ts"), "utf8");
  // 근본 원인이던 자기참조 루프: 내 topics에서 60%를 뽑던 구조를 발굴 주력으로 뒤집었다.
  // 이웃 찾기 키워드도 이 계정이 실제로 쓰는 카테고리에서만 뽑는다(suggest-categories.ts).
  assert.match(source, /discoverKeywordsByCategory\(availableSuggestCategories\(\)\)/);
  assert.match(source, /MIX_RATIO = \{ discovery: 0\.6, trend: 0\.25 \}/);
  assert.doesNotMatch(source, /topicTarget/, "내 주제 풀이 다시 주력이 되면 안 된다");

  // 위생 규칙은 keyword-filters 한 곳에서만 — 여기 사본이 살아 있으면 두 소비자가 갈린다.
  assert.match(source, /from "\.\/keyword-filters"/);
  assert.doesNotMatch(source, /const STOPWORDS|const PRODUCT_WORDS|function looksLikeProduct/);

  // 카테고리 이름은 검색어가 아니다 — "몸 건강정보"가 이웃 검색어로 노출된 실측 사례.
  assert.doesNotMatch(source, /addScore\(scores, category/);

  // 쇼핑인사이트 인기검색어는 상품 랭킹이라 검색어 풀에서 제외한다(예초기·채칼·포카리스웨트).
  // 브랜드명은 무한히 새로 생기므로 blocklist로는 못 이긴다 — 소스 자체를 뺀 것이 요점.
  assert.doesNotMatch(source, /filterTrends\(bundle, \["datalab-food"/);
  assert.match(source, /filterTrends\(bundle, \["google"\]\)/);

  // 혼합 비율 실제 동작: 발굴 7 / 트렌드 3 / 주제 2 (total 12).
  const pool = (prefix: string, count: number): [string, number][] =>
    Array.from({ length: count }, (_, index) => [`${prefix}${index}`, 10 + index] as [string, number]);
  const picked = mixNeighborKeywords(pool("d", 40), pool("t", 20), pool("p", 20), new Set(), 12);
  assert.equal(picked.length, 12);
  assert.equal(new Set(picked).size, 12, "중복 없이 뽑아야 함");
  assert.equal(picked.filter((keyword) => keyword.startsWith("d")).length, 7);
  assert.equal(picked.filter((keyword) => keyword.startsWith("t")).length, 3);
  assert.equal(picked.filter((keyword) => keyword.startsWith("p")).length, 2);

  // 발굴이 죽으면(키 없음·쿼터 초과) 기존 동작으로 자연 강등돼야 한다.
  const degraded = mixNeighborKeywords([], pool("t", 20), pool("p", 20), new Set(), 12);
  assert.equal(degraded.length, 12);

  // exclude된 키워드는 제외하되, 빼고 나면 후보가 모자랄 때는 무시한다(고갈 대비).
  const excluded = mixNeighborKeywords(pool("d", 40), [], [], new Set(["d0", "d1"]), 12);
  assert.ok(!excluded.includes("d0") && !excluded.includes("d1"));
  const exhausted = mixNeighborKeywords(pool("d", 3), [], [], new Set(["d0", "d1", "d2"]), 3);
  assert.equal(exhausted.length, 3, "후보가 고갈되면 exclude를 무시해 빈 결과를 피한다");

  // 한 hint가 발굴 풀을 독점해도(실측: 오징어 파생 35개) 한 번에 1개만 나와야 한다.
  const squid = Array.from({ length: 35 }, (_, index) => [`오징어${index}`, 60, "hint:오징어"] as [string, number, string]);
  const others = "사과 대추 녹차 비염 변비 낮잠 수면 결로 곰팡 창틀 행주 냉장 근육 칼슘 두통 편도 위염 치아 탈모 어깨"
    .split(" ")
    .map((word) => [`${word} 정보`, 20] as [string, number]);
  for (let round = 0; round < 20; round++) {
    const mixed = mixNeighborKeywords([...squid, ...others], [], [], new Set(), 12);
    assert.equal(mixed.length, 12);
    assert.ok(mixed.filter((keyword) => keyword.startsWith("오징어")).length <= 1, "같은 hint는 한 번에 1개");
  }
  // hint가 없어도 앞 2글자가 같은 키워드(치매예방·치매검사)는 같은 소재로 본다.
  const dementia = ["치매예방", "치매검사", "치매영양제", "치매원인"].map((keyword) => [keyword, 40] as [string, number]);
  for (let round = 0; round < 20; round++) {
    const mixed = mixNeighborKeywords([...dementia, ...others], [], [], new Set(), 12);
    assert.ok(mixed.filter((keyword) => keyword.startsWith("치매")).length <= 1, "같은 머리 명사는 한 번에 1개");
  }
  // 서로 포함하는 키워드("수도세"·"수도세 조회")는 여유가 있으면 함께 뽑지 않는다.
  for (let round = 0; round < 20; round++) {
    const mixed = mixNeighborKeywords([["수도세", 30], ["세금 수도세 조회", 30], ...others], [], [], new Set(), 12);
    assert.ok(!(mixed.includes("수도세") && mixed.includes("세금 수도세 조회")), "포함 관계 키워드 동시 선정 금지");
  }
  // 다양성 규칙으로 개수가 모자라면 규칙을 풀어서라도 total을 채운다.
  assert.equal(mixNeighborKeywords(squid, [], [], new Set(), 12).length, 12);
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function testAccountContext() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "naver-accounts-"));
  const roots = {
    NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
    NAVER_SESSION_DIR: path.join(dir, "session"),
    NAVER_BACKUP_DIR: path.join(dir, "backups"),
    NAVER_BLOG_ID: "Main_Blog",
    NAVER_ACCOUNT_KEY: undefined,
  };
  try {
    await withEnv(roots, async () => {
      // 레지스트리가 없으면 예전 그대로 계정 하나 — 컨텍스트 없이도 동작한다.
      assert.deepEqual(listAccounts().map((account) => account.key), ["main_blog"]);
      assert.equal(currentAccountKey(), "main_blog");
      assert.equal(dataPath("studio.db"), path.join(dir, "data", "studio.db"));

      const second = addAccount({ blogId: "Second_Blog", label: "둘째" });
      assert.equal(second.key, "second_blog");
      assert.equal(second.dataDir, path.join(dir, "data", "accounts", "second_blog"));
      assert.ok((await fs.stat(second.sessionDir)).isDirectory());
      assert.throws(() => addAccount({ blogId: "second_blog" }), /중복/);
      assert.throws(() => addAccount({ blogId: "main_blog" }), /중복/, "기본 계정 key와도 겹치면 안 된다");
      assert.throws(() => addAccount({ blogId: "neighbors" }), /쓸 수 없는/, "화면 경로와 겹치는 key 금지");
      assert.throws(() => addAccount({ blogId: "a b" }), /영문 소문자/);

      // 우리 블로그 전부는 어느 계정 컨텍스트에서든 이웃 활동 대상에서 빠진다.
      assert.deepEqual([...ourBlogIds()].sort(), ["main_blog", "second_blog"]);
      for (const file of [
        "src/lib/naver-search-feeder.ts",
        "src/lib/naver-neighbor-comment.ts",
        "src/lib/naver-neighbor-like.ts",
      ]) {
        assert.match(await fs.readFile(file, "utf8"), /ourBlogIds\(\)/, `${file}: 우리 블로그끼리 활동 차단`);
      }

      // 계정이 둘이면 컨텍스트 없이 계정 자원을 건드리지 못한다(fail closed).
      assert.throws(() => currentAccount(), AccountContextError);
      assert.throws(() => dataPath("studio.db"), AccountContextError);

      await runWithAccount("second_blog", async () => {
        assert.equal(accountSessionPath("naver.json"), path.join(dir, "session", "accounts", "second_blog", "naver.json"));
        // .env.local의 기본 계정 필명·인사말이 다른 블로그 글에 새어 들어가지 않는다.
        assert.equal(blogName(), "블로거");
        assert.doesNotMatch(greeting(), /테스트블로거/);
        const later = await new Promise<string>((resolve) => setTimeout(() => resolve(currentAccountKey()), 0));
        assert.equal(later, "second_blog", "타이머·promise도 컨텍스트를 물려받는다");
      });
      updateAccount("second_blog", { blogName: "새필명", greeting: "반갑습니다." });
      runWithAccount("second_blog", () => {
        assert.equal(blogName(), "새필명");
        assert.equal(greeting(), "반갑습니다.");
      });
      assert.throws(() => updateAccount("main_blog", { label: "x" }), /추가 계정/, "기본 계정은 .env.local이 원본");

      // API 라우트: ?account=로 계정을 고르고, 모르면 404, 여러 개인데 생략하면 400.
      const route = withAccount(async () => Response.json({ account: currentAccountKey() }));
      const call = async (url: string) => {
        const res = await route(new Request(url));
        return { status: res.status, body: (await res.json()) as { account?: string } };
      };
      assert.deepEqual(await call("http://x/api/t?account=second_blog"), { status: 200, body: { account: "second_blog" } });
      assert.equal((await call("http://x/api/t?account=nope")).status, 404);
      assert.equal((await call("http://x/api/t")).status, 400);

      // job은 계정별로 따로 보관된다 — 같은 key여도 다른 계정 job을 이어받지 않는다.
      const job = runWithAccount("main_blog", () => getOrCreateJob("draft:1", "draft").job);
      assert.equal(job.account, "main_blog");
      assert.equal(runWithAccount("second_blog", () => getJob("draft:1")), undefined);
      runWithAccount("main_blog", () => {
        emitFinal(job, "done", "done", {});
        removeJob("draft:1");
      });

      // 네이버 작업 락은 서버 전체에 하나 — 이웃 공유 그룹도 같은 계정끼리만 겹친다.
      const mine = runWithAccount("main_blog", () =>
        tryAcquireNaverOperation("neighbor-feed-like", "이웃새글 하트", { sharedGroup: NEIGHBOR_SHARED_GROUP })
      );
      assert.ok(mine);
      runWithAccount("second_blog", () => {
        assert.equal(
          tryAcquireNaverOperation("neighbor-search-like", "검색 하트", { sharedGroup: NEIGHBOR_SHARED_GROUP }),
          null,
          "다른 계정은 공유 그룹이어도 겹치지 않는다"
        );
        assert.equal(currentNaverBlocker()?.account, "main_blog");
        assert.equal(naverConflictLabel(), "다른 계정 main_blog의 이웃새글 하트");
      });
      runWithAccount("main_blog", () => {
        assert.equal(currentNaverBlocker()?.account, undefined, "내 계정 작업은 남의 작업이 아니다");
        releaseNaverOperation(mine);
      });

      // 작업 안에서 다른 계정으로 넘어가면 재진입으로 얹히지 않는다.
      const outer = runWithAccount("main_blog", () => tryAcquireNaverOperation("publish", "발행"));
      assert.ok(outer);
      await runWithAccount("main_blog", () =>
        runWithNaverOperation(outer, async () => {
          assert.ok(tryAcquireNaverOperation("publish-nested", "중첩")?.reentrant, "같은 계정은 재진입");
          assert.equal(
            runWithAccount("second_blog", () => tryAcquireNaverOperation("publish", "발행")),
            null,
            "다른 계정은 재진입으로 얹히지 않는다"
          );
        })
      );

      // 프로세스 간 표지: 락을 쥐면 기기 공용 파일에 적고 풀면 지운다. 다른 살아 있는 프로세스의
      // 표지가 있으면(터미널 스크립트) 서버도 락을 못 잡는다. 죽은 pid 표지는 무시한다.
      const markerFile = path.join(dir, "session", "naver-operation.json");
      const held = runWithAccount("second_blog", () => tryAcquireNaverOperation("naver-login", "로그인"));
      assert.ok(held);
      const written = JSON.parse(await fs.readFile(markerFile, "utf8"));
      assert.equal(written.pid, process.pid);
      assert.equal(written.account, "second_blog");
      releaseNaverOperation(held);
      await assert.rejects(fs.access(markerFile), "풀면 표지를 지운다");
      await fs.writeFile(
        markerFile,
        JSON.stringify({ pid: process.ppid, owner: "cli:naver-login", label: "터미널 수동 로그인", account: "second_blog", startedAt: Date.now() })
      );
      runWithAccount("main_blog", () => {
        assert.equal(tryAcquireNaverOperation("publish", "발행"), null, "다른 프로세스가 작업 중이면 못 잡는다");
        assert.equal(naverConflictLabel(), "다른 계정 second_blog의 터미널 수동 로그인(다른 프로세스)");
      });
      await fs.writeFile(
        markerFile,
        JSON.stringify({ pid: 2 ** 22 + 12345, owner: "cli:naver-login", label: "죽은 작업", account: null, startedAt: Date.now() })
      );
      const afterDead = runWithAccount("main_blog", () => tryAcquireNaverOperation("publish", "발행"));
      assert.ok(afterDead, "죽은 프로세스의 표지는 무시한다");
      releaseNaverOperation(afterDead);

      // 교차 중복: 상대 블로그의 살아 있는 주제만 읽는다.
      runWithAccount("main_blog", () => {
        db().prepare("INSERT INTO topics (title, keyword, category, status) VALUES (?, ?, ?, ?)")
          .run("무릎 관절에 좋은 음식", "관절 음식", "건강", "published");
        db().prepare("INSERT INTO topics (title, keyword, category, status) VALUES (?, ?, ?, ?)")
          .run("버린 주제", "버림", "건강", "rejected");
      });
      assert.deepEqual(runWithAccount("second_blog", () => collectPeerTopics()), [
        { title: "무릎 관절에 좋은 음식", keyword: "관절 음식", account: "main_blog" },
      ]);
      assert.deepEqual(runWithAccount("main_blog", () => collectPeerTopics()), []);
      for (const key of ["main_blog", "second_blog"]) runWithAccount(key, () => closeDb());
    });
    const suggestRoute = await fs.readFile("src/app/api/topics/suggest/route.ts", "utf8");
    assert.match(suggestRoute, /\.\.\.peerTopics\.map/, "교차 중복은 기존 근접 중복 검사 풀에 합친다");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// 09-29 보호조치: 같은 IP의 세 계정이 같은 문장을 달았다. 등록 전 모든 계정의 최근 댓글과 비교한다.
async function testRequestMessages() {
  const messages = NEIGHBOR_REQUEST_MESSAGES;
  assert.equal(messages.length, 100);
  assert.equal(new Set(messages).size, 100);
  for (const message of messages) {
    assert.equal(analyzeTemplateRisk(message).level, "safe", message);
    // 예전 기본 10종(최대 87자)이 719건 문제없이 나갔던 길이까지만 쓴다.
    assert.ok(message.length <= 87, message);
  }
  // 한 틀로 찍은 문장이 없게 — 어떤 두 후보도 거의 같은 문장이 아니다(템플릿 30종 간 최대치가 0.52).
  for (let i = 0; i < messages.length; i++) {
    for (let j = i + 1; j < messages.length; j++) {
      assert.ok(commentSimilarity(messages[i], messages[j]) < 0.6, `${messages[i]} / ${messages[j]}`);
    }
  }

  const legacy = [
    "블로그에 좋은 정보가 많아\n읽다 보니 시간 가는 줄 몰랐어요!\n저는 소소한 일상을 기록 중이예요.\n서로이웃으로 자주 소통하고 싶습니다. :)",
    "유익한 글 잘 보고 있습니다.\n비슷한 관심사를 가진 것 같아 반가워요.\n서로이웃 맺고 자주 왕래하면 좋겠습니다 :)",
  ];
  assert.deepEqual(upgradeLegacyRequestMessages(legacy), messages);
  // 09-30까지의 기본 50종(지금 목록 앞 50개)만 쓰던 설정도 100종으로 바뀐다. 새 100종은 그대로.
  assert.deepEqual(upgradeLegacyRequestMessages(messages.slice(0, 50)), messages);
  assert.equal(upgradeLegacyRequestMessages(messages), messages);
  // 직접 추가한 문구가 섞인 목록·빈 목록·배열이 아닌 값은 건드리지 않는다.
  const custom = [...legacy, "직접 쓴 신청 메시지입니다. 반가워요!"];
  assert.equal(upgradeLegacyRequestMessages(custom), custom);
  const empty: string[] = [];
  assert.equal(upgradeLegacyRequestMessages(empty), empty);
  assert.equal(upgradeLegacyRequestMessages(undefined), undefined);

  // 신청 메시지는 전 계정 공용 목록이다(2026-09-30) — 계정 스케줄에 남은 목록(빈 목록 포함)은 무시한다.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "request-messages-"));
  try {
    await withEnv({
      NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
      NAVER_SESSION_DIR: path.join(dir, "session"),
      NAVER_BACKUP_DIR: path.join(dir, "backups"),
      NAVER_BLOG_ID: "main_blog",
      NAVER_ACCOUNT_KEY: undefined,
    }, () => {
      addAccount({ blogId: "second_blog" });
      const key = "automation_schedule_neighbor-request";
      const store = (value: unknown) => db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(key, JSON.stringify(value));
      // 공용 파일이 없으면 기본 100종. 예전 기본 목록이 공용 파일에 있어도 100종으로 읽는다.
      assert.deepEqual(getSharedRequestMessages(), messages);
      assert.equal(setSharedRequestMessages(legacy), true);
      assert.deepEqual(getSharedRequestMessages(), messages);
      runWithAccount("main_blog", () => store({ enabled: false, hour: 8, minute: 0, params: { limit: 30, messages: legacy } }));
      runWithAccount("second_blog", () => store({ enabled: false, hour: 19, minute: 0, params: { limit: 31, messages: [] } }));
      for (const account of ["main_blog", "second_blog"]) {
        runWithAccount(account, () => assert.deepEqual(getSchedule("neighbor-request").params.messages, messages, account));
      }
      // 한 계정에서 저장한 목록이 다른 계정 자동실행에도 쓰이고, 계정 스케줄에는 남지 않는다.
      const custom = ["직접 쓴 신청 메시지입니다. 반가워요!", "두 번째 메시지예요."];
      runWithAccount("second_blog", () => {
        const saved = saveSchedule("neighbor-request", { enabled: false, hour: 19, minute: 0, params: { limit: 31, messages: custom } });
        assert.deepEqual(saved.params.messages, custom);
        const raw = JSON.parse((db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string }).value);
        assert.equal(raw.params.messages, undefined);
        assert.equal(raw.params.limit, 31);
      });
      runWithAccount("main_blog", () => {
        assert.deepEqual(getSchedule("neighbor-request").params.messages, custom);
        assert.equal(getSchedule("neighbor-request").params.limit, 30, "메시지 말고 다른 설정은 계정별");
        // 빈 목록 저장은 공용 목록을 지우지 않는다.
        saveSchedule("neighbor-request", { params: { limit: 30, messages: [] } });
        assert.deepEqual(getSchedule("neighbor-request").params.messages, custom);
        // 실행 기록만 바꾸는 저장(params 없음)도 공용 목록을 건드리지 않는다.
        saveSchedule("neighbor-request", { lastRunDate: "2026-09-30" });
        assert.deepEqual(getSharedRequestMessages(), custom);
      });
      for (const account of ["main_blog", "second_blog"]) runWithAccount(account, () => closeDb());
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function testScheduleEnableDaySkip() {
  const key = "automation_schedule_neighbor-comment";
  const before = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  try {
    // 설정 시각이 지난 뒤에 켜면 밀린 몫으로 바로 돌지 않게 오늘은 건너뛴다.
    saveSchedule("neighbor-comment", { enabled: false, hour: 0, minute: 0, lastRunDate: null });
    assert.equal(saveSchedule("neighbor-comment", { enabled: true }).lastRunDate, todayStr);
    // 설정 시각 전에 켜면 오늘 그대로 돈다(10-03: 새벽에 켜서 하루를 날림).
    if (today.getHours() * 60 + today.getMinutes() < 23 * 60 + 59) {
      saveSchedule("neighbor-comment", { enabled: false, hour: 23, minute: 59, lastRunDate: null });
      assert.equal(saveSchedule("neighbor-comment", { enabled: true }).lastRunDate, null);
    }
  } finally {
    if (before) db().prepare("UPDATE settings SET value = ? WHERE key = ?").run(before.value, key);
    else db().prepare("DELETE FROM settings WHERE key = ?").run(key);
  }
}

async function testCommentDedupe() {
  // 문장부호·띄어쓰기만 다른 문장은 같은 문장이다.
  assert.equal(commentSimilarity("정말 잘 읽었어요!", "정말 잘 읽었어요."), 1);
  // 07월 실측: 같은 글에 달린 거의 같은 AI 댓글(0.87)은 걸리고, 소재가 다른 문장은 통과한다.
  assert.ok(commentSimilarity(
    "눈 밑 떨림이 마그네슘 부족 때문일 수도 있다는 거 처음 알았네요. 저도 요즘 자주 떨려서 한번 챙겨봐야겠어요.",
    "눈꺼풀 떨림이 마그네슘 부족 때문일 수도 있다는 거 처음 알았네요, 요즘 자주 떨려서 저도 한번 챙겨봐야겠어요.",
  ) >= COMMENT_SIMILARITY_THRESHOLD);
  assert.ok(commentSimilarity(
    "베란다 텃밭에서 방울토마토 키우는 과정이 재미있네요. 저도 올봄에 한번 도전해봐야겠어요.",
    "겨울철 가습기 청소 방법을 순서대로 알려주셔서 바로 따라 해봤어요.",
  ) < COMMENT_SIMILARITY_THRESHOLD);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "comment-dedupe-"));
  try {
    await withEnv({
      NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
      NAVER_SESSION_DIR: path.join(dir, "session"),
      NAVER_BACKUP_DIR: path.join(dir, "backups"),
      NAVER_BLOG_ID: "main_blog",
      NAVER_ACCOUNT_KEY: undefined,
    }, () => {
      addAccount({ blogId: "second_blog" });
      const insert = (status: string, text: string, when = "datetime('now', 'localtime')") =>
        db().prepare(`INSERT INTO neighbor_comment_attempt_history (source, blog_id, status, comment_text, attempted_at) VALUES ('neighbor', 'x', ?, ?, ${when})`).run(status, text);
      runWithAccount("second_blog", () => {
        insert("commented", "베란다 텃밭에서 방울토마토 키우는 과정이 재미있네요. 저도 올봄에 한번 도전해봐야겠어요.");
        insert("failed", "등록되지 않은 댓글은 비교하지 않습니다. 실패한 시도의 문구예요.");
        insert("commented", "오래된 댓글은 기간 밖이라 비교하지 않습니다. 두 달도 더 지난 문구예요.", "datetime('now', 'localtime', '-90 days')");
      });
      runWithAccount("main_blog", () => {
        const hit = findSimilarComment("베란다 텃밭에서 방울토마토 키우는 과정이 재밌네요! 저도 올봄에 도전해봐야겠어요.");
        assert.equal(hit?.source, "second_blog", "다른 계정이 단 문구도 걸린다");
        assert.equal(findSimilarComment("등록되지 않은 댓글은 비교하지 않습니다. 실패한 시도의 문구예요."), null);
        assert.equal(findSimilarComment("오래된 댓글은 기간 밖이라 비교하지 않습니다. 두 달도 더 지난 문구예요."), null);
        assert.equal(findSimilarComment("겨울철 가습기 청소 방법을 순서대로 알려주셔서 바로 따라 해봤어요."), null);
      });
      for (const key of ["main_blog", "second_blog"]) runWithAccount(key, () => closeDb());
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testNaverAccountIdentity() {
  // MyBlog.naver 302 → blog.naver.com/<로그인 계정> (활동 로그 실측). 쿼리 blogId와 모바일 호스트도 읽는다.
  assert.equal(loggedInBlogIdFromUrl("https://blog.naver.com/MyBlogOwner"), "myblogowner");
  assert.equal(loggedInBlogIdFromUrl("https://m.blog.naver.com/PostList.naver?blogId=other_1"), "other_1");
  assert.equal(loggedInBlogIdFromUrl("https://blog.naver.com/PostList.naver"), null, "예약 경로는 계정이 아니다");
  assert.equal(loggedInBlogIdFromUrl("https://nid.naver.com/nidlogin.login"), null);
  assert.equal(loggedInBlogIdFromUrl("not a url"), null);

  assert.deepEqual(matchNaverAccount("https://blog.naver.com/mine", "Mine"), { status: "match" });
  assert.deepEqual(matchNaverAccount("https://blog.naver.com/theirs", "mine"), { status: "mismatch", actual: "theirs" });
  // 판정 불가는 막지 않는다(네이버 주소 개편 시 전 자동화 정지 방지) — 호출부가 로그만 남긴다.
  assert.deepEqual(matchNaverAccount("https://blog.naver.com/PostList.naver", "mine"), { status: "unknown" });
  assert.deepEqual(matchNaverAccount("https://blog.naver.com/theirs", null), { status: "unknown" });

  assert.equal(maskBlogId("otheraccount"), "oth*****");
  assert.ok(!maskBlogId("otheraccount").includes("account"), "다른 계정 ID를 통째로 남기지 않는다");

  // 계정 전환은 인증 쿠키만 지운다 — 기기 쿠키(NNB·BA_DEVICE)가 사라지면 '처음 보는 기기' 로그인이 된다.
  const kept = stripAuthCookies([
    { name: "NID_AUT" }, { name: "NID_SES" }, { name: "NNB" }, { name: "BA_DEVICE" }, { name: "nid_inf" },
  ]).map((cookie) => cookie.name);
  assert.deepEqual(kept, ["NNB", "BA_DEVICE", "nid_inf"]);

  // 호출 계약: 세션 보증은 다른 계정이면 쿠키를 지우고 재로그인, 자동/수동 로그인은 계정을 확인하고
  // 인증 쿠키를 뺀 상태로 시작하며, 네이버 로그아웃 주소는 어디서도 부르지 않는다.
  const ensure = await fs.readFile("src/lib/ensure-naver-session.ts", "utf8");
  assert.match(ensure, /verify\.account === "mismatch"/);
  assert.match(ensure, /clearSessionAuthCookies\(\)/);
  const autoLogin = await fs.readFile("src/lib/naver-auto-login.ts", "utf8");
  assert.match(autoLogin, /readSessionStateWithoutAuth\(\)/);
  assert.match(autoLogin, /code: "account-mismatch"/);
  assert.doesNotMatch(autoLogin, /storageState: NAVER_SESSION_PATH/);
  const manualLogin = await fs.readFile("scripts/naver-login.ts", "utf8");
  assert.match(manualLogin, /matchNaverAccount\(finalUrl/);
  for (const source of [ensure, autoLogin, manualLogin]) {
    assert.doesNotMatch(source, /nidlogin\.logout/, "다른 프로젝트의 서버 세션까지 끊지 않는다");
  }
}

async function testAutomationIntervalContract() {
  // 간격 정규화: 0(간격 없음)은 유효값, 음수·문자열·빈값은 기본값으로 되돌린다.
  assert.equal(parseIntervalSeconds(0, 4), 0);
  assert.equal(parseIntervalSeconds("12", 4), 12);
  assert.equal(parseIntervalSeconds(-3, 4), 4);
  assert.equal(parseIntervalSeconds("초", 4), 4);
  assert.equal(parseIntervalSeconds(undefined, 2), 2);

  // 표시 라벨은 설정값 + 지터 상한 범위 — 화면 문구와 진행 로그가 같은 계산을 쓴다.
  // 2026-09-03 보호조치 후 기본 간격 상향(2/4초 → 20/40초). 지터는 2026-09-22부터 전 종류 0~10초.
  assert.equal(intervalRangeLabel(DEFAULT_LIKE_INTERVAL_SECONDS, INTERVAL_JITTER_MS), "20~30초");
  assert.equal(intervalRangeLabel(DEFAULT_COMMENT_INTERVAL_SECONDS, INTERVAL_JITTER_MS), "40~50초");
  assert.equal(intervalRangeLabel(0, 0), "0~0초");

  // 지터 없는 0초는 즉시 통과해야 한다(간격 0 설정이 무한 대기로 오해되면 안 됨).
  const started = Date.now();
  await waitInterval({ seconds: 0, jitterMs: 0 });
  assert.ok(Date.now() - started < 50);

  // 대기 중 취소는 즉시 먹어야 한다 — page.waitForTimeout이던 시절엔 간격을 길게 잡으면
  // 취소 버튼이 그 시간만큼 먹히지 않았다.
  const controller = new AbortController();
  const waiting = waitInterval({ seconds: 60, jitterMs: 0, signal: controller.signal, abortMessage: "취소됨" });
  controller.abort();
  await assert.rejects(waiting, /취소됨/);
  // 이미 취소된 신호로 들어오면 대기 없이 바로 실패.
  await assert.rejects(waitInterval({ seconds: 60, jitterMs: 0, signal: controller.signal, abortMessage: "취소됨" }), /취소됨/);

  // 4종 자동화가 하드코딩 간격으로 되돌아가지 않게 못박는다.
  for (const file of [
    "src/lib/naver-neighbor-like.ts",
    "src/lib/naver-search-like.ts",
    "src/lib/naver-neighbor-comment.ts",
    "src/lib/naver-search-comment.ts",
    "src/lib/naver-inactive-neighbor-cleanup.ts",
  ]) {
    const source = await fs.readFile(path.join(process.cwd(), file), "utf8");
    assert.match(source, /waitInterval\(\{/, `${file}: 공용 대기 헬퍼를 써야 한다`);
    assert.doesNotMatch(source, /waitForTimeout\((?:2000|4000) \+/, `${file}: 항목 사이 간격 하드코딩 금지`);
  }

  // 라우트·자동실행 스케줄 모두 intervalSeconds를 관통시켜야 한다(수동 실행과 자동실행 동작 일치).
  for (const file of [
    "src/app/api/neighbors/like/route.ts",
    "src/app/api/neighbors/search-like/route.ts",
    "src/app/api/neighbors/comment/route.ts",
    "src/app/api/neighbors/search-comment/route.ts",
    "src/app/api/neighbors/inactive-cleanup/route.ts",
  ]) {
    const source = await fs.readFile(path.join(process.cwd(), file), "utf8");
    assert.match(source, /parseIntervalSeconds\(body\.intervalSeconds/, `${file}: body 간격 파싱 누락`);
  }
  const schedule = await fs.readFile(path.join(process.cwd(), "src/lib/automation-schedule.ts"), "utf8");
  assert.equal(
    schedule.match(/intervalSeconds: effectiveIntervalSeconds\(kind, params\.intervalSeconds\)/g)?.length,
    7,
    "자동실행 7종(보낸신청·활동 없는 이웃 정리 포함) 모두 정규화된 간격을 넘겨야 한다"
  );
  // 간격은 실행 전에 params에 한 번 정규화된다 — 러너와 시작 로그가 같은 값을 본다.
  assert.match(schedule, /params\.intervalSeconds = effectiveIntervalSeconds\(kind, params\.intervalSeconds\)/);
}

// 5,000명 한도로 끝난 신청 뒤에도 수락 동기화를 한다 — 세션 만료·취소는 제외(2026-12-25).
async function testSyncAcceptedAfterLimit() {
  assert.equal(shouldSyncAcceptedAfterFailure("neighbor-request", new Error(NEIGHBOR_ACCOUNT_LIMIT_MESSAGE)), true);
  assert.equal(shouldSyncAcceptedAfterFailure("neighbor-request", new Error("네이버 세션이 만료되었습니다.")), false);
  assert.equal(shouldSyncAcceptedAfterFailure("neighbor-request", new Error("취소되었습니다.")), false);
  assert.equal(shouldSyncAcceptedAfterFailure("neighbor-comment", new Error(NEIGHBOR_ACCOUNT_LIMIT_MESSAGE)), false);
}

// 자동실행 목표 수 랜덤화 — 설정 80이면 실제 목표는 75~85 사이, 최소 1 미만으로는 안 떨어진다.
// 5종(신청·하트 2·댓글 2) 전부 목표 파라미터가 등록되어 있어야 한다(2026-08-30 전체 확대).
async function testRandomizedTargetCount() {
  const seen = new Set<number>();
  for (let i = 0; i < 500; i++) {
    const n = randomizedTargetCount(80);
    assert.ok(n >= 75 && n <= 85, `80 ±5 범위를 벗어남: ${n}`);
    seen.add(n);
  }
  assert.ok(seen.size > 3, "랜덤화가 사실상 고정값이면 안 된다");
  for (let i = 0; i < 200; i++) {
    assert.ok(randomizedTargetCount(2) >= 1, "하한 1 보장");
  }

  for (const kind of SCHEDULE_KINDS) {
    const counter = SCHEDULE_COUNT_PARAM[kind];
    assert.ok(counter?.key, `${kind}: 목표 파라미터 누락`);
    assert.ok(counter.fallback >= 1, `${kind}: fallback은 1 이상`);
  }
  // 실행 엔진이 실제로 랜덤화를 태우는지 소스 계약으로 고정.
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/automation-schedule.ts"), "utf8");
  // 한도 정리 2종(보낸신청·활동 없는 이웃)만 예외 — 인원이 목표가 아니라 사용자가 정한 상한이다(2026-10-05, 11-13).
  assert.match(
    source,
    /params\[counter\.key\] = isPreRequestKind\(kind\) \? targetBase : randomizedTargetCount\(/,
    "스케줄 실행이 목표 수를 랜덤화해야 한다(한도 정리 상한만 예외)"
  );

  // 수동 실행도 같은 ±5 랜덤을 탄다(2026-09-25) — 5개 라우트 모두 randomizedTargetCount를 거쳐야 한다.
  for (const route of ["request", "like", "search-like", "comment", "search-comment"]) {
    const routeSource = await fs.readFile(path.join(process.cwd(), `src/app/api/neighbors/${route}/route.ts`), "utf8");
    assert.match(routeSource, /randomizedTargetCount\(/, `${route}: 수동 실행 목표 수 랜덤화 누락`);
  }
  assert.equal(targetRangeLabel(30), "25~35");
  assert.equal(targetRangeLabel(3), "1~8");
}

// 설정값과 실행값이 달라 보이는 세 가지(시작 지연·간격 하한·목표 ±5)를 UI가 숫자로 받는다(2026-09-22).
function testDescribeSchedule() {
  const now = new Date(2026, 8, 22, 8, 36);
  const base = {
    kind: "neighbor-request" as const, enabled: true, hour: 8, minute: 0,
    params: { limit: 70, intervalSeconds: 10 },
    lastRunDate: null, lastKeyword: null, lastKeywordAt: null,
    dayPlanDate: "2026-09-22", dayPlanOffsetMin: 25, dayPlanRest: false,
  };
  const planned = describeSchedule(base, now);
  assert.equal(planned.today.plannedAt, "08:25", "기준 08:00 + 지연 25분");
  assert.equal(planned.today.planned, true);
  assert.equal(planned.today.rest, false);
  assert.deepEqual(
    { ...planned.effective },
    { countKey: "limit", countBase: 70, countMin: 65, countMax: 75, intervalConfigured: 10, intervalJitterSeconds: 10 }
  );

  const unplanned = describeSchedule({ ...base, dayPlanDate: "2026-09-21" }, now);
  assert.equal(unplanned.today.plannedAt, null, "오늘 계획이 아직 없으면 예정 시각 없음");
  assert.equal(unplanned.today.planned, false);
  assert.equal(unplanned.today.offsetMaxMin, 20, "시작 지연 상한 20분(1분 단위)");

  const rest = describeSchedule({ ...base, dayPlanRest: true }, now);
  assert.equal(rest.today.rest, true);
  assert.equal(rest.today.plannedAt, null);

  const late = describeSchedule({ ...base, hour: 23, minute: 45, dayPlanOffsetMin: 20 }, now);
  assert.equal(late.today.plannedAt, "23:59", "자정을 넘기면 그날 23:59에 돈다(넘기면 영영 안 돌던 문제)");

  assert.equal(effectiveIntervalSeconds("neighbor-feed-like", 5), 5, "하한 없음 — 설정값 그대로(랜덤 0~10초는 러너가 얹는다)");
  assert.equal(effectiveIntervalSeconds("neighbor-request", 10), 10);
  assert.equal(effectiveIntervalSeconds("neighbor-comment", "abc"), 40, "잘못된 값은 기본값(40초)");
  assert.equal(describeSchedule({ ...base, params: { limit: 3, intervalSeconds: 60 } }, now).effective.countMin, 1, "목표 하한 1");
}

// 휴식일은 하루 최대 1종 — 5종이 서로 겹치지 않고, 종별 확률은 1/7 그대로(2026-10-01).
async function testPickRestKind() {
  const picks = Array.from({ length: 7 }, (_, i) => pickRestKind(() => (i + 0.5) / 7));
  // 한도 정리 2종(보낸신청·활동 없는 이웃)은 휴식일 추첨에서 빠진다 — 한도 관리라 쉬지 않는다(2026-10-05, 11-13).
  const restKinds = SCHEDULE_KINDS.filter((kind) => kind !== "neighbor-request-cleanup" && kind !== "neighbor-inactive-cleanup");
  assert.equal(restKinds.length, 5);
  assert.deepEqual(picks.slice(0, 5), restKinds, "7칸 중 5칸이 5종에 하나씩");
  assert.deepEqual(picks.slice(5), [null, null], "나머지 2칸은 아무도 안 쉰다");
  assert.equal(pickRestKind(() => 0.999999), null);
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/automation-schedule.ts"), "utf8");
  assert.match(source, /const rest = restKindFor\(today\) === schedule\.kind;/, "planToday는 계정 공용 휴식 선정을 따라야 한다");
}

// 보낸신청 정리(2026-10-05) — 화면 날짜 읽기·취소 대상 고르기·취소 기록(재신청 제외)·신청 시각 따라가기.
async function testSentRequestCleanup() {
  assert.equal(parseSentRequestDate("26.06.03."), "2026-06-03", "보낸신청 화면 실측 형식");
  assert.equal(parseSentRequestDate(" 26.10.05 "), "2026-10-05");
  assert.equal(parseSentRequestDate("2026-06-03"), null, "모르는 형식은 null — 날짜를 못 읽으면 아무것도 취소하지 않는다");
  assert.equal(parseSentRequestDate("26.13.01."), null);
  assert.equal(cleanupCutoffDate(45, new Date(2026, 9, 5, 9, 0)), "2026-08-21");

  const rows = [
    { blogId: "new_one", nickname: "", date: "2026-09-30" },
    { blogId: "mid", nickname: "", date: "2026-08-21" },
    { blogId: "oldest", nickname: "", date: "2026-06-03" },
    { blogId: "old", nickname: "", date: "2026-07-01" },
  ];
  assert.deepEqual(
    pickRowsToCancel(rows, "2026-08-21", 10).map((row) => row.blogId),
    ["oldest", "old", "mid"],
    "기준일(같은 날 포함) 이전만, 오래된 순"
  );
  assert.deepEqual(pickRowsToCancel(rows, "2026-08-21", 2).map((row) => row.blogId), ["oldest", "old"], "남은 인원만큼만");
  assert.deepEqual(pickRowsToCancel(rows, "2026-05-01", 10), [], "기준보다 오래된 신청이 없으면 아무도 안 고른다");
  assert.deepEqual(pickRowsToCancel(rows, "2026-08-21", 0), []);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "request-cleanup-"));
  try {
    await withEnv({
      NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
      NAVER_SESSION_DIR: path.join(dir, "session"),
      NAVER_BACKUP_DIR: path.join(dir, "backups"),
      NAVER_BLOG_ID: "main_blog",
      NAVER_ACCOUNT_KEY: undefined,
    }, () => {
      recordNeighborRequest("tracked_blog", "생강 효능");
      recordCancelledRequests([
        { blogId: "tracked_blog", nickname: "", date: "2026-06-05" },
        { blogId: "manual_blog", nickname: "", date: "2026-06-03" },
      ]);
      const row = (id: string) => db().prepare("SELECT status, keyword, requested_at FROM neighbor_request_history WHERE blog_id = ?").get(id) as
        { status: string; keyword: string | null; requested_at: string };
      assert.equal(row("tracked_blog").status, "cancelled");
      assert.equal(row("tracked_blog").keyword, "생강 효능", "자동화가 보낸 신청은 키워드 통계를 그대로 둔다");
      assert.equal(row("manual_blog").status, "cancelled", "기록에 없던 신청(직접 보낸 것)도 남긴다");
      assert.equal(row("manual_blog").requested_at, "2026-06-03 00:00:00");
      assert.equal(cancelledRequestCount(), 2);
      const skip = requestedBlogIds();
      assert.ok(skip.has("tracked_blog") && skip.has("manual_blog"), "취소한 아이디는 서로이웃 신청이 건너뛴다");

      // 시각은 서로이웃 신청 것을 따른다 — 화면이 보낸 시각은 쓰지 않고, 신청 시각을 바꾸면 따라간다.
      saveSchedule("neighbor-request", { hour: 8, minute: 15 });
      const saved = saveSchedule("neighbor-request-cleanup", { enabled: false, hour: 3, minute: 40, params: { minAgeDays: 45, maxCount: 300 } });
      assert.equal(saved.hour, 8);
      assert.equal(saved.minute, 15);
      saveSchedule("neighbor-request", { hour: 7, minute: 0, dayPlanDate: "2026-10-05", dayPlanOffsetMin: 12, dayPlanRest: true });
      const cleanup = getSchedule("neighbor-request-cleanup");
      assert.deepEqual([cleanup.hour, cleanup.minute, cleanup.dayPlanOffsetMin], [7, 0, 12], "오늘 지연까지 신청과 같다");
      assert.equal(cleanup.dayPlanRest, false, "신청이 쉬는 날에도 정리는 한다");
      const view = describeSchedule(cleanup, new Date(2026, 9, 5, 6, 0));
      assert.equal(view.today.plannedAt, "07:12");
      assert.deepEqual([view.effective.countMin, view.effective.countMax], [300, 300], "정리 인원은 상한이라 ±5 랜덤 없음");
      assert.ok(
        SCHEDULE_KINDS.indexOf("neighbor-request-cleanup") === SCHEDULE_KINDS.indexOf("neighbor-inactive-cleanup") - 1 &&
          SCHEDULE_KINDS.indexOf("neighbor-inactive-cleanup") === SCHEDULE_KINDS.indexOf("neighbor-request") - 1,
        "보낸신청 정리 → 활동 없는 이웃 정리 → 신청 순 — 같은 시각이면 정리 둘이 먼저 출발한다"
      );
      closeDb();
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function testInactiveNeighborCleanup() {
  assert.equal(parseBuddyTotal("정렬된 이웃 4555명"), 4555, "이웃관리 화면 실측 문구");
  assert.equal(parseBuddyTotal("이웃 1,234 명"), 1234);
  assert.equal(parseBuddyTotal("이웃 목록"), null);

  const row = (blogId: string, relation: string, lastPostDate: string | null, addedDate: string | null): BuddyRow => ({
    buddyBlogNo: `${blogId}-no`, blogId, nickname: blogId, relation, lastPostDate, lastPostText: lastPostDate ?? "-", addedDate,
  });
  const rows = [
    row("recent_post", "서로이웃", "2026-11-01", "2026-05-01"),
    row("old_post", "서로이웃", "2026-07-01", "2026-05-01"),
    row("no_post", "서로이웃", null, "2026-06-01"),
    row("ancient", "서로이웃", "2020-04-04", "2026-09-01"),
    row("new_buddy", "서로이웃", null, "2026-11-01"),
    row("pending", "이웃", "2026-01-01", "2026-05-01"),
    row("rss", "이웃(RSS)", null, "2026-05-01"),
    row("Our_Blog", "서로이웃", "2026-01-01", "2026-05-01"),
    row("", "서로이웃", null, "2026-05-01"),
  ];
  const cutoff = "2026-08-15";
  assert.ok(isStaleRow(rows[2], cutoff), "글 없음('-')은 오래 쉰 것");
  assert.ok(!isStaleRow(rows[0], cutoff));
  const picked = pickInactiveRows(rows, { inactiveCutoff: cutoff, protectCutoff: "2026-10-14", remaining: 10, exclude: new Set(["our_blog"]) });
  assert.deepEqual(
    picked.map((r) => r.blogId),
    ["no_post", "ancient", "old_post"],
    "서로이웃만·최근 글 기준일 이전·보호 기간 지남·우리 블로그·아이디 못 읽은 줄 제외, 글 없음부터 오래 쉰 순"
  );
  assert.deepEqual(
    pickInactiveRows(rows, { inactiveCutoff: cutoff, protectCutoff: "2026-10-14", remaining: 2 }).map((r) => r.blogId),
    ["no_post", "ancient"],
    "남은 인원만큼만"
  );
  assert.deepEqual(pickInactiveRows(rows, { inactiveCutoff: cutoff, protectCutoff: "2026-10-14", remaining: 0 }), []);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "inactive-cleanup-"));
  try {
    await withEnv({
      NAVER_BLOG_DATA_DIR: path.join(dir, "data"),
      NAVER_SESSION_DIR: path.join(dir, "session"),
      NAVER_BACKUP_DIR: path.join(dir, "backups"),
      NAVER_BLOG_ID: "main_blog",
      NAVER_ACCOUNT_KEY: undefined,
    }, () => {
      recordNeighborRequest("accepted_blog", "생강 효능");
      db().prepare("UPDATE neighbor_request_history SET status = 'accepted' WHERE blog_id = 'accepted_blog'").run();
      recordRemovedNeighbors([row("accepted_blog", "서로이웃", null, "2026-05-01"), row("organic_blog", "서로이웃", null, "2026-05-01")]);
      const status = (id: string) => (db().prepare("SELECT status FROM neighbor_request_history WHERE blog_id = ?").get(id) as { status: string }).status;
      assert.equal(status("accepted_blog"), "accepted", "수락 기록은 그대로 둔다 — 키워드별 수락률이 바뀌지 않게");
      assert.equal(status("organic_blog"), "pruned", "기록에 없던 이웃(상대가 먼저 신청 등)도 남긴다");
      assert.equal(removedInactiveCount(), 2);
      const skip = requestedBlogIds();
      assert.ok(skip.has("accepted_blog") && skip.has("organic_blog"), "삭제한 아이디는 서로이웃 신청이 건너뛴다");

      saveSchedule("neighbor-request", { hour: 8, minute: 0, dayPlanDate: "2026-11-13", dayPlanOffsetMin: 5, dayPlanRest: true });
      const saved = saveSchedule("neighbor-inactive-cleanup", { enabled: true, hour: 3, minute: 40, params: { inactiveDays: 90, protectDays: 30, maxCount: 50 } });
      assert.deepEqual([saved.hour, saved.minute], [8, 0], "시각은 서로이웃 신청 것을 따른다");
      const cleanup = getSchedule("neighbor-inactive-cleanup");
      assert.equal(cleanup.dayPlanOffsetMin, 5);
      assert.equal(cleanup.dayPlanRest, false, "신청이 쉬는 날에도 정리는 한다");
      const view = describeSchedule(cleanup, new Date(2026, 10, 13, 6, 0));
      assert.deepEqual([view.effective.countMin, view.effective.countMax], [50, 50], "정리 인원은 상한이라 ±5 랜덤 없음");
      for (let i = 0; i < 50; i++) {
        assert.notEqual(pickRestKind(() => i / 50), "neighbor-inactive-cleanup", "정리는 휴식일 추첨 대상이 아니다");
      }
      closeDb();
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// 실행 로그 — 진행 중엔 job 히스토리에서, 끝난 뒤엔 종료 로그 detail.log에서 같은 줄을 읽는다.
// (startNeighborJob은 실제 네이버 세션 확인을 타므로 job 레지스트리와 종료 로그 행을 직접 만든다.)
async function testNeighborRunLog() {
  const kind = "neighbor-search-like" as const;
  const key = neighborJobKey(kind);
  removeJob(key);
  const { job } = getOrCreateJob(key, kind, { withHistory: true });
  const conn = db();
  let rowId: number | null = null;
  try {
    emitProgress(job, "start", { keyword: "테스트", targetCount: 3 });
    emitProgress(job, "step", { message: "검색 1페이지 접속" });
    emitProgress(job, "candidate", { index: 1, blogId: "someblog" });
    emitProgress(job, "result", { status: "liked", message: "하트 완료" });
    emitProgress(job, "summary", { summary: { liked: 1 } });

    const live = getNeighborRunLog(kind, -1);
    assert.ok(live && live.status === "running", "진행 중 로그");
    const text = live!.lines.join("\n");
    assert.match(text, /시작 — 키워드 '테스트' · 목표 3개/);
    assert.match(text, /검색 1페이지 접속/);
    assert.match(text, /후보 1: someblog/);
    assert.match(text, /하트 완료 — 하트 완료/);
    assert.doesNotMatch(text, /summary/, "summary 이벤트는 줄로 만들지 않는다");
    assert.equal(live!.lines.length, 4);
    assert.ok(live!.lines.every((line) => /^\d{2}:\d{2}:\d{2} /.test(line)), "시각 접두");
    assert.deepEqual(neighborJobLogLines(job), live!.lines, "종료 로그에 굳히는 줄과 같은 포맷");

    // 종료 로그 행 — startNeighborJob의 runStamp()가 남기는 모양(detail.jobKind + log).
    rowId = Number(
      conn.prepare("INSERT INTO operation_logs (kind, status, message, detail) VALUES ('neighbor', 'success', ?, ?)")
        .run("검색 하트 완료", JSON.stringify({ jobKind: kind, startedAt: "2026-09-22T00:00:00.000Z", endedAt: "2026-09-22T00:10:00.000Z", durationMs: 600_000, log: live!.lines }))
        .lastInsertRowid
    );
    const persisted = getNeighborRunLog(kind, rowId);
    assert.ok(persisted && persisted.status === "success");
    assert.deepEqual(persisted!.lines, live!.lines, "진행 중 로그와 종료 후 로그가 같다");
    assert.equal(getNeighborRunLog("neighbor-request", rowId), null, "다른 kind의 id로는 못 읽는다");
    assert.equal(getNeighborRunLog(kind, 999_999_999), null, "없는 id");

    emitFinal(job, "done", "done", {});
    removeJob(key);
    assert.equal(getNeighborRunLog(kind, -1), null, "끝난 뒤 -1은 없음");
  } finally {
    if (job.status === "running") emitFinal(job, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(key);
    if (rowId != null) conn.prepare("DELETE FROM operation_logs WHERE id = ?").run(rowId);
  }
  // 실행 종료 시 로그가 detail에 굳혀지는지 소스 계약으로 고정.
  const source = await fs.readFile(path.join(process.cwd(), "src/lib/neighbor-job.ts"), "utf8");
  assert.match(source, /log: neighborJobLogLines\(job\),/, "종료 로그 detail에 진행 로그를 남겨야 한다");
}

// 공유 그룹에 얹힌 lease는 operation.owner가 먼저 잡은 작업이다 — 접촉 로그 job_kind는 자기 owner여야 한다.
async function testSharedLeaseOwner() {
  const first = tryAcquireNaverOperation("neighbor-request", "서로이웃 신청", { sharedGroup: NEIGHBOR_SHARED_GROUP });
  const second = tryAcquireNaverOperation("neighbor-search-like", "검색 하트", { sharedGroup: NEIGHBOR_SHARED_GROUP });
  assert.ok(first && second);
  try {
    await runWithNaverOperation(second!, async () => {
      assert.equal(currentNaverOperationOwner(), "neighbor-search-like");
    });
    assert.equal(currentNaverOperationOwner(), null);
  } finally {
    releaseNaverOperation(first!);
  }
  assert.equal(currentNaverOperation(), undefined);
}

// 2026-10-02 실측: write로 잡히던 건 폼 화면 GET뿐이었고 진짜 쓰기는 0건이었다.
function testNaverActivityClassification() {
  const cases: [string, "doc" | "api", string, string][] = [
    ["https://apis.naver.com/commentBox/cbox/web_naver_create_json.json?ticket=blog&pool=b", "api", "POST", "write"],
    ["https://apis.naver.com/commentBox/cbox/web_naver_list_json.json?ticket=blog", "api", "GET", "api"],
    ["https://apis.naver.com/blogserver/like/v1/services/BLOG/contents/abc", "api", "POST", "write"],
    ["https://apis.naver.com/blogserver/like/v1/services/BLOG/contents/abc", "api", "OPTIONS", "api"],
    // 공감 수 조회 — 글 화면을 열 때마다 나가는 읽기(2026-10-06: write의 60%가 이것이었다).
    ["https://apis.naver.com/blogserver/like/v1/search/contents?suppress_response_codes=true&q=BLOG%5Bx_1%5D", "api", "GET", "api"],
    ["https://m.blog.naver.com/rego/BothBuddyInviteCompleteAsync.naver", "api", "POST", "write"],
    ["https://m.blog.naver.com/rego/BuddyAddCompleteAsync.naver", "api", "POST", "write"],
    ["https://m.blog.naver.com/rego/BothBuddyInviteValidationAsync.naver", "api", "POST", "api"],
    ["https://m.blog.naver.com/BuddyAddForm.naver?blogId=x", "doc", "GET", "doc"],
    ["https://m.blog.naver.com/rego/BuddyAddFormAsync.naver?blogId=x", "api", "GET", "api"],
    ["https://blog.naver.com/PostWriteForm.naver?blogId=x", "doc", "GET", "doc"],
    ["https://blog.naver.com/RabbitWrite.naver", "api", "POST", "write"],
    ["https://blog.naver.com/RabbitAutoSaveWrite.naver", "api", "POST", "api"],
    ["https://nid.naver.com/nidlogin.login", "doc", "POST", "login"],
    ["https://siape.veta.naver.com/fxshow?url=https%3A%2F%2Fnid.naver.com%2Fnidlogin", "api", "GET", "api"],
  ];
  for (const [url, fallback, method, expected] of cases) {
    assert.equal(classifyNaverPath(url, fallback, method), expected, `${method} ${url}`);
  }
}

async function testNaverActivityContextFields() {
  const conn = db();
  conn.prepare("DELETE FROM naver_activity_log WHERE module = 'test-context-fields'").run();
  await runWithTrigger("schedule", () =>
    runNaverOperation("neighbor-search-like", "검색 하트", async () => {
      recordNaverTouch({ module: "test-context-fields", kind: "write", url: "https://apis.naver.com/blogserver/like/v1/x" });
    })
  );
  runWithTrigger("manual", () =>
    recordNaverTouch({ module: "test-context-fields", kind: "api", url: "https://blog.naver.com/a", jobKind: "explicit" })
  );
  recordNaverTouch({ module: "test-context-fields", kind: "api", url: "https://blog.naver.com/b" });
  const rows = conn
    .prepare("SELECT run_trigger AS runTrigger, job_kind AS jobKind FROM naver_activity_log WHERE module = 'test-context-fields' ORDER BY id")
    .all();
  assert.deepEqual(rows, [
    { runTrigger: "schedule", jobKind: "neighbor-search-like" },
    { runTrigger: "manual", jobKind: "explicit" },
    { runTrigger: null, jobKind: null },
  ]);
  assert.throws(
    () => conn.prepare("INSERT INTO naver_activity_log (module, kind, host, path, url, run_trigger) VALUES ('x', 'api', 'h', 'p', 'u', 'robot')").run(),
    /CHECK constraint/
  );
  conn.prepare("DELETE FROM naver_activity_log WHERE module = 'test-context-fields'").run();
}

function testNaverSessionScreen() {
  assert.equal(classifyNaverSessionScreen("https://blog.naver.com/someblog", "내 블로그"), "alive");
  assert.equal(classifyNaverSessionScreen("https://nid.naver.com/nidlogin.login?url=x", "로그인"), "expired");
  assert.equal(classifyNaverSessionScreen("https://blog.naver.com/MyBlog.naver", "유효하지 않은 요청입니다"), "expired");
  assert.equal(classifyNaverSessionScreen("https://nid.naver.com/user2/help/idSafetyRelease", ""), "protected");
  assert.equal(
    classifyNaverSessionScreen("https://nid.naver.com/nidlogin.login", "회원님의 아이디를 보호하고 있습니다. 보호조치 해제"),
    "protected"
  );
  // 블로그 글 본문에 '보호조치'라는 단어가 있어도 nid 화면이 아니면 정상이다.
  assert.equal(classifyNaverSessionScreen("https://blog.naver.com/someblog", "개인정보 보호조치 안내"), "alive");
}

// 하트·댓글·신청 이력은 KST, 발행은 UTC로 저장된다 — 한 창으로 맞춰 세야 한다.
function testNaverWriteEvents() {
  const conn = db();
  const cleanup = () => {
    conn.prepare("DELETE FROM neighbor_like_history WHERE blog_id LIKE 'tz_test_%'").run();
    conn.prepare("DELETE FROM neighbor_comment_attempt_history WHERE blog_id LIKE 'tz_test_%'").run();
    conn.prepare("DELETE FROM neighbor_request_history WHERE blog_id LIKE 'tz_test_%'").run();
  };
  cleanup();
  try {
    const like = conn.prepare(
      "INSERT INTO neighbor_like_history (source, blog_id, log_no, post_url, status, liked_at) VALUES (?, ?, ?, 'u', ?, ?)"
    );
    like.run("search", "tz_test_a", "1", "liked", "2001-01-10 00:30:00");
    like.run("search", "tz_test_a", "2", "liked", "2001-01-10 23:50:00");
    like.run("feed", "tz_test_b", "3", "liked", "2001-01-10 12:00:00");
    like.run("search", "tz_test_c", "4", "failed", "2001-01-10 12:00:00");
    like.run("search", "tz_test_d", "5", "liked", "2001-01-09 23:59:00"); // 전날(KST)
    conn
      .prepare(
        "INSERT INTO neighbor_comment_attempt_history (source, blog_id, status, attempted_at) VALUES ('search', 'tz_test_a', 'commented', '2001-01-10 09:00:00')"
      )
      .run();
    conn.prepare("INSERT INTO neighbor_request_history (blog_id, requested_at) VALUES ('tz_test_e', '2001-01-10 08:00:00')").run();

    // KST 2001-01-10 하루 = UTC 01-09 15:00 ~ 01-10 15:00
    const events = listNaverWriteEvents("2001-01-09T15:00:00.000Z", "2001-01-10T15:00:00.000Z");
    const counts = countNaverWrites(events);
    assert.equal(counts["search-like"], 2);
    assert.equal(counts["feed-like"], 1);
    assert.equal(counts["search-comment"], 1);
    assert.equal(counts.request, 1);
    assert.equal(events[0].at, "2001-01-10 00:30:00");
    assert.equal(events.at(-1)!.at, "2001-01-10 23:50:00");
    assert.deepEqual(repeatedBlogStats(events), { blogs: 1, max: 3, top: "tz_test_a" });
  } finally {
    cleanup();
  }
}

async function testRunTriggerEntryPoints() {
  const seen: (string | null)[] = [];
  const handler = withAccount(async () => {
    seen.push(currentRunTrigger());
    return Response.json({ ok: true });
  });
  await handler(new Request("http://localhost/api/x"));
  await forEachAccount(() => {
    seen.push(currentRunTrigger());
  }, "test");
  assert.deepEqual(seen.slice(0, 2), ["manual", "schedule"]);
  assert.equal(currentRunTrigger(), null);
}

// 이웃 공유 락 — 이웃 자동화끼리는 겹쳐 돌고, 발행 같은 배타 작업과는 상호 배제(2026-08-30).
function testSharedNeighborLock() {
  const a = tryAcquireNaverOperation("neighbor-feed-like", "이웃새글 하트", { sharedGroup: NEIGHBOR_SHARED_GROUP });
  assert.ok(a && !a.reentrant, "첫 공유 lease 획득");
  const b = tryAcquireNaverOperation("neighbor-search-like", "검색 하트", { sharedGroup: NEIGHBOR_SHARED_GROUP });
  assert.ok(b, "같은 공유 그룹은 함께 락을 쥘 수 있어야 한다");

  // 공유 그룹이 쥐고 있는 동안 배타 작업은 못 들어온다.
  assert.equal(tryAcquireNaverOperation("publish", "예약 발행"), null);
  // 한 명이 놓아도 아직 점유 중이고, 같은 lease의 이중 release가 카운트를 망치지 않는다.
  releaseNaverOperation(a!);
  releaseNaverOperation(a!);
  assert.equal(tryAcquireNaverOperation("publish", "예약 발행"), null);
  // 마지막 보유자가 놓으면 완전히 풀린다.
  releaseNaverOperation(b!);
  assert.equal(currentNaverOperation(), undefined);

  // 반대 방향: 배타 작업이 잡고 있으면 공유 그룹도 못 들어온다.
  const exclusive = tryAcquireNaverOperation("publish", "예약 발행");
  assert.ok(exclusive);
  assert.equal(
    tryAcquireNaverOperation("neighbor-comment", "서로이웃 댓글", { sharedGroup: NEIGHBOR_SHARED_GROUP }),
    null
  );
  releaseNaverOperation(exclusive!);
  assert.equal(currentNaverOperation(), undefined);
}

// 패널 '최근 실행' 목록 — 종료 로그의 jobKind·시각·소요시간을 kind별로 최신순 조회.
function testListNeighborRuns() {
  const conn = db();
  const ids: number[] = [];
  try {
    const insert = conn.prepare(
      "INSERT INTO operation_logs (kind, status, message, detail) VALUES ('neighbor', ?, ?, ?)"
    );
    ids.push(
      Number(
        insert.run(
          "success",
          "검색 하트 완료",
          JSON.stringify({
            jobKind: "neighbor-search-like",
            startedAt: "2026-08-30T02:00:00.000Z",
            endedAt: "2026-08-30T02:40:00.000Z",
            durationMs: 2_400_000,
            target: 48,
            summary: { visited: 50, liked: 42, alreadyLiked: 3, skipped: 0, failed: 0 },
          })
        ).lastInsertRowid
      )
    );
    ids.push(
      Number(
        insert.run(
          "failed",
          "검색 하트 실패: 세션 만료",
          JSON.stringify({
            jobKind: "neighbor-search-like",
            startedAt: "2026-08-30T03:00:00.000Z",
            endedAt: "2026-08-30T03:01:00.000Z",
            durationMs: 60_000,
            targetCount: 50,
          })
        ).lastInsertRowid
      )
    );
    // 다른 kind는 섞이면 안 된다.
    ids.push(
      Number(insert.run("success", "이웃새글 하트 완료", JSON.stringify({ jobKind: "neighbor-feed-like" })).lastInsertRowid)
    );

    const runs = listNeighborRuns("neighbor-search-like", 50).filter((run) => ids.includes(run.id));
    assert.equal(runs.length, 2, "jobKind가 일치하는 종료 로그만");
    assert.equal(runs[0].status, "failed"); // 최신(id 큰 것) 먼저
    assert.equal(runs[0].target, 50, "target이 없으면 targetCount로 추출");
    assert.equal(runs[0].durationMs, 60_000);
    assert.equal(runs[0].note, null, "summary가 없으면 note도 없다");
    assert.equal(runs[0].done, null, "summary가 없는 종료 항목은 성공 수도 없다");
    assert.equal(runs[1].status, "success");
    assert.equal(runs[1].target, 48);
    assert.equal(runs[1].done, 42, "종료 항목의 성공 수는 summary의 성공 상태(하트) 값");
    assert.equal(runs[1].startedAt, "2026-08-30T02:00:00.000Z");
    assert.equal(runs[1].endedAt, "2026-08-30T02:40:00.000Z");
    // 0인 항목은 생략하되 실패는 항상 표시 — 메인 페이지 현황의 "개수" 표기.
    assert.equal(runs[1].note, "방문 50 · 하트 42 · 이미 하트 3 · 실패 0");
  } finally {
    conn.prepare(`DELETE FROM operation_logs WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
  }
}

// 11-16 소담이 댓글 두 작업이 AI 연속 실패로 0개에서 멈췄는데 '완료'로 남았다 — 중단·0건은 warn으로 남기고
// 최근 실행 목록에선 실패로 보인다. 정리 작업의 0건은 정상(지울 게 없음).
function testNeighborRunOutcome() {
  const ev = (type: string, data: unknown) => ({ type, data, ts: 0 }) as Parameters<typeof neighborRunOutcome>[1][number];
  const halted = neighborRunOutcome(
    "neighbor-search-comment",
    [
      ev("result", { type: "result", status: "skipped", message: "AI 댓글 생성 실패" }),
      ev("step", { type: "step", message: "AI 댓글 생성이 연속 5회 실패해 중단합니다", halt: true }),
      ev("step", { type: "step", message: "브라우저 닫는 중" }),
    ],
    { visited: 5, commented: 0, skipped: 5, failed: 0 },
    56
  );
  assert.equal(halted.warning, "중단: AI 댓글 생성이 연속 5회 실패해 중단합니다", "중단 사유가 0건보다 먼저");

  const partialHalt = neighborRunOutcome(
    "neighbor-comment",
    [ev("step", { type: "step", message: "댓글 거부율이 높아 중단합니다", halt: true })],
    { commented: 20, failed: 9 },
    50
  );
  assert.match(partialHalt.warning ?? "", /^중단: 댓글 거부율/, "일부 성공해도 중단이면 경고");

  assert.equal(
    neighborRunOutcome("neighbor-request", [], { requested: 0, skipped: 3 }, 70).warning,
    "0건으로 끝남 (목표 70)"
  );
  assert.equal(neighborRunOutcome("neighbor-request", [], { requested: 70 }, 70).warning, null, "정상 완료");
  assert.equal(
    neighborRunOutcome("neighbor-search-comment", [ev("step", { type: "step", message: "검색 결과 수집" })], { commented: 30 }, 50).warning,
    null,
    "halt 없이 후보 소진으로 덜 한 건 경고 아님"
  );
  assert.equal(neighborRunOutcome("neighbor-request-cleanup", [], { withdrawn: 0 }, 100).warning, null, "정리 0건은 정상");
  assert.equal(neighborRunOutcome("neighbor-inactive-cleanup", [], { removed: 0 }, 50).warning, null, "정리 0건은 정상");
  assert.equal(neighborRunOutcome("neighbor-comment", [], { visited: 3 }, 50).warning, null, "성공 키가 없으면 판단 안 함");

  const conn = db();
  const id = Number(
    conn
      .prepare("INSERT INTO operation_logs (kind, status, message, detail) VALUES ('neighbor', 'warn', ?, ?)")
      .run(
        "검색 글 댓글 중단: AI 댓글 생성이 연속 5회 실패해 중단합니다",
        JSON.stringify({ jobKind: "neighbor-search-comment", target: 56, summary: { visited: 5, commented: 0, skipped: 5, failed: 0 }, log: ["14:11:45 중단"] })
      ).lastInsertRowid
  );
  try {
    const run = listNeighborRuns("neighbor-search-comment", 50).find((entry) => entry.id === id);
    assert.ok(run, "warn 종료 로그도 최근 실행에 나온다");
    assert.equal(run.status, "failed", "warn은 화면에서 실패");
    assert.equal(run.done, 0);
    assert.equal(getNeighborRunLog("neighbor-search-comment", id)?.status, "failed", "실행 로그 보기도 열린다");
  } finally {
    conn.prepare("DELETE FROM operation_logs WHERE id = ?").run(id);
  }
}

// 크리에이터 어드바이저 검색 유입 트렌드(11-17) — 화면 응답 해석, 프롬프트 섹션, 점수 신호 필터.
function testAdvisorTrends() {
  const state = emptyHarvest();
  absorbAdvisorResponse(state, "/api/v6/trend/category-inflow-ranks", { data: ["맛집", "건강·의학"] });
  absorbAdvisorResponse(state, "/api/v6/trend/demo-inflow-ranks", { data: ["f_05", "f_02", "f_08", "f_04", "f_01"] });
  absorbAdvisorResponse(state, "/api/v6/trend/category", {
    parameters: { date: "2026-11-16" },
    data: [
      { category: "맛집", queryList: [
        { query: "올기", rank: 4, rankChange: 15, ratio: 0.0003 },
        { query: "고사리육내탕", rank: 5, rankChange: null, ratio: 0.0003 },
        { query: "올기 초코찹쌀떡", rank: 6, rankChange: 60, ratio: 0.0003 },
        { query: "성심당", rank: 7, rankChange: -2, ratio: 0.0002 },
      ] },
      { category: "건강·의학", queryList: [
        { query: "독감 증상", rank: 1, rankChange: 2 },
        { query: "간에 좋은 음식", rank: 2, rankChange: 33 },
        { query: "  ", rank: 3, rankChange: 0 },
        { query: "왼쪽 아랫배 통증", rank: 4, rankChange: -2 },
        { query: "마그네슘 효능", rank: 5, rankChange: 0 },
      ] },
    ],
  });
  absorbAdvisorResponse(state, "/api/v6/trend/demo", { parameters: { date: "2026-11-16" }, data: [
    { category: "f_08", queryList: [{ query: "독감 증상", rank: 1, rankChange: 0 }, { query: "최동석 상간 소송", rank: 2, rankChange: null }] },
    { category: "f_05", queryList: [{ query: "세무냥이", rank: 1, rankChange: 0 }] },
    { category: "f_04", queryList: [{ query: "올리브영 세일", rank: 1, rankChange: 3 }, { query: "자라 세일", rank: 2, rankChange: -1 }] },
    { category: "f_02", queryList: [{ query: "수능 도시락", rank: 1, rankChange: null }] },
    { category: "f_01", queryList: [{ query: "포켓몬", rank: 1, rankChange: null }] },
  ] });
  absorbAdvisorResponse(state, "/api/v6/trend/main-inflow-content-ranks", { data: [{ title: "제목 하나" }, { url: "x" }] });
  absorbAdvisorResponse(state, "/api/v6/accounts/channels", { data: [1] }); // 트렌드 아님 — 무시
  assert.equal(state.dataDate, "2026-11-16");
  assert.deepEqual(state.categoryOrder, ["맛집", "건강·의학"]);
  assert.equal(state.categories["건강·의학"].length, 4, "빈 검색어는 버린다");
  assert.equal(state.categories["맛집"][1].rankChange, null, "rankChange null = NEW");
  assert.deepEqual(state.mainInflowTitles, ["제목 하나"]);

  assert.equal(normalizeDemoLabel("60세- 여자"), "60세 이상 여자");
  assert.equal(normalizeDemoLabel("45-49세 여자"), "45-49세 여자");
  assert.equal(normalizeDemoLabel("맛집"), "");
  assert.equal(demoLabelFallback("f_08"), "45-49세 여자");
  assert.equal(demoLabelFallback("m_05"), "30-34세 남자");
  assert.equal(demoLabelFallback("f_11"), "60세 이상 여자");

  const snapshot: AdvisorTrendSnapshot = {
    fetchedAt: "2026-11-17T01:00:00.000Z", dataDate: "2026-11-16", fetchedBy: "hodubangjeong",
    categoryOrder: state.categoryOrder, categories: state.categories,
    demoOrder: state.demoOrder, demoLabels: { f_05: "30-34세 여자", f_08: "45-49세 여자", f_04: "25-29세 여자", f_02: "13-18세 여자", f_01: "0-12세 여자" }, demos: state.demos,
    mainInflowTitles: state.mainInflowTitles,
  };
  const prompt = advisorPromptLines(snapshot).join("\n");
  // NEW·상승이 [우선], 유지·하락은 [보조] — 하락은 유지 뒤(11-17 사용자 결정).
  assert.match(prompt, /건강·의학: \[우선\] 독감 증상 ▲2, 간에 좋은 음식 ▲33 \| \[보조\] 마그네슘 효능, 왼쪽 아랫배 통증 ▼2/);
  assert.match(prompt, /맛집: 올기 ▲15, 고사리육내탕 NEW, 올기 초코찹쌀떡 ▲60/, "엮을 거리는 급상승(▲10+)·NEW만");
  assert.doesNotMatch(prompt, /성심당/, "하락·소폭 변동은 엮을 거리에서 뺀다");
  assert.match(prompt, /30-34세 여자: \[보조\] 세무냥이/, "30대는 기본 그룹");
  assert.match(prompt, /45-49세 여자: \[우선\] 최동석 상간 소송 NEW \| \[보조\] 독감 증상/);
  const fallbackAt = prompt.indexOf("### 보조: 20대·10대");
  assert.ok(fallbackAt > prompt.indexOf("45-49세 여자"), "10·20대는 기본 그룹 뒤 보조 목록");
  assert.ok(prompt.indexOf("25-29세 여자: 올리브영 세일 ▲3") > fallbackAt, "20대 먼저");
  assert.ok(prompt.indexOf("13-18세 여자: 수능 도시락 NEW") > prompt.indexOf("25-29세 여자"), "그다음 10대");
  assert.doesNotMatch(prompt, /자라 세일/, "보조 그룹은 NEW·상승만");
  assert.doesNotMatch(prompt, /포켓몬/, "0-12세는 쓰지 않는다");
  assert.match(prompt, /\[트렌드: 원래 검색어\]/);
  assert.deepEqual(advisorPromptLines(null), []);

  const signals = advisorStrategySignals(snapshot);
  const texts = signals.map((signal) => signal.text);
  assert.ok(texts.includes("독감 증상") && texts.includes("간에 좋은 음식") && texts.includes("마그네슘 효능"));
  assert.ok(!texts.includes("왼쪽 아랫배 통증"), "하락 검색어는 시의성 신호가 아니다");
  assert.ok(!texts.includes("올리브영 세일") && !texts.includes("수능 도시락"), "10·20대 그룹은 신호에 넣지 않는다");
  assert.ok(!texts.includes("올기") && !texts.includes("고사리육내탕"), "엮을 거리는 시의성 신호가 아니다");
  assert.ok(!texts.includes("최동석 상간 소송"), "독자층 그룹 검색어는 생활·건강 주제에도 뜬 것만");
  assert.match(signals.find((signal) => signal.text === "간에 좋은 음식")?.meta ?? "", /급상승 ▲33/);

  assert.equal(isAdvisorBridged("[트렌드: 고사리육내탕] 고사리 손질"), true);
  assert.equal(isAdvisorBridged("  [트렌드 : 올기] 찹쌀떡"), true);
  assert.equal(isAdvisorBridged("자동완성에서 [트렌드: x]"), false);
  assert.equal(isAdvisorBridged(undefined), false);
}

// 11-18 처음 나온 '등록 후에도 입력창에 댓글이 남아 있음' — 한 실행 3번이면 멈춘다(09-04 보호조치 무렵에 몰렸던 실패).
function testCommentNotAcceptedBreaker() {
  assert.equal(COMMENT_NOT_ACCEPTED_MAX, 3);
  assert.ok(isCommentNotAccepted(COMMENT_NOT_ACCEPTED_MESSAGE));
  assert.ok(isCommentNotAccepted(`댓글 처리 실패: ${COMMENT_NOT_ACCEPTED_MESSAGE}`));
  assert.ok(!isCommentNotAccepted("댓글 입력창이 열리지 않았습니다."));
  assert.ok(!isCommentNotAccepted(undefined));
  assert.match(commentNotAcceptedHaltMessage(3, 12), /3번 나와 중단합니다\(성공 12\)/);
}

// 진행 중 실시간 카운터 — result 이벤트가 meta.resultCounts에 누계되고,
// listNeighborRuns의 running 항목이 "성공 n/목표"로 노출한다 (메인 현황판의 3/80 카운팅).
function testRunningJobCounter() {
  const kind = "neighbor-request" as const;
  const key = neighborJobKey(kind);
  const { job } = getOrCreateJob(key, kind, { withHistory: true });
  try {
    job.meta.target = 80;
    emitProgress(job, "result", { type: "result", status: "requested", message: "서로이웃 신청 완료" });
    emitProgress(job, "result", { type: "result", status: "requested", message: "서로이웃 신청 완료" });
    emitProgress(job, "result", { type: "result", status: "skipped", message: "이웃 추가 불가" });
    emitProgress(job, "result", { type: "result", status: "requested", message: "서로이웃 신청 완료" });
    emitProgress(job, "step", { message: "다음 후보까지 대기" }); // result 아님 — 카운트 제외

    const running = listNeighborRuns(kind, 5)[0];
    assert.equal(running.status, "running");
    assert.equal(running.done, 3, "성공(requested)만 done으로 센다");
    assert.equal(running.processed, 4, "처리 수는 result 이벤트 전체");
    assert.equal(running.target, 80);
    assert.equal(running.note, "다음 후보까지 대기", "최신 진행 메시지");
  } finally {
    emitFinal(job, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(key);
  }
}

// 설정 60 → 실제 목표 62처럼 랜덤으로 뽑힌 값이 진행 바·현황판에 그대로 보여야 한다(2026-09-28 사용자 지적:
// 로그는 62명인데 진행 바는 60/60). 대기도 실제 초(설정 + 0~10초)를 이벤트로 내보낸다.
async function testTargetPlanExposure() {
  const wait = waitEvent(23_400, 20, INTERVAL_JITTER_MS, "다음 글");
  assert.deepEqual(
    { type: wait.type, waitSeconds: wait.waitSeconds, intervalSeconds: wait.intervalSeconds, jitterSeconds: wait.jitterSeconds },
    { type: "wait", waitSeconds: 23, intervalSeconds: 20, jitterSeconds: 10 }
  );
  assert.equal(wait.message, "다음 글까지 23초 대기 (설정 20초 + 0~10초 랜덤)");

  const kind = "neighbor-request" as const;
  const key = neighborJobKey(kind);
  const { job } = getOrCreateJob(key, kind, { withHistory: true });
  try {
    emitTargetPlan(job, 62, 60, "명");
    emitProgress(job, "wait", wait);
    const running = listNeighborRuns(kind, 5)[0];
    assert.equal(running.target, 62, "진행 바 목표는 랜덤 결과");
    assert.equal(running.targetBase, 60, "설정값도 함께 노출");
    const lines = neighborJobLogLines(job).join("\n");
    assert.match(lines, /이번 목표 62명 \(설정 60명 ±5 랜덤\)/);
    assert.match(lines, /다음 글까지 23초 대기/);

    // 긴 실행에서 plan 이벤트가 400개 히스토리 밖으로 밀려나도 재접속 스트림은 plan을 먼저 준다.
    for (let i = 0; i < 450; i++) emitProgress(job, "step", { message: `진행 ${i}` });
    assert.ok(!job.history?.some((ev) => ev.type === "plan"), "전제: plan이 히스토리에서 밀려남");
    const controller = new AbortController();
    const res = neighborSseResponse(new Request("http://localhost/api/neighbors/request", { signal: controller.signal }), job);
    const reader = res.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    controller.abort();
    await reader.cancel().catch(() => {});
    assert.match(first, /^event: plan\n/);
    assert.match(first, /"target":62/);
    assert.match(first, /"base":60/);
  } finally {
    emitFinal(job, "cancelled", "cancelled", { message: "테스트 정리" });
    removeJob(key);
  }

  // 러너 5종이 대기마다 실제 초를 내보내고, 자동실행 경로도 목표 계획을 남긴다(수동 라우트와 동일).
  for (const runner of ["naver-neighbor", "naver-neighbor-like", "naver-search-like", "naver-neighbor-comment", "naver-search-comment"]) {
    const source = await fs.readFile(path.join(process.cwd(), `src/lib/${runner}.ts`), "utf8");
    assert.match(source, /onEvent\?\.\(waitEvent\(waitMs,/, `${runner}: 실제 대기 초 이벤트 누락`);
  }
  const schedule = await fs.readFile(path.join(process.cwd(), "src/lib/automation-schedule.ts"), "utf8");
  assert.match(schedule, /emitTargetPlan\(job, target, targetBase,/, "자동실행도 목표 계획을 내보내야 한다");
}

// 자동 운전 실행 이력 — 종료 로그(jobKind=autopilot)만 읽고, 단계별 개수를 note로 요약.
// 시작 로그(endedAt 없음)는 제외, warn(일부 실패)은 완료로 분류하되 note에 표시.
function testListAutopilotRuns() {
  const conn = db();
  const ids: number[] = [];
  try {
    const insert = conn.prepare(
      "INSERT INTO operation_logs (kind, status, message, detail) VALUES ('publish', ?, ?, ?)"
    );
    // 시작 로그 — endedAt이 없으므로 목록에서 제외돼야 한다.
    ids.push(
      Number(
        insert.run("started", "자동 운전 시작", JSON.stringify({ jobKind: "autopilot", startedAt: "2026-08-30T06:00:00.000Z" }))
          .lastInsertRowid
      )
    );
    ids.push(
      Number(
        insert.run(
          "success",
          "자동 운전 종료",
          JSON.stringify({
            jobKind: "autopilot",
            startedAt: "2026-08-30T06:00:00.000Z",
            endedAt: "2026-08-30T06:23:00.000Z",
            durationMs: 1_380_000,
            summary: { suggested: 6, drafted: 6, draftFailed: 0, promoted: 6, published: 6, publishFailed: 0 },
          })
        ).lastInsertRowid
      )
    );
    ids.push(
      Number(
        insert.run(
          "warn",
          "자동 운전 종료(일부 단계 실패)",
          JSON.stringify({
            jobKind: "autopilot",
            startedAt: "2026-08-31T06:00:00.000Z",
            endedAt: "2026-08-31T06:10:00.000Z",
            durationMs: 600_000,
            summary: { suggested: 2, drafted: 1, draftFailed: 1, promoted: 1, published: 1, publishFailed: 0 },
          })
        ).lastInsertRowid
      )
    );

    const runs = listAutopilotRuns(50).filter((run) => ids.includes(run.id));
    assert.equal(runs.length, 2, "시작 로그는 제외하고 종료 로그만");
    assert.equal(runs[0].status, "success", "warn은 완주한 실행 — 완료로 분류");
    assert.equal(runs[0].note, "일부 단계 실패 · 추천 2 · 초안 1 · 승격 1 · 예약 1 · 초안 실패 1");
    assert.equal(runs[1].note, "추천 6 · 초안 6 · 승격 6 · 예약 6");
    assert.equal(runs[1].durationMs, 1_380_000);
    assert.equal(runs[1].startedAt, "2026-08-30T06:00:00.000Z");
    assert.equal(runs[1].endedAt, "2026-08-30T06:23:00.000Z");
  } finally {
    conn.prepare(`DELETE FROM operation_logs WHERE id IN (${ids.map(() => "?").join(",")})`).run(...ids);
  }
}

// 그룹 포화 자동 이월 — ① 여유면 이월 없음 ② 다음 순번 여유 그룹 재사용 ③ 없으면 최대+1 생성.
function testGroupOverflowResolution() {
  const cap = (name: string, full: boolean) => ({ name, full });

  // 선택 그룹 여유 → 이월 불필요.
  assert.equal(resolveGroupOverflow([cap("그룹7", false)], "그룹7"), null);
  // 목록에 없는 그룹(오타 등) → 판단 보류(기존 선택 실패 경로로).
  assert.equal(resolveGroupOverflow([cap("그룹1", true)], "없는그룹"), null);

  // 어제 만든 그룹8이 아직 여유면 재사용 — 매일 새 그룹을 만들지 않는다.
  assert.deepEqual(resolveGroupOverflow([cap("그룹7", true), cap("그룹8", false)], "그룹7"), {
    groupName: "그룹8",
    create: false,
  });
  // 다음 순번까지 전부 포화 → 최대 번호+1 생성 (그룹7 → 그룹8 → 그룹9 …).
  assert.deepEqual(resolveGroupOverflow([cap("그룹7", true), cap("그룹8", true)], "그룹7"), {
    groupName: "그룹9",
    create: true,
  });
  // 번호 없는 그룹명이 포화면 순번 그룹 중 여유를 쓰고, 없으면 최대+1.
  assert.deepEqual(resolveGroupOverflow([cap("건강이웃", true), cap("그룹3", false)], "건강이웃"), {
    groupName: "그룹3",
    create: false,
  });
  assert.deepEqual(resolveGroupOverflow([cap("건강이웃", true)], "건강이웃"), {
    groupName: "그룹1",
    create: true,
  });
}

// ticker 기동 이후 수정된 모듈 감지 — dev hot reload가 ticker를 갱신하지 못하는 문제를
// 눈에 보이게 만드는 장치. 미래 기동 시각이면 항상 비어 있고, 과거면 최소한 이 파일들을 잡아야 한다.
function testStaleTickerModules() {
  assert.deepEqual(staleTickerModules(null), [], "기동 기록이 없으면 판단하지 않는다");
  assert.deepEqual(staleTickerModules("아무말"), [], "파싱 불가 시각은 판단하지 않는다");

  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  assert.deepEqual(staleTickerModules(future), [], "기동 이후 수정된 파일이 없으면 비어 있다");

  const long_ago = new Date(0).toISOString();
  const stale = staleTickerModules(long_ago, Number.MAX_SAFE_INTEGER);
  assert.ok(stale.length > 0, "아주 오래전 기동이면 수정된 모듈이 잡혀야 한다");
  assert.ok(stale.includes("ticker-boot.ts"), `lib 파일이 목록에 있어야 한다: ${stale.join(", ")}`);
  assert.ok(stale.includes("instrumentation.ts"), "instrumentation.ts도 감시 대상이다");
  // 최신 수정 순 정렬 + limit 적용.
  assert.ok(staleTickerModules(long_ago, 2).length === 2, "limit을 넘겨서 반환하지 않는다");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
