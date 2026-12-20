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
import { fallbackThumbnailCopy, generateThumbnailCopy } from "./thumbnail-copy";
import { draftTrack } from "./content-track-store";
import { currentAccountKeyOrNull } from "./account-context";
import OpenAI from "openai";
import type { ImagesResponse } from "openai/resources/images";
import { imageGatewayClient, redactKey, resolveImageGatewayConfig, type ImageGatewayConfig } from "./image-gateway";
import { dataPath } from "./data-path";
import { formatOf } from "./content-formats";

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
    const infographic = isInfographicCategory(ctx.category);
    // 인포그래픽 표지는 두 줄 제목을 모델이 그림 안에 그린다 — 자막을 먼저 만들어 지시문에 넣고, 위에 덧씌우지 않는다.
    const coverCopy = isRepresentative
      ? await generateThumbnailCopy(ctx.title, ctx.keyword, null, undefined, { track: draftTrack(ctx.draftId) })
      : null;
    const prompt = isRepresentative
      ? buildRepresentativePrompt(ctx, coverCopy ?? undefined)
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
      generated = await generateRawWithFallback(buildSafeFallbackPrompt(ctx, isRepresentative ? undefined : heading, coverCopy ?? undefined));
      if (generated) generated = { ...generated, fallbackFrom: [generated.fallbackFrom, "safety-prompt"].filter(Boolean).join("+") };
    }
    if (!generated) {
      return { sectionIndex, heading, status: "failed", error: "이미지 게이트웨이 설정(FTLLAB_APIM_KEY·FTLLAB_APIM_BASE_URL) 없음 또는 생성 실패" };
    }
    // 파일 형식 정규화. 임의 블러·색상 변경·중복 압축으로 품질을 떨어뜨리지 않는다.
    let processed = await prepareImage(generated.buffer);
    // 대표 이미지는 두 줄 자막(키워드 줄 + 끌리는 줄)을 계정별 디자인으로 합성
    if (isRepresentative && coverCopy && !infographic) {
      // 홈판 갈래 글은 검색어 줄 대신 제목의 상황·결과를 두 줄로 얹는다(thumbnail-copy.ts).
      processed = await applyThumbnailCopyOverlay(processed, coverCopy, thumbnailTheme(currentAccountKeyOrNull()));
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

// ── IT/AI·경제/재테크 — 인포그래픽 일러스트(2026-12-10 사용자 지시) ──────────────────────────────
// 사용자: "IT/AI에 실사 사람 얼굴은 매우 어색하다. 그림에 별도로 글씨를 입력하는 것도 없애라. 첨부한 이미지 같은 느낌이
// 훨씬 낫다." 첨부 5장은 평면 인포그래픽 썸네일(큰 한글 제목·흰 둥근 카드·선 아이콘·번호 원·점선 화살표·만화 캐릭터).
// 사용자 결정(12-10): 대표 이미지는 AI가 제목 글씨까지 그린다(코드 자막 띠 없음), 본문 그림도 같은 일러스트.
// 이 두 카테고리는 사진 지시문(categoryVisualGuide 등)을 쓰지 않고 아래 지시문만 쓴다.
export const INFOGRAPHIC_CATEGORIES: readonly string[] = ["IT/AI", "경제/재테크"];

export function isInfographicCategory(category: string): boolean {
  // 12-13 개편 카테고리 17개도 전부 인포그래픽(사용자: 이미지 스타일까지 카테고리 성격에 맞게 새로).
  return INFOGRAPHIC_CATEGORIES.includes(category) || Boolean(formatOf(category));
}

function topOf(category: string): string {
  return category.split("::")[0];
}

/** 지시문 첫 줄의 분야 이름. */
function infographicField(category: string): string {
  const top = topOf(category);
  const sub = category.includes("::") ? category.split("::")[1] : "";
  if (top === "IT/AI" || top === "IT·AI") return "IT·AI 사용법";
  if (top === "경제/재테크") return "생활 재테크";
  return sub ? `${top.replace("·", " ")} — ${sub}` : top;
}

// 블로그마다 색만 다르게(구성은 같다) — 같은 날 세 블로그 표지가 똑같아 보이지 않게.
function infographicPalette(accountKey: string | null): string {
  if (accountKey === "ai_daily") return "연한 라벤더·흰색 바탕에 진한 남색 글씨, 강조는 보라색, 작은 포인트는 노랑";
  if (accountKey === "moscato21") return "짙은 남색과 밝은 하늘색이 나뉜 바탕에 흰색·남색 글씨, 강조는 민트색, 작은 포인트는 노랑";
  return "따뜻한 크림색 바탕에 진한 갈색·검정 글씨, 강조는 주황색, 작은 포인트는 연두";
}

function infographicSubject(category: string): string[] {
  const top = topOf(category);
  // 실존 인물·구단·방송사를 그림으로 흉내 내면 초상권·상표 문제가 된다 — 연예·스포츠·이슈는 사물·기호·익명 캐릭터로만.
  if (top === "연예·방송") {
    return [
      "- 소재: TV·스마트폰 화면 카드(화면 속은 회색 줄), 클래퍼보드, 마이크, 무대 조명, 별·하트 아이콘, 달력(공개일), 인물 관계를 잇는 점선 카드(얼굴 대신 빈 원 아이콘).",
      "- 실제 연예인·배우·출연자의 얼굴·머리 모양·옷차림을 닮게 그리지 않는다. 사람이 필요하면 특징 없는 익명 만화 캐릭터(뒷모습·옆모습) 한두 명만. 방송사·OTT 로고와 포스터를 흉내 내지 않는다.",
    ];
  }
  if (top === "스포츠") {
    return [
      "- 소재: 야구공·배트·글러브 또는 축구공·골대, 경기장 실루엣, 숫자 없는 점수판, 계약서·사인 펜, 화살표로 잇는 이적 흐름, 트로피·메달 아이콘.",
      "- 실제 선수 얼굴·등번호·이름, 실제 구단 로고·엠블럼·유니폼 색 조합을 그리지 않는다. 사람은 특징 없는 익명 만화 선수(뒷모습·실루엣)만.",
    ];
  }
  if (top === "이슈·뉴스") {
    return category.endsWith("정부지원금")
      ? [
          "- 소재: 신청서·서류 카드, 통장, 달력(신청 기간), 계산기, 체크 표시, 휴대폰으로 조회하는 손, 동전 몇 개.",
          "- 정부·기관 로고와 실제 사이트 화면을 흉내 내지 않는다. 돈다발·금괴는 그리지 않는다.",
        ]
      : [
          "- 소재: 신문·뉴스 카드(글자 대신 회색 줄), 날짜가 이어지는 타임라인, 말풍선 두 개(서로 다른 입장), 돋보기, 달력, 물음표·느낌표 아이콘.",
          "- 실제 정치인·사건 관련 인물의 얼굴, 정당 상징·색, 국기, 시위·사고 현장, 피·무기·시신을 그리지 않는다. 한쪽 입장을 띄우는 상징을 쓰지 않는다.",
        ];
  }
  if (top === "자기계발") {
    return [
      "- 소재: 책·노트·연필, 달력(시험 일정), 체크리스트 카드, 노트북, 작은 화분, 계단·상승 화살표, 저금통(부업).",
      "- 실제 시험 기관·플랫폼 로고를 흉내 내지 않는다. 돈다발·고급차처럼 수익을 과장하는 그림은 그리지 않는다.",
    ];
  }
  if (top === "경제·재테크" && /코인|주식/.test(category)) {
    return [
      "- 소재: 글자 없는 둥근 금색 동전, 막대·꺾은선 모양의 흐름(숫자 없음), 휴대폰 시세 화면 카드(회색 줄), 돋보기, 달력, 저울(위험과 기회).",
      "- 실제 코인·거래소·증권사 로고, 특정 종목 이름, 돈다발·로켓·달처럼 급등을 부추기는 그림은 그리지 않는다.",
    ];
  }
  return top === "IT/AI" || top === "IT·AI"
    ? [
        "- 소재: 스마트폰·노트북 화면 카드, 채팅 말풍선, 설정 스위치, 체크 표시, 돋보기, 전구, 톱니바퀴, 시계 같은 선 아이콘.",
        "- AI·AI 에이전트는 둥근 말풍선 아이콘이나 작고 귀여운 평면 로봇 아이콘으로 나타낸다(장면의 보조 요소로만, 크게 그리지 않는다).",
      ]
    : [
        "- 소재: 가계부·영수증·통장·카드 모양의 흰 카드, 계산기, 달력, 저금통, 동전 몇 개, 돋보기, 체크 표시 같은 선 아이콘. 비교는 길이가 다른 막대나 도넛 모양으로만.",
        "- 돈다발·금괴·실제 지폐 도안·주식 캔들 차트·달러 기호처럼 투자·큰돈을 떠올리게 하는 그림은 그리지 않는다.",
      ];
}

// 글씨 규칙 — 정해 준 문구만, 한 글자도 바꾸지 않고. 나머지 내용은 글자 대신 회색 줄·막대·아이콘으로.
function infographicTextRules(quoted: string[]): string[] {
  return quoted.length
    ? [
        `- 그림 안에 넣는 글자는 위에 따옴표로 준 한글 문구${quoted.length > 1 ? "들" : ""}뿐이다. 맞춤법·띄어쓰기·문장부호를 한 글자도 바꾸지 말고 정확히 쓴다. 굵고 둥근 고딕체, 크고 또렷하게.`,
        "- 그 밖의 글자·영어·숫자 문구·가짜 메뉴 글씨는 넣지 않는다. 화면 카드와 표 안의 내용은 글자 대신 회색 줄·짧은 막대·아이콘으로 표현한다. 단계 번호(1·2·3)가 든 동그라미만 예외로 쓸 수 있다.",
      ]
    : ["- 그림에 글자를 넣지 않는다. 화면 카드와 표 안의 내용은 회색 줄·짧은 막대·아이콘으로만 표현한다. 단계 번호(1·2·3)가 든 동그라미만 쓸 수 있다."];
}

const INFOGRAPHIC_COMMON = [
  "- 스타일: 깔끔한 평면 벡터 인포그래픽 일러스트. 흰 둥근 카드와 옅은 그림자, 얇은 선 아이콘, 번호 동그라미, 점선 화살표, 손글씨풍 밑줄·반짝이 같은 작은 장식.",
  "- 사람이 필요하면 단순한 평면 만화 캐릭터(둥근 얼굴, 점 같은 눈, 단순한 머리 모양)로만 그린다. 실사 사람·사진·3D 실사 얼굴·사진 합성은 절대 넣지 않는다.",
  "- 실제 서비스·회사 로고와 이름(피클·ChatGPT·Claude·카카오톡·은행·카드사 등), 실제 앱 화면 복제, 워터마크·서명·블로그 이름은 넣지 않는다. 앱 아이콘은 단순한 기호가 든 둥근 사각형으로만.",
  "- 정사각형 화면을 꽉 채우고, 요소는 주인공 하나와 보조 요소 두세 개로 정돈해 모바일에서 한눈에 보이게 한다.",
];

/** 대표 이미지 — 큰 두 줄 제목(AI가 그림) + 아래 일러스트. copy는 thumbnail-copy.ts의 두 줄. */
// 표지 문구를 줄이다 '조건과'처럼 뒤를 잇는 조사에서 끊기면 그대로 그려진다(12-13 국민취업지원제도 표지) — 떼어 낸다.
// 세 글자 이상 낱말 끝의 과·와·및·의·을·를·에·로만 뗀다('결과'·'사과' 같은 두 글자 낱말은 그대로).
export function trimDanglingParticle(line: string): string {
  const words = line.trim().split(/\s+/);
  const last = words[words.length - 1] ?? "";
  if ([...last].length >= 3 && /(?:과|와|및|의|을|를|에|로)$/.test(last)) words[words.length - 1] = last.slice(0, -1);
  return words.join(" ");
}

export function buildInfographicCoverPrompt(ctx: ImageContext, copy: { lines: readonly string[]; accent: string }, accountKey: string | null = currentAccountKeyOrNull()): string {
  const [first = "", second = ""] = copy.lines.map((line) => trimDanglingParticle(line));
  const lines = [first, second].filter(Boolean);
  const accent = copy.accent.trim();
  return [
    `한국어 블로그의 대표 썸네일로 쓸 정사각형 인포그래픽 일러스트를 만들어줘. 분야: ${infographicField(ctx.category)}.`,
    `글 주제(그림 내용 참고용, 이 문장은 그림에 쓰지 않는다): ${ctx.title}`,
    ctx.bodySummary ? `본문 요약(참고용): ${compactPromptText(ctx.bodySummary, 260)}` : "",
    ``,
    `구성:`,
    `- 위쪽 절반: 왼쪽 정렬의 아주 큰 제목 ${lines.length}줄 — ${lines.map((line) => `"${line}"`).join(" / ")}.${accent && lines.some((line) => line.includes(accent)) ? ` 그중 "${accent}"만 강조색으로 칠하고 나머지는 진한 색.` : " 둘째 줄을 강조색으로."}`,
    `- 아래쪽 절반: 본문의 질문을 보여 주는 구체적 장면 하나. 비교라면 두 대상을 좌우로, 절차라면 시작과 결과를 한 화살표로, 일정이라면 달력과 해당 사물을 중심으로 배치한다. 회색 빈 카드나 아이콘만 나열하지 않는다.`,
    `- 색: ${infographicPalette(accountKey)}.`,
    ``,
    `요구사항:`,
    ...infographicSubject(ctx.category),
    ...INFOGRAPHIC_COMMON,
    ...infographicTextRules(lines),
  ].filter(Boolean).join("\n");
}

// 본문 그림 제목은 짧을 때만 넣는다 — 긴 한글일수록 글자가 틀리게 그려진다.
const BODY_LABEL_MAX = 14;

function bodyLabel(heading: string): string {
  const label = heading.replace(/^\s*(?:\d+[.)]|[①-⑳])\s*/, "").replace(/[*_`#]/g, "").replace(/\s+/g, " ").trim();
  return [...label.replace(/\s/g, "")].length <= BODY_LABEL_MAX ? label : "";
}

/** 본문 그림 — 소제목 내용을 단계·비교·체크리스트 그림으로. */
export function buildInfographicBodyPrompt(ctx: ImageContext, heading: string, sectionSummary?: string, sectionIndex = 0, accountKey: string | null = currentAccountKeyOrNull()): string {
  const label = bodyLabel(heading);
  const section = compactPromptText(sectionSummary ?? "", 260);
  const layouts = [
    "왼쪽에서 오른쪽으로 이어지는 3단계 흐름(번호 동그라미 + 아이콘 카드 + 점선 화살표)",
    "가운데 큰 화면 카드 하나와 그 둘레의 체크 표시 아이콘들",
    "두 카드를 나란히 두고 비교하는 구성(왼쪽 X 표시, 오른쪽 체크 표시)",
    "체크리스트 메모장 카드와 옆의 만화 캐릭터 한 명",
  ];
  return [
    `한국어 블로그 본문에 들어갈 정사각형 인포그래픽 일러스트를 만들어줘. 분야: ${infographicField(ctx.category)}.`,
    `글 주제(참고용, 그림에 쓰지 않는다): ${ctx.title}`,
    `이 그림이 들어갈 소제목(참고용): ${heading}`,
    section ? `소제목 내용 요약(참고용): ${section}` : "",
    ``,
    `구성: ${layouts[Math.abs(sectionIndex) % layouts.length]}.${label ? ` 맨 위에 작은 제목 "${label}"을 둔다.` : ""}`,
    `색: ${infographicPalette(accountKey)}.`,
    ``,
    `요구사항:`,
    `- 소제목 내용을 한눈에 보여 주는 그림. 대표 썸네일처럼 큰 제목을 넣지 않는다.`,
    ...infographicSubject(ctx.category),
    ...INFOGRAPHIC_COMMON,
    ...infographicTextRules(label ? [label] : []),
  ].filter(Boolean).join("\n");
}

// 블로그 이름표(지시문 첫 줄).
function blogKindLabel(): string {
  return "한국어 생활건강 블로그";
}

// Azure 이미지 안전 필터 거절 판정. 400 + 문구로 본다(정책 위반 코드 문자열은 배포마다 달라 문구 매칭).
function isSafetyRejection(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /HTTP 400/.test(msg) && /safety system|content_policy|content policy|moderation|rejected/i.test(msg);
}

// 안전 필터에 걸렸을 때 쓰는 중립 프롬프트 — 제목·본문 요약·증상 어휘를 전부 빼고 카테고리 시각 방향과
// 편안한 생활 장면만 남긴다. 소제목은 증상어가 들어 있을 수 있어 "분야" 힌트로만 짧게 언급한다.
export function buildSafeFallbackPrompt(ctx: ImageContext, heading?: string, copy?: { lines: readonly string[]; accent: string }): string {
  // 인포그래픽 카테고리는 제목·요약을 뺀 같은 일러스트 지시문으로(대표 이미지는 두 줄 제목만 남긴다).
  if (isInfographicCategory(ctx.category)) {
    const neutral = { ...ctx, title: infographicField(ctx.category), bodySummary: "" };
    return heading === undefined && copy ? buildInfographicCoverPrompt(neutral, copy) : buildInfographicBodyPrompt(neutral, heading ?? "");
  }
  const field = ctx.category.split("::").pop() ?? ctx.category;
  return [
    `${blogKindLabel()}에 들어갈 사진형 이미지를 만들어줘.`,
    `분야: ${field}${heading ? ` (소제목 분위기: 일상 속 ${compactPromptText(heading, 40)})` : ""}`,
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    ``,
    `장면: 건강한 성인이 집이나 동네에서 편안히 지내는 밝은 일상 한 컷 — 정돈된 식탁을 치우는 손, 따뜻한 차 한 잔,\n창가에서 쉬는 모습, 가벼운 산책 중 하나를 고른다.`,
    ``,
    `요구사항:`,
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
export function buildRepresentativePrompt(ctx: ImageContext, copy?: { lines: readonly string[]; accent: string }): string {
  if (isInfographicCategory(ctx.category)) return buildInfographicCoverPrompt(ctx, copy ?? fallbackThumbnailCopy(ctx.title, ctx.keyword));
  const summary = compactPromptText(ctx.bodySummary, 320);
  return [
    `${blogKindLabel()}의 대표 이미지(썸네일 배경)로 쓸 후킹 있는 사진형 이미지를 만들어줘.`,
    `글 주제: ${ctx.title}`,
    `카테고리: ${ctx.category}`,
    summary ? `본문 요약: ${summary}` : "",
    ``,
    `시각 방향: ${categoryVisualGuide(ctx.category)}`,
    ``,
    `요구사항:`,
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
  if (isInfographicCategory(ctx.category)) return buildInfographicBodyPrompt(ctx, heading, sectionSummary, sectionIndex);
  const summary = compactPromptText(ctx.bodySummary, 260);
  const section = compactPromptText(sectionSummary ?? "", 260);
  return [
    `${blogKindLabel()} 본문에 들어갈 사진형 이미지를 만들어줘.`,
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
  await fs.writeFile(path.join(/* turbopackIgnore: true */ dir, fileName), buf);
  return `/api/drafts/${draftId}/thumbnails/images/${fileName}`;
}

async function prepareImage(input: Buffer): Promise<Buffer> {
  return sharp(input).rotate().jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
}
