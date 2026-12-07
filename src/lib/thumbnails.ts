// 글 1편당 이미지 생성:
//   - 대표 이미지 1장 (sectionIndex = -1) — 제목 텍스트 오버레이 합성
//   - 본문 H2 소제목마다 1장 (sectionIndex = 0..) — "마무리" 섹션 제외
//
// 생성: FTL Lab APIM 게이트웨이(image-gateway.ts). 주 배포(기본 gpt-image-2.5-sunburst) 우선,
// 실패/타임아웃 시 대체 배포(FTLLAB_IMAGE_FALLBACK_DEPLOYMENT, 운영은 gpt-image-2.5-flare)로 한 번 더.
// 모든 이미지 1024×1024(정사각형) JPEG. 한 번 인코딩해 질감과 선명도를 보존한다.

import sharp from "sharp";
import fs from "node:fs/promises";
import path from "node:path";
import { applyThumbnailCopyOverlay, thumbnailTheme } from "./thumbnail-overlay";
import { generateThumbnailCopy } from "./thumbnail-copy";
import { draftTrack } from "./content-track-store";
import { currentAccountKeyOrNull } from "./account-context";
import OpenAI from "openai";
import type { ImagesResponse } from "openai/resources/images";
import { imageGatewayClient, redactKey, resolveImageGatewayConfig, type ImageGatewayConfig } from "./image-gateway";
import { dataPath } from "./data-path";

const FETCH_TIMEOUT = 30_000;
// 대체 배포: 보통 30~60초/장. 안전 여유 2분.
const FALLBACK_TIMEOUT = 120_000;
// 주 배포: 기존 10분 타임아웃 유지.
const PRIMARY_TIMEOUT = 600_000;

// 이미지 생성 저수준 호출 — prompt를 받아 raw 이미지 버퍼를 반환. 배포명은 본문 model, 실제 처리 배포는
// 응답 헤더 x-ms-deployment-name(없으면 요청한 배포명). 대체 배포만 429에 한 번 8초 뒤 다시 시도한다.
async function callImageRaw(
  prompt: string,
  role: "primary" | "fallback",
  config: ImageGatewayConfig
): Promise<{ buffer: Buffer; modelUsed: string } | null> {
  const deployment = role === "primary" ? config.primaryDeployment : config.fallbackDeployment;
  if (!deployment) return null;
  const timeout = role === "primary" ? PRIMARY_TIMEOUT : FALLBACK_TIMEOUT;
  const client = imageGatewayClient(config);

  const MAX_ATTEMPTS = role === "primary" ? 1 : 2;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    // stream을 안 보내는 호출이라 응답은 항상 ImagesResponse다(SDK 오버로드가 합집합으로 잡는다).
    let generated: { data: ImagesResponse; response: Response };
    try {
      generated = await client.images.generate({
        model: deployment,
        prompt,
        n: 1,
        size: "1024x1024",
        ...(config.quality ? { quality: config.quality } : {}),
      }, { timeout }).withResponse() as { data: ImagesResponse; response: Response };
    } catch (error) {
      if (error instanceof OpenAI.APIError && error.status === 429 && attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 8000));
        continue;
      }
      if (error instanceof OpenAI.APIError && error.status) {
        const detail = error.error ? JSON.stringify(error.error) : error.message;
        throw new Error(`HTTP ${error.status}: ${redactKey(detail, config.key).slice(0, 200)}`);
      }
      throw error;
    }

    const modelUsed = generated.response.headers.get("x-ms-deployment-name") || deployment;
    const item = generated.data.data?.[0];
    if (!item) throw new Error("응답에 이미지 데이터 없음");

    if (item.b64_json) return { buffer: Buffer.from(item.b64_json, "base64"), modelUsed };
    if (item.url) {
      const img = await fetch(item.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
      // 오류 페이지를 이미지로 저장하면 sharp에서 엉뚱한 사유로 실패한다.
      if (!img.ok) throw new Error(`이미지 다운로드 HTTP ${img.status}`);
      return { buffer: Buffer.from(await img.arrayBuffer()), modelUsed };
    }
    throw new Error("응답에 b64_json/url 모두 없음");
  }
  return null;
}

// 설정된 주 배포 우선, 실패/타임아웃 시 대체 배포로 폴백해 raw 버퍼를 얻는다.
async function generateRawWithFallback(
  prompt: string
): Promise<{ buffer: Buffer; modelUsed: string; fallbackFrom?: string } | null> {
  const config = resolveImageGatewayConfig();
  if (!config) return null;
  const primaryModel = config.primaryDeployment;
  try {
    const result = await callImageRaw(prompt, "primary", config);
    if (result) return { ...result };
  } catch (e) {
    const message = redactKey(e instanceof Error ? e.message : String(e), config.key);
    if (!config.fallbackDeployment) throw new Error(message);
    console.warn(`[thumbnails] ${primaryModel} 실패, ${config.fallbackDeployment}로 폴백:`, message);
  }
  // 폴백
  try {
    const fallback = await callImageRaw(prompt, "fallback", config);
    return fallback ? { ...fallback, fallbackFrom: primaryModel } : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(redactKey(message, config.key));
  }
}

// =================================
// 통합 이미지 생성
// =================================
// 대표 이미지(sectionIndex=-1)와 본문 섹션 이미지(0..)를 같은 파이프라인으로 생성한다.
// 대표 이미지는 제목 텍스트 오버레이를 합성한다.

export interface ImageContext {
  draftId: number;
  title: string;
  // 대표 이미지 자막 첫 줄·강조어. 없으면 제목 쉼표 앞을 쓴다.
  keyword?: string | null;
  category: string;
  bodySummary: string;
}

export interface ImageSlotResult {
  sectionIndex: number; // -1 = 대표 이미지
  heading: string; // 대표는 "" (제목은 title 사용)
  status: "done" | "failed";
  imageUrl?: string;
  error?: string;
  modelUsed?: string;
  fallbackFrom?: string;
}

interface ImageSection {
  sectionIndex: number;
  heading: string;
  sectionSummary?: string;
}

const DEFAULT_BODY_IMAGE_CONCURRENCY = 3;
const MAX_BODY_IMAGE_CONCURRENCY = 8;

// 이미지 1장 생성. sectionIndex=-1이면 대표 이미지(제목 오버레이), 그 외는 본문 사진.
export async function generateOneImage(
  ctx: ImageContext,
  sectionIndex: number,
  heading: string,
  sectionSummary?: string
): Promise<ImageSlotResult> {
  try {
    const isRepresentative = sectionIndex < 0;
    const prompt = isRepresentative
      ? buildRepresentativePrompt(ctx)
      : buildBodyImagePrompt(ctx, heading, sectionSummary, sectionIndex);
    let generated: Awaited<ReturnType<typeof generateRawWithFallback>>;
    try {
      generated = await generateRawWithFallback(prompt);
    } catch (e) {
      // 안전 필터 거절(HTTP 400 "rejected by the safety system") — 같은 프롬프트를 다시 보내면
      // 같은 답이 온다(2026-09-09 '과식 소화불량' 대표 이미지: 원본·재시도 모두 거절). 제목·본문 요약을
      // 뺀 중립 장면 프롬프트로 1회 더 시도한다. 대표 이미지 제목은 코드 오버레이라 프롬프트에 없어도 된다.
      if (!isSafetyRejection(e)) throw e;
      console.warn("[thumbnails] 안전 필터 거절 → 중립 프롬프트로 재시도:", e instanceof Error ? e.message.slice(0, 120) : e);
      generated = await generateRawWithFallback(buildSafeFallbackPrompt(ctx, isRepresentative ? undefined : heading));
      if (generated) generated = { ...generated, fallbackFrom: [generated.fallbackFrom, "safety-prompt"].filter(Boolean).join("+") };
    }
    if (!generated) {
      return { sectionIndex, heading, status: "failed", error: "이미지 게이트웨이 설정(FTLLAB_APIM_KEY·FTLLAB_APIM_BASE_URL) 없음 또는 생성 실패" };
    }
    // 파일 형식 정규화. 임의 블러·색상 변경·중복 압축으로 품질을 떨어뜨리지 않는다.
    let processed = await prepareImage(generated.buffer);
    // 대표 이미지는 두 줄 자막(키워드 줄 + 끌리는 줄)을 계정별 디자인으로 합성
    if (isRepresentative) {
      // 홈판 갈래 글은 검색어 줄 대신 제목의 상황·결과를 두 줄로 얹는다(thumbnail-copy.ts).
      const copy = await generateThumbnailCopy(ctx.title, ctx.keyword, null, undefined, { track: draftTrack(ctx.draftId) });
      processed = await applyThumbnailCopyOverlay(processed, copy, thumbnailTheme(currentAccountKeyOrNull()));
    }
    const prefix = isRepresentative ? "cover" : `body-${sectionIndex}`;
    const id = `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
    const imageUrl = await saveThumbnailFile(ctx.draftId, id, "jpg", processed);
    return {
      sectionIndex,
      heading,
      status: "done",
      imageUrl,
      modelUsed: generated.modelUsed,
      fallbackFrom: generated.fallbackFrom,
    };
  } catch (e) {
    return {
      sectionIndex,
      heading,
      status: "failed",
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

// 새 카테고리(2026-12-07) 전용 이미지 규칙 — '시각 방향' 한 줄만으로는 지켜지지 않았다(12-07 소담이 첫 글:
// IT/AI 표지에 흰 로봇 장난감, 본문에 "어떤 이름으로 불러드릴까요? 피클" 가짜 앱 화면, 경제/재테크에 만 원권 다발).
// 표지·본문·안전 대체 지시문 모두의 요구사항에 넣는다. 다른 카테고리는 빈 배열이라 예전 지시문 그대로다.
export function categoryImageRules(category: string): string[] {
  if (category === "IT/AI") {
    return [
      "- AI·AI 에이전트를 로봇·안드로이드·로봇 장난감·마스코트 캐릭터·홀로그램·빛나는 뇌·회로판으로 그리지 마. AI는 사람이 손에 든 스마트폰·태블릿과 대화 말풍선 같은 일상 사용 장면으로만 표현한다.",
      "- 휴대폰·태블릿·노트북 화면 속은 글자 없는 추상적인 말풍선·카드·버튼 모양만. 실제 앱 화면처럼 읽히는 문구·버튼 글자·이름·캐릭터 얼굴·로고를 넣지 않고, 특정 서비스(피클·카카오톡 등)의 실제 화면이나 캐릭터를 흉내 내지 않는다.",
      "- 화면을 크게 클로즈업하기보다 화면을 보는 사람·손·생활 공간(거실·식탁·책상·출근길)이 함께 보이게 한다.",
    ];
  }
  if (category === "경제/재테크") {
    return [
      "- 지폐 뭉치·돈다발·금괴·동전 더미·상승 그래프·주식 차트·달러 기호를 그리지 마. 실제 지폐 도안도 넣지 않는다.",
      "- 돈은 통장·가계부·영수증·계산기·글자 없는 카드, 휴대폰으로 숫자를 확인하는 손처럼 차분한 정리 장면으로만 암시한다. 통장·카드·영수증·화면에 읽히는 숫자·은행 이름·로고를 넣지 않는다.",
    ];
  }
  return [];
}

// 블로그 이름표(지시문 첫 줄) — 건강 밖 카테고리에서 '생활건강'이라고 하면 건강 소품이 끼어든다.
function blogKindLabel(category: string): string {
  return category === "IT/AI" ? "한국어 생활 정보 블로그(IT·AI 사용법)" : category === "경제/재테크" ? "한국어 생활 정보 블로그(생활 재테크)" : "한국어 생활건강 블로그";
}

// Azure 이미지 안전 필터 거절 판정. 400 + 문구로 본다(정책 위반 코드 문자열은 배포마다 달라 문구 매칭).
function isSafetyRejection(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /HTTP 400/.test(msg) && /safety system|content_policy|content policy|moderation|rejected/i.test(msg);
}

// 안전 필터에 걸렸을 때 쓰는 중립 프롬프트 — 제목·본문 요약·증상 어휘를 전부 빼고 카테고리 시각 방향과
// 편안한 생활 장면만 남긴다. 소제목은 증상어가 들어 있을 수 있어 "분야" 힌트로만 짧게 언급한다.
export function buildSafeFallbackPrompt(ctx: ImageContext, heading?: string): string {
  const field = ctx.category.split("::").pop() ?? ctx.category;
  return [
    `${blogKindLabel(ctx.category)}에 들어갈 사진형 이미지를 만들어줘.`,
    `분야: ${field}${heading ? ` (소제목 분위기: 일상 속 ${compactPromptText(heading, 40)})` : ""}`,
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    ``,
    ctx.category === "IT/AI"
      ? `장면: 밝은 거실이나 카페에서 스마트폰을 들고 화면을 보는 사람의 손과 상반신 한 컷.`
      : ctx.category === "경제/재테크"
        ? `장면: 정돈된 책상에서 가계부와 계산기를 옆에 두고 휴대폰을 확인하는 손 한 컷.`
        : `장면: 건강한 성인이 집이나 동네에서 편안히 지내는 밝은 일상 한 컷 — 정돈된 식탁을 치우는 손, 따뜻한 차 한 잔,\n창가에서 쉬는 모습, 가벼운 산책 중 하나를 고른다.`,
    ``,
    `요구사항:`,
    ...categoryImageRules(ctx.category),
    `- 실제 촬영한 블로그 사진 느낌, 따뜻하고 정돈된 분위기.`,
    `- 의료 장면, 약, 통증 표현, 신체 부위 클로즈업, 음식 과식 묘사는 넣지 않는다.`,
    `- 글자·로고·워터마크·도표는 절대 넣지 마.`,
    `- 이미지 전체를 자연스러운 사진으로 채우고 빈 단색 여백을 만들지 마.`,
  ].join("\n");
}

// 대표 이미지를 먼저 생성해 편집 화면에 빠르게 보여준 뒤,
// 본문 섹션 이미지는 제한된 동시성으로 생성해 Azure 큐/타임아웃 영향을 줄인다.
// 실패한 이미지는 같은 파이프라인에서 1회 자동 재시도한다.
export async function* generateImagesStreaming(
  ctx: ImageContext,
  sections: ImageSection[]
): AsyncGenerator<ImageSlotResult> {
  const representative = sections.find((s) => s.sectionIndex === -1);
  if (representative) {
    yield await generateOneImageWithRetry(ctx, representative);
  }

  const bodySections = sections.filter((s) => s.sectionIndex !== -1);
  yield* generateConcurrentImages(ctx, bodySections, getBodyImageConcurrency());
}

async function generateOneImageWithRetry(
  ctx: ImageContext,
  section: ImageSection
): Promise<ImageSlotResult> {
  const first = await generateOneImage(ctx, section.sectionIndex, section.heading, section.sectionSummary);
  if (first.status === "done") return first;

  const second = await generateOneImage(ctx, section.sectionIndex, section.heading, section.sectionSummary);
  if (second.status === "done") return second;

  return {
    ...second,
    error: [first.error, second.error]
      .filter(Boolean)
      .join(" / 재시도 실패: "),
  };
}

async function* generateConcurrentImages(
  ctx: ImageContext,
  sections: ImageSection[],
  concurrency: number
): AsyncGenerator<ImageSlotResult> {
  let nextIndex = 0;
  const running = new Set<{ promise: Promise<ImageSlotResult> }>();

  const launch = () => {
    while (running.size < concurrency && nextIndex < sections.length) {
      const section = sections[nextIndex++];
      running.add({ promise: generateOneImageWithRetry(ctx, section) });
    }
  };

  launch();
  while (running.size > 0) {
    const settled = await Promise.race(
      [...running].map(async (task) => ({ task, value: await task.promise }))
    );
    running.delete(settled.task);
    yield settled.value;
    launch();
  }
}

function getBodyImageConcurrency(): number {
  const raw = Number(process.env.BODY_IMAGE_CONCURRENCY ?? "");
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_BODY_IMAGE_CONCURRENCY;
  return Math.max(1, Math.min(MAX_BODY_IMAGE_CONCURRENCY, Math.floor(raw)));
}

function compactPromptText(text: string, maxLength = 360): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/:::.*?\n/g, " ")
    .replace(/^#+\s+/gm, " ")
    .replace(/[>*_`\[\]()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function categoryVisualGuide(category: string): string {
  if (category.includes("몸 건강정보")) {
    return "식탁, 주방, 산책, 운동, 장보기, 건강검진 전후 같은 생활 장면을 활용한다. 인물이 필요하면 주제 맥락에 맞는 성별·연령대로 자연스럽게 등장시킨다. 특정 연령대로 고정하지 않는다.";
  }
  if (category.includes("생활건강 가이드")) {
    return "증상을 과장해 묘사하지 말고, 집에서 관리하거나 병원 상담을 떠올릴 수 있는 차분한 생활 장면으로 표현한다.";
  }
  if (category.includes("마음건강")) {
    return "혼자 생각에 잠긴 사람, 따뜻한 차, 창가, 산책길처럼 감정과 회복감이 느껴지는 장면을 쓴다. 우울하거나 자극적인 표정은 피한다.";
  }
  if (category.includes("꿈 심리")) {
    return "침실, 창가의 새벽빛, 이불, 스탠드 조명처럼 수면과 아침을 떠올리게 하는 차분한 장면을 쓴다. 공포·악몽을 자극적으로 묘사하지 않고, 점술·타로·수정구슬 같은 미신 소재는 절대 넣지 않는다.";
  }
  if (category.includes("부모님 건강")) {
    return "중년 자녀와 노년 부모가 함께 있는 따뜻한 장면(대화, 식사, 산책, 병원 동행, 서류 정리)을 쓴다. 어르신을 무력하거나 안타까운 모습으로 묘사하지 않고 존중감 있게 표현한다.";
  }
  if (category.includes("운동 스트레칭")) {
    return "집 거실이나 방에서 편한 옷차림으로 스트레칭·가벼운 근력 운동을 하는 장면을 쓴다. 자세는 무리 없는 단순한 동작으로, 의자·매트·수건 같은 집 안 도구와 함께. 헬스장 기구나 과한 근육 묘사는 피한다.";
  }
  if (category.includes("건강 식단")) {
    return "집 식탁에 차린 한식 한 상, 반찬 그릇, 손질한 채소, 조리 중인 냄비처럼 집밥을 준비하고 먹는 장면을 쓴다. 음식은 과장 없이 담백하게, 브랜드 포장은 넣지 않는다.";
  }
  if (category.includes("피부 두피")) {
    return "세면대 앞, 화장대, 머리를 감거나 말리는 모습, 손등에 크림을 바르는 손처럼 일상 관리 장면을 쓴다. 피부 트러블·탈모 부위를 확대해 자극적으로 보여 주지 않고, 제품 상표는 넣지 않는다.";
  }
  if (category.includes("노후 준비")) {
    return "식탁이나 책상에서 서류·가계부·계산기·통장을 살펴보는 장면, 부부가 함께 이야기하는 장면처럼 차분하게 계획을 세우는 모습을 쓴다. 지폐 뭉치나 금괴 같은 과장된 돈 이미지는 피한다.";
  }
  if (category === "IT/AI") {
    return "거실·식탁·책상에서 스마트폰·태블릿·노트북 화면을 살펴보거나 손가락으로 누르는 장면을 쓴다. 화면 속 실제 앱 로고·상표·글자는 넣지 않고, 로봇·홀로그램 같은 공상과학 AI 이미지는 피한다.";
  }
  if (category === "경제/재테크") {
    return "식탁이나 책상에서 통장·가계부·영수증·계산기를 정리하거나 휴대폰으로 금리를 비교해 보는 차분한 장면을 쓴다. 은행 상표·숫자는 넣지 않고, 지폐 뭉치·금괴·차트 같은 과장된 돈 이미지는 피한다.";
  }
  if (category.includes("반려동물")) {
    return "집 안이나 산책길에서 강아지·고양이가 보호자와 함께 있는 따뜻한 장면을 쓴다. 동물은 건강하고 편안한 모습으로, 아프거나 다친 모습은 묘사하지 않는다.";
  }
  if (category.includes("리빙")) {
    return "한국 집 안에서 실제로 쓰는 제품, 정리된 공간, 손으로 사용하는 장면처럼 실용적인 생활 사진으로 표현한다.";
  }
  if (category.includes("건강 리뷰")) {
    return "직접 써본 후기처럼 제품이나 서비스가 생활 속에 놓인 자연스러운 장면으로 표현한다.";
  }
  return "한국 블로그 독자가 익숙하게 느낄 만한 자연스러운 생활 장면으로 표현한다.";
}

// 대표 이미지 프롬프트 — 글 주제를 대표하는 깨끗한 사진.
// (제목 텍스트는 코드에서 오버레이로 합성하므로 이미지엔 글자 ❌)
export function buildRepresentativePrompt(ctx: ImageContext): string {
  const summary = compactPromptText(ctx.bodySummary, 320);
  return [
    `${blogKindLabel(ctx.category)}의 대표 이미지(썸네일 배경)로 쓸 후킹 있는 사진형 이미지를 만들어줘.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    summary ? `본문 요약: ${summary}` : "",
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    ``,
    `요구사항:`,
    ...categoryImageRules(ctx.category),
    `- 주제를 한눈에 보여주는 선명한 사진 느낌. 일러스트보다 실제 촬영한 블로그 사진처럼.`,
    `- 너무 평범한 정물컷만 만들지 말고, 손·사람·생활 공간·행동이 들어간 장면을 적절히 활용해 시선을 끌어줘.`,
    `- 의료 공포, 아픈 표정, 과장된 전후 비교, 선정적인 신체 묘사는 피한다.`,
    `- 한국 네이버 블로그 독자가 호감 가질 만한 따뜻하고 정돈된 분위기.`,
    `- 글자·로고·워터마크·도표는 절대 넣지 마. (제목은 따로 합성함)`,
    `- 이미지 전체를 자연스러운 사진으로 채워줘. 하단에 빈 단색 영역이나 자막용 여백을 만들지 마.`,
    `- 과도한 피부 보정, 플라스틱 같은 재질, 광고 스튜디오 조명, 과포화 색상, 완벽한 대칭 구도는 피한다. 실제 생활 도구의 질감과 자연광을 살린다.`,
  ].filter(Boolean).join("\n");
}

// 본문 섹션 이미지 프롬프트 — 글·소제목 맥락에 맞는 자연스러운 사진형 이미지.
export function buildBodyImagePrompt(ctx: ImageContext, heading: string, sectionSummary?: string, sectionIndex = 0): string {
  const summary = compactPromptText(ctx.bodySummary, 260);
  const section = compactPromptText(sectionSummary ?? "", 260);
  return [
    `${blogKindLabel(ctx.category)} 본문에 들어갈 사진형 이미지를 만들어줘.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    `이 이미지가 들어갈 소제목(섹션): ${heading}`,
    section ? `섹션 내용 요약: ${section}` : "",
    summary ? `전체 글 맥락: ${summary}` : "",
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    `이번 장면 구도: ${["대상 물건의 재질과 상태를 보여주는 근접 컷", "도구를 사용하는 과정이 보이는 손과 중간 거리 컷", "대상이 놓인 실제 공간과 동선이 보이는 넓은 컷", "비교 기준이 보이도록 두 대상을 같은 거리에서 촬영한 컷"][Math.abs(sectionIndex) % 4]}. 섹션 내용과 무관한 소품은 추가하지 않는다.`,
    ``,
    `요구사항:`,
    ...categoryImageRules(ctx.category),
    `- 해당 소제목의 핵심 상황을 자연스럽게 보여주는 실제 사진 느낌.`,
    `- 대표 이미지와 똑같은 구도를 반복하지 말고, 섹션마다 다른 장면/거리감/소품을 사용해줘.`,
    `- 손, 사람, 생활 공간, 음식, 제품, 산책 장면 등을 맥락에 맞게 적절히 활용한다.`,
    `- 의료 공포, 고통스러운 표정, 병변 클로즈업, 선정적인 신체 묘사는 피한다.`,
    `- 글자·로고·워터마크·도표는 넣지 마.`,
    `- 밝고 정돈된 분위기, 모바일 블로그 본문에 어울리는 톤.`,
    `- 모든 사진을 차 한 잔·창가·미소 짓는 인물로 대체하지 않는다. 과도한 보정·플라스틱 질감·광고식 대칭을 피하고 사물의 실제 사용감과 자연광을 살린다.`,
  ].filter(Boolean).join("\n");
}

async function saveThumbnailFile(
  draftId: number,
  id: string,
  ext: "png" | "jpg",
  buf: Buffer
): Promise<string> {
  const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const dir = dataPath("thumbnails", String(draftId));
  await fs.mkdir(dir, { recursive: true });
  const fileName = `${safeId}.${ext}`;
  await fs.writeFile(path.join(dir, fileName), buf);
  return `/api/drafts/${draftId}/thumbnails/images/${fileName}`;
}

async function prepareImage(input: Buffer): Promise<Buffer> {
  return sharp(input).rotate().jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
}
