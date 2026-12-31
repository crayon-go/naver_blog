// 마크다운 → HTML 변환기. 네이버 스마트에디터 ONE에 paste 용도.
//
// SE3 paste 동작 특성에 맞춰 다음 보정을 한다:
//   - SE3는 paste된 <p> 사이의 시각적 간격을 압축한다 → 단락 사이에 <p><br></p> 삽입.
//   - SE3는 <pre> 안 \n을 무시한다 → 코드블록은 <br>로 줄바꿈.
//   - SE3는 paste된 <h2>/<h3>를 항상 자체 헤더 컴포넌트로 변환하지 않는다 →
//     inline style로 폰트/마진/볼드를 직접 박아 시각적으로 구분.
//   - GFM task list (- [ ]) 는 SE3가 그대로 텍스트 출력 → ☐/☑ 문자로 사전 변환.

import { greeting } from "./blog-identity";

// 코드블록 — 비개발자 독자 친화 라이트 박스 (검은 배경 ❌, 테크 상위 글 톤).
const PRE_STYLE =
  "background:#f8fafc;color:#0f172a;padding:16px 18px;border-radius:8px;border:1px solid #e2e8f0;overflow-x:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:14px;line-height:1.6;margin:16px 0;white-space:pre-wrap;";
const PRE_CODE_STYLE =
  "color:inherit;background:transparent;padding:0;font-size:inherit;white-space:pre-wrap;";
// 인라인 코드 — 핑크 톤 너무 튀어서 어두운 톤으로.
const INLINE_CODE_STYLE =
  "background:#eef2ff;color:#0f172a;padding:2px 6px;border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:0.9em;";

// 인용 블록(글머리 요약) — 부드러운 회색 배경 + 좌측 강조 띠
const BLOCKQUOTE_STYLE =
  "border-left:4px solid #6366f1;background:#f8fafc;padding:14px 18px;margin:18px 0;border-radius:0 6px 6px 0;color:#334155;line-height:1.75;";

// 풀쿼트(본문 중간 핵심 문장 강조) — 글머리 요약과 구분되는 가운데 강조 스타일.
// 글 벽이 이어지지 않게 시각적 호흡을 준다. 위아래 가는 구분선 + 가운데 정렬 + 큰 따옴표 느낌.
const PULLQUOTE_STYLE =
  "margin:30px auto;padding:18px 16px;border-top:2px solid #2f8f5b;border-bottom:2px solid #2f8f5b;text-align:center;color:#1f2937;font-size:17px;font-weight:600;line-height:1.7;max-width:90%;";

// 헤더 — SE3가 paste 시 inline style을 보존하므로 직접 박는다.
// 벤치마크 상위 건강 블로그는 H2를 "인용 박스 소제목"으로 쓴다(좌측 강조 띠 + 옅은 배경).
// H1은 거의 안 쓰지만 들어오면 큰 제목으로.
const H1_STYLE =
  "font-size:26px;font-weight:800;line-height:1.3;margin:40px 0 16px;color:#0f172a;";
// H2 = 인용 박스형 소제목. wrapper div에 박스 스타일, 안쪽 텍스트는 굵게.
const H2_BOX_STYLE =
  "background:#f5f7fa;border-left:5px solid #2f8f5b;border-radius:0 10px 10px 0;padding:14px 18px;margin:36px 0 16px;";
const H2_TEXT_STYLE =
  "font-size:20px;font-weight:800;line-height:1.4;color:#1f2937;margin:0;";
// H3 = 가벼운 소제목(좌측 띠만).
const H3_STYLE =
  "font-size:18px;font-weight:700;line-height:1.4;margin:26px 0 10px;padding-left:12px;border-left:4px solid #9ca3af;color:#1e293b;";

// 단락 — 줄간격/마진. SE3에서 <p> 사이 간격이 좁아 보이는 문제를 보정.
// line-height 1.9로 상향, 마진 16px (사용자 피드백: 엔터 더 많이).
// 가운데 정렬 — 벤치마크 상위 건강 블로그가 본문을 가운데 정렬한다.
const P_STYLE = "margin:0 0 16px;line-height:1.9;color:#1f2937;text-align:center;";
// 개편 형식(content-formats.ts, 2026-12) — 왼쪽 정렬 문단형. 상위 글 153편 실측: 가운데 정렬 거의 없음, 줄 30~50자,
// 강제 줄바꿈 없음. 문단 안 문장은 이어 쓰고(<br> 없음) 문단 사이에만 빈 줄.
const P_NEWS_STYLE = "margin:0 0 16px;line-height:1.85;color:#1f2937;text-align:left;";
const H2_NEWS_BOX_STYLE = "border-left:4px solid #334155;padding:4px 0 4px 14px;margin:34px 0 14px;";
const H2_NEWS_TEXT_STYLE = "font-size:20px;font-weight:800;line-height:1.4;color:#0f172a;margin:0;";
const BLOCKQUOTE_NEWS_STYLE =
  "border-left:4px solid #475569;background:#f8fafc;padding:14px 18px;margin:18px 0;color:#1e293b;line-height:1.8;text-align:left;";
const HR_NEWS_HTML = '<hr style="border:0;border-top:1px solid #e2e8f0;margin:28px 0;">';

export type MarkdownLayout = "classic" | "news";

// 단락 사이 시각적 공백을 강제하기 위한 spacer. 두 칸짜리(약 2배 줄높이)로 가독성 ↑.
const SPACER_HTML = '<p style="margin:0;line-height:1.6;">&nbsp;</p>';
// 빈 줄 하나(에디터에 빈 문단으로 남는다).
export const BLANK_LINE_HTML = SPACER_HTML;

/**
 * 글머리(첫 이미지 앞 후킹 문장) — 본문 문단보다 크고 굵게(2026-11-05 사용자 결정: 19px·굵게).
 * SE3는 문단 style의 font-size:19px를 se-fs19로, <b>를 굵게로 받는다(실측). 다른 문단은 그대로.
 */
export function hookToHtml(md: string): string {
  return mdToHtml(md).split(`<p style="${P_STYLE}">`).map((part, i) => {
    if (i === 0) return part;
    const end = part.indexOf("</p>");
    return `<p style="${P_STYLE}font-size:19px;"><b style="font-weight:bold;">${part.slice(0, end)}</b>${part.slice(end)}`;
  }).join("");
}

// 컬러 콜아웃 (tip / warn / info) — 본문 중간 짧은 강조 박스
type CalloutKind = "tip" | "warn" | "info";
const CALLOUT_THEMES: Record<
  CalloutKind,
  { bg: string; border: string; iconColor: string; icon: string; label: string }
> = {
  tip: {
    bg: "#ecfdf5",
    border: "#10b981",
    iconColor: "#047857",
    icon: "💡",
    label: "TIP",
  },
  warn: {
    bg: "#fff7ed",
    border: "#f97316",
    iconColor: "#c2410c",
    icon: "⚠",
    label: "주의",
  },
  info: {
    bg: "#eff6ff",
    border: "#3b82f6",
    iconColor: "#1d4ed8",
    icon: "ℹ",
    label: "정보",
  },
};

// 표 — 헤더 강조 + 줄무늬
const TABLE_STYLE =
  "border-collapse:collapse;width:100%;margin:18px 0;font-size:14px;line-height:1.5;";
const THEAD_STYLE = "background:#f1f5f9;";
const TH_STYLE =
  "border:1px solid #e2e8f0;padding:10px 12px;text-align:left;font-weight:600;color:#0f172a;";
const TD_STYLE = "border:1px solid #e2e8f0;padding:10px 12px;color:#1e293b;vertical-align:top;";
const TR_EVEN_STYLE = "background:#fafbfc;";

// 네이버 모바일 가독성을 위해 한 단락을 짧은 줄로 쪼갠다.
// 벤치마크 상위 건강 블로그는 "한 문장 = 한 줄(평균 13자)" 구조라, 한 줄을 13~18자로 짧게 유지한다.
// 1) 문장 종결(다./요./죠./…?/…! 등) 뒤에서 끊는다.
// 2) 문장이 길면 쉼표·가운뎃점에서 한 번 더 끊는다.
// 3) 그래도 길면 어절(띄어쓰기) 단위로 목표 길이에 맞춰 줄을 묶는다.
const NAVER_TARGET = 16; // 한 줄 목표 길이(자). 이 길이를 넘기기 직전까지 어절을 묶는다.
const NAVER_SOFT_MAX = 20; // 한 줄 상한(자). 이보다 길면 어절 단위로 추가 분할.
const NAVER_HARD_MIN = 6; // 너무 짧은 토막은 앞 줄에 도로 붙인다.

// 한 조각을 어절 단위로 묶어 한 줄이 NAVER_TARGET을 넘기 직전까지 채운다.
function packWords(piece: string): string[] {
  const words = piece.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return [piece];
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if ((cur + " " + w).length <= NAVER_TARGET) {
      cur += " " + w;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function splitForNaver(input: string): string[] {
  // 링크(마크다운 [글자](주소)·맨 주소)는 쪼개지 않는다 — 주소 안의 '.'에서 줄이 바뀌면 링크가 깨진다(2026-12-07 피클 초대 링크).
  // 자리표시(공백·마침표 없음)로 바꿔 나눈 뒤 되돌린다.
  const links: string[] = [];
  const text = input.replace(/\[[^\]]+\]\([^)\s]+\)|https?:\/\/[^\s<>"')\]]+/g, (link) => {
    links.push(link);
    return `\u0000${links.length - 1}\u0000`;
  });
  const restore = (piece: string) => piece.replace(/\u0000(\d+)\u0000/g, (_, i: string) => links[Number(i)]);
  return splitSentencesForNaver(text).map(restore);
}

function splitSentencesForNaver(text: string): string[] {
  // 1) 문장 단위 분할 — 종결부호/한국어 종결어미 뒤 공백에서 자른다.
  //    닫는 따옴표/괄호까지 포함해서 끊는다.
  const sentences: string[] = [];
  //    숫자 사이 마침표(1.5배, 0.8mg)는 소수점이라 문장 끝으로 보지 않는다.
  const re = /(?:[^.!?。…]|(?<=\d)\.(?=\d))*(?:[.!?。…]+["'”’)\]】」』]*|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const s = m[0].trim();
    if (s) sentences.push(s);
    if (re.lastIndex >= text.length) break;
  }
  if (sentences.length === 0) sentences.push(text.trim());

  // 2) 쉼표·가운뎃점에서 1차 분할 → 3) 그래도 길면 어절 단위로 묶기.
  const pieces: string[] = [];
  for (const sent of sentences) {
    // 쉼표/가운뎃점 뒤에서 분할(의미 단위 보존).
    const clauses = sent
      .split(/(?<=[,·])\s+/)
      .map((x) => x.trim())
      .filter(Boolean);
    for (const clause of clauses.length ? clauses : [sent]) {
      if (clause.length <= NAVER_SOFT_MAX) {
        pieces.push(clause);
      } else {
        // 길면 어절 단위로 목표 길이에 맞춰 묶는다.
        pieces.push(...packWords(clause));
      }
    }
  }

  // 4) 너무 짧은 토막은 앞 줄에 합쳐 자연스럽게.
  const merged: string[] = [];
  for (const p of pieces) {
    if (
      merged.length > 0 &&
      p.length < NAVER_HARD_MIN &&
      merged[merged.length - 1].length + p.length <= NAVER_SOFT_MAX
    ) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${p}`;
    } else {
      merged.push(p);
    }
  }
  return merged;
}

// 본문에서 H2(##) 소제목을 순서대로 추출. (본문 이미지 섹션 매칭용)
// "## 마무리"처럼 맺음말 성격의 소제목은 isClosing=true로 표시.
export interface BodyHeading {
  sectionIndex: number; // 0-based, 등장 순서
  heading: string;
  isClosing: boolean;
}

const CLOSING_HEADING_RE = /^(마무리|정리|끝으로|글을 마치며|마치며)$/;

export function extractBodyHeadings(md: string): BodyHeading[] {
  const out: BodyHeading[] = [];
  let idx = 0;
  for (const line of md.split("\n")) {
    const m = line.match(/^##\s+(.+)$/); // H2만 (H3 ### 제외)
    if (m && !line.startsWith("###")) {
      const heading = m[1].trim();
      out.push({
        sectionIndex: idx,
        heading,
        isClosing: false,
      });
      idx++;
    }
  }
  if (out.length > 0) out[out.length - 1].isClosing = CLOSING_HEADING_RE.test(out[out.length - 1].heading);
  return out;
}

// 쇼핑 상품 카드 2개가 들어갈 소제목. 그 자리는 상품 사진이 그림 역할을 하므로 AI 이미지를 만들지도 넣지도 않는다
// (2026-10-27 사용자 결정 — 상품 카드와 AI 사진이 연달아 붙어 글이 어수선했고, 쓰지 않을 이미지에 돈을 들이지 않는다).
// 이미지 생성(초안 직후)과 상품 고르기(발행 직전)가 같은 자리를 얻도록 본문만 보고 정한다: 구매 단서
// (준비물·도구·고를 때…)가 많은 소제목 우선, 없으면 본문 1/3·2/3 지점.
const PRODUCT_CUE_RE = /있으면 편한|편한 물건|고를 때|고르는|고르기|준비물|도구|용품|챙겨|마련|구비|사 두|살 때|제품/g;

export function productSectionIndexes(md: string): number[] {
  const bodyIdx = extractBodyHeadings(md).filter((heading) => !heading.isClosing).map((heading) => heading.sectionIndex);
  if (bodyIdx.length <= 2) return bodyIdx;
  const texts = new Map(splitBodyByHeadings(md).map((block) => [block.sectionIndex, block.md]));
  const score = (sectionIndex: number) => {
    const [heading = "", ...rest] = (texts.get(sectionIndex) ?? "").split("\n");
    return (heading.match(PRODUCT_CUE_RE)?.length ?? 0) * 2 + (rest.join("\n").match(PRODUCT_CUE_RE)?.length ?? 0);
  };
  const cued = bodyIdx.map((sectionIndex) => ({ sectionIndex, score: score(sectionIndex) }))
    .filter((section) => section.score > 0)
    .sort((a, b) => b.score - a.score || a.sectionIndex - b.sectionIndex)
    .map((section) => section.sectionIndex);
  const defaults = [bodyIdx[Math.floor(bodyIdx.length / 3)], bodyIdx[Math.floor((2 * bodyIdx.length) / 3)]];
  const picked: number[] = [];
  for (const sectionIndex of [...cued, ...defaults, ...bodyIdx]) {
    if (picked.length >= 2) break;
    if (!picked.includes(sectionIndex)) picked.push(sectionIndex);
  }
  return picked.sort((a, b) => a - b);
}

// 상품 자리를 두지 않는 글(홈판 갈래 — content-track.ts)은 productSlots:false로 부른다. 기본은 상품 자리 있음.
export interface ProductSlotOptions {
  productSlots?: boolean;
  // 코드로 그린 체크리스트 카드를 쓰는지 — false면 그 소제목도 AI 그림 대상이다(IT/AI·경제/재테크, 12-11 사용자 지시).
  checklistCard?: boolean;
  // false면 AI 본문 그림을 만들지 않는다(개편 형식 글 — 표지만 AI, 본문은 정보 카드, 12-19).
  bodyAiImages?: boolean;
}

/** 마무리 직전 체크리스트 — 마지막 비마무리 섹션 끝의 연속 목록(3~6항목). 상품 자리면 카드를 겹치지 않게 null. */
export function checklistSection(md: string, options: ProductSlotOptions = {}): { sectionIndex: number; items: string[] } | null {
  if (options.checklistCard === false) return null;
  const body = extractBodyHeadings(md).filter((heading) => !heading.isClosing);
  const last = body[body.length - 1];
  if (!last || (options.productSlots !== false && productSectionIndexes(md).includes(last.sectionIndex))) return null;
  const block = splitBodyByHeadings(md).find((item) => item.sectionIndex === last.sectionIndex);
  const lines = (block?.md ?? "").split("\n").map((line) => line.trim());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const items: string[] = [];
  for (let index = lines.length - 1; index >= 0; index--) {
    const match = lines[index].match(/^(?:[-*]|\d+[.)])\s+(?:\[[ xX]\]\s*)?(.+)$/);
    if (!match) break;
    items.unshift(match[1].replace(/\*\*/g, "").trim());
  }
  return items.length >= 3 && items.length <= 6 ? { sectionIndex: last.sectionIndex, items } : null;
}

/** 글 한 편의 AI 본문 사진 상한 — 12-31 사용자 결정 "본문사진은 2~3으로"(표지·체크리스트 카드는 별도). */
export const MAX_BODY_IMAGES = 3;

/** AI 본문 이미지를 만들 소제목 — 마무리·상품 카드 자리·체크리스트 카드 자리(코드로 그린 요약 카드가 대신)를 뺀 나머지. */
export function bodyImageHeadings(md: string, options: ProductSlotOptions = {}): BodyHeading[] {
  if (options.bodyAiImages === false) return [];
  const products = new Set(options.productSlots === false ? [] : productSectionIndexes(md));
  const checklist = checklistSection(md, options)?.sectionIndex;
  const open = extractBodyHeadings(md).filter((heading) =>
    !heading.isClosing && !products.has(heading.sectionIndex) && heading.sectionIndex !== checklist);
  if (open.length <= MAX_BODY_IMAGES) return open;
  // 처음과 끝을 포함해 고르게 — 사진 없는 소제목이 한쪽에 몰리지 않게.
  return Array.from({ length: MAX_BODY_IMAGES }, (_, i) => open[Math.round((i * (open.length - 1)) / (MAX_BODY_IMAGES - 1))]);
}

// 본문을 H2 소제목 경계로 분할. 각 블록은 "소제목 + 그 아래 본문"을 포함.
// 첫 H2 앞의 도입부(인사·요약)는 sectionIndex = -1인 intro 블록으로.
// 발행 시 블록별로 paste + 이미지 삽입에 사용.
export interface BodyBlock {
  sectionIndex: number; // -1 = intro(첫 소제목 이전), 0.. = N번째 H2 섹션
  heading: string | null;
  md: string; // 이 블록의 마크다운 (소제목 줄 포함)
}

export function splitBodyByHeadings(md: string): BodyBlock[] {
  const lines = md.split("\n");
  const blocks: BodyBlock[] = [];
  let current: BodyBlock = { sectionIndex: -1, heading: null, md: "" };
  let buf: string[] = [];
  let idx = 0;

  const flush = () => {
    current.md = buf.join("\n").trim();
    if (current.md || current.sectionIndex >= 0) blocks.push(current);
    buf = [];
  };

  for (const line of lines) {
    const m = line.match(/^##\s+(.+)$/);
    if (m && !line.startsWith("###")) {
      flush();
      current = { sectionIndex: idx, heading: m[1].trim(), md: "" };
      idx++;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

export function normalizeGeneratedMarkdown(md: string): string {
  return limitExampleMarkers(removeDuplicatePullQuotes(
    normalizeBoldMarkers(removeLeadingSummaryBlockquote(md))
  )).trim();
}

// '예를 들어'가 글마다 2~3번씩 반복돼 양산 티가 났다(10-27 이후 56건 중 55건이 2회 이상).
// 첫 번째만 남기고 뒤의 것은 표지만 지운다 — "예를 들어 퇴근 직전…" → "퇴근 직전…".
export function limitExampleMarkers(md: string, keep = 1): string {
  let seen = 0;
  return md.replace(/(^|[\s(])예를 들(어|면)[,\s]\s*/gm, (whole, lead: string) => {
    seen += 1;
    return seen <= keep ? whole : lead;
  });
}

function removeLeadingSummaryBlockquote(md: string): string {
  const lines = md.split("\n");
  const greetingHead = greeting().split("\n").map((line) => line.trim()).find(Boolean) ?? "";
  const greetingIdx = greetingHead ? lines.findIndex((line) => line.trim() === greetingHead) : -1;
  if (greetingIdx <= 0) return md;

  const before = lines.slice(0, greetingIdx);
  const onlySummary = before.every((line) => {
    const t = line.trim();
    return !t || t.startsWith(">");
  });
  return onlySummary ? lines.slice(greetingIdx).join("\n") : md;
}

function normalizeBoldMarkers(md: string): string {
  return md.replace(/\*\*\s*([^*\n]*?\S)\s*\*\*/g, "**$1**");
}

function removeDuplicatePullQuotes(md: string): string {
  const lines = md.split("\n");
  const outside: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === ":::quote") {
      i++;
      while (i < lines.length && lines[i].trim() !== ":::") i++;
      continue;
    }
    outside.push(lines[i]);
  }
  const outsideText = normalizeSentence(outside.join(" "));

  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== ":::quote") {
      out.push(lines[i]);
      continue;
    }

    const quoteLines: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== ":::") {
      quoteLines.push(lines[j]);
      j++;
    }
    const quoteText = normalizeSentence(quoteLines.join(" "));
    if (quoteText && outsideText.includes(quoteText)) {
      i = j;
      continue;
    }
    out.push(lines[i], ...quoteLines);
    if (j < lines.length) out.push(lines[j]);
    i = j;
  }
  return out.join("\n");
}

function normalizeSentence(s: string): string {
  return s
    .replace(/[\s\u00a0]+/g, "")
    .replace(/[.,!?~…"'“”‘’()\[\]{}]/g, "")
    .trim();
}

export function mdToHtml(md: string, options: { layout?: MarkdownLayout } = {}): string {
  const news = options.layout === "news";
  const lines = md.split("\n");
  const out: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeBuf: string[] = [];
  // 일반 ::: 펜스. type은 "diagram"|"tip"|"warn"|"info"|"stat"|"compare"|"keypoint"
  let inFence = false;
  let fenceType: string = "";
  let fenceVariant: string = "";
  let fenceBuf: string[] = [];
  let listType: "ul" | "ol" | null = null;
  let paraBuf: string[] = [];

  function flushFence() {
    out.push(renderFence(fenceType, fenceVariant, fenceBuf));
    out.push(SPACER_HTML);
    inFence = false;
    fenceType = "";
    fenceVariant = "";
    fenceBuf = [];
  }

  function flushPara() {
    if (paraBuf.length === 0) return;
    const merged = paraBuf.join(" ").trim();
    if (merged && news) {
      const chunks: string[] = [];
      // 링크·강조가 걸린 문장은 마크다운을 보존한다. 소수점·버전 번호는 끊지 않는다.
      const sentences = merged.length > 155 && !/[*_`[\]]/.test(merged) ? merged.split(/(?<=[.!?。])\s+/) : [merged];
      for (const sentence of sentences) {
        if (!chunks.length || chunks[chunks.length - 1].length + sentence.length > 140) chunks.push(sentence);
        else chunks[chunks.length - 1] += " " + sentence;
      }
      for (const chunk of chunks) {
        out.push(`<p style="${P_NEWS_STYLE}">${inlineFormat(chunk)}</p>`);
        out.push(SPACER_HTML);
      }
    } else if (merged) {
      // 네이버 모바일 가독성: 한 단락을 문장 단위로 쪼개 <br>로 줄바꿈.
      // (벤치마크 상위 건강 블로그는 "한 문장 = 한 줄" 구조)
      const lineHtml = splitForNaver(merged)
        .map((seg) => inlineFormat(seg))
        .join("<br>");
      out.push(`<p style="${P_STYLE}">${lineHtml}</p>`);
      out.push(SPACER_HTML);
    }
    paraBuf = [];
  }

  function closeList() {
    if (listType) {
      out.push(`</${listType}>`);
      out.push(SPACER_HTML);
      listType = null;
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, "");

    // ::: 펜스 처리 — diagram / tip / warn / info / stat / compare / keypoint
    // 시작: ":::TYPE [VARIANT]" / 끝: ":::"
    const fenceOpen = line.match(/^:::\s*([a-zA-Z]+)(?:\s+(\S+))?\s*$/);
    if (fenceOpen && !inFence) {
      flushPara();
      closeList();
      inFence = true;
      fenceType = fenceOpen[1].toLowerCase();
      fenceVariant = fenceOpen[2] ?? "";
      fenceBuf = [];
      continue;
    }
    if (inFence) {
      if (line.trim() === ":::") {
        flushFence();
        continue;
      }
      fenceBuf.push(line);
      continue;
    }

    if (line.startsWith("```")) {
      flushPara();
      closeList();
      if (inCode) {
        const langAttr = codeLang ? ` class="language-${codeLang}"` : "";
        // SE3가 <pre>의 \n을 무시 → <br>로 변환해야 줄바꿈이 살아남음.
        // 코드 안 공백/탭은 escape 후 보존되도록 white-space:pre-wrap (style에 포함됨).
        const codeHtml = codeBuf
          .map((l) => escapeHtml(l))
          .join("<br>");
        out.push(
          `<pre style="${PRE_STYLE}"><code${langAttr} style="${PRE_CODE_STYLE}">${codeHtml}</code></pre>`
        );
        out.push(SPACER_HTML);
        codeBuf = [];
        codeLang = "";
        inCode = false;
      } else {
        codeLang = line.slice(3).trim();
        inCode = true;
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(raw);
      continue;
    }

    if (!line.trim()) {
      flushPara();
      closeList();
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      flushPara();
      closeList();
      const level = heading[1].length;
      const text = inlineFormat(heading[2]);
      if (level === 1) {
        out.push(`<h1 style="${H1_STYLE}">${text}</h1>`);
      } else if (level === 2 && news) {
        out.push(`<div style="${H2_NEWS_BOX_STYLE}"><h2 style="${H2_NEWS_TEXT_STYLE}"><b style="font-weight:bold;">${text}</b></h2></div>`);
      } else if (level === 2) {
        // 인용 박스형 소제목: div 래퍼 + 안쪽 h2 텍스트.
        out.push(
          `<div style="${H2_BOX_STYLE}"><h2 style="${H2_TEXT_STYLE}">${text}</h2></div>`
        );
      } else {
        out.push(`<h3 style="${H3_STYLE}">${text}</h3>`);
      }
      continue;
    }

    // GFM task list — '- [ ]' / '- [x]' 를 SE3가 텍스트로 흘리지 않도록 ☐/☑ 변환.
    const taskItem = line.match(/^[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (taskItem) {
      flushPara();
      if (listType !== "ul") {
        closeList();
        out.push('<ul style="margin:8px 0 12px;padding-left:20px;line-height:1.8;">');
        listType = "ul";
      }
      const checked = taskItem[1].toLowerCase() === "x";
      const mark = checked ? "☑" : "☐";
      out.push(
        `<li style="list-style:none;margin:4px 0;"><span style="margin-right:6px;">${mark}</span>${inlineFormat(taskItem[2])}</li>`
      );
      continue;
    }

    const ul = line.match(/^[-*]\s+(.+)$/);
    if (ul) {
      flushPara();
      if (listType !== "ul") {
        closeList();
        out.push('<ul style="margin:8px 0 12px;padding-left:20px;line-height:1.8;">');
        listType = "ul";
      }
      out.push(`<li style="margin:4px 0;">${inlineFormat(ul[1])}</li>`);
      continue;
    }

    const ol = line.match(/^\d+\.\s+(.+)$/);
    if (ol) {
      flushPara();
      if (listType !== "ol") {
        closeList();
        out.push('<ol style="margin:8px 0 12px;padding-left:24px;line-height:1.8;">');
        listType = "ol";
      }
      out.push(`<li style="margin:4px 0;">${inlineFormat(ol[1])}</li>`);
      continue;
    }

    // 개편 형식: 구분선 '---'과 여러 줄 인용구('> ' 연속 줄 → 한 상자, 줄마다 <br>).
    if (news && /^-{3,}$/.test(line.trim())) {
      flushPara();
      closeList();
      out.push(HR_NEWS_HTML);
      continue;
    }
    if (news && (line.startsWith("> ") || line === ">")) {
      flushPara();
      closeList();
      const quoted: string[] = [];
      while (i < lines.length && (lines[i].startsWith("> ") || lines[i].trimEnd() === ">")) {
        const text = lines[i].replace(/^>\s?/, "").trim();
        if (text) quoted.push(inlineFormat(text.replace(/^[-*]\s+/, "· ")));
        i++;
      }
      i--;
      if (quoted.length) {
        out.push(`<blockquote style="${BLOCKQUOTE_NEWS_STYLE}">${quoted.join("<br>")}</blockquote>`);
        out.push(SPACER_HTML);
      }
      continue;
    }

    if (line.startsWith("> ")) {
      flushPara();
      closeList();
      out.push(
        `<blockquote style="${BLOCKQUOTE_STYLE}">${inlineFormat(line.slice(2))}</blockquote>`
      );
      out.push(SPACER_HTML);
      continue;
    }

    if (line.startsWith("|") && lines[i + 1]?.match(/^\|[\s\-|:]+\|$/)) {
      flushPara();
      closeList();
      const headerCells = splitTableRow(line);
      i += 2;
      out.push(`<table style="${TABLE_STYLE}"><thead style="${THEAD_STYLE}"><tr>`);
      for (const c of headerCells) out.push(`<th style="${TH_STYLE}">${inlineFormat(c)}</th>`);
      out.push("</tr></thead><tbody>");
      let rowIdx = 0;
      while (i < lines.length && lines[i].startsWith("|")) {
        const row = splitTableRow(lines[i]);
        const trStyle = rowIdx % 2 === 1 ? ` style="${TR_EVEN_STYLE}"` : "";
        out.push(`<tr${trStyle}>`);
        for (const c of row) out.push(`<td style="${TD_STYLE}">${inlineFormat(c)}</td>`);
        out.push("</tr>");
        i++;
        rowIdx++;
      }
      i--;
      out.push("</tbody></table>");
      out.push(SPACER_HTML);
      continue;
    }

    paraBuf.push(line);
  }

  flushPara();
  closeList();
  if (inCode && codeBuf.length > 0) {
    const codeHtml = codeBuf.map((l) => escapeHtml(l)).join("<br>");
    out.push(
      `<pre style="${PRE_STYLE}"><code style="${PRE_CODE_STYLE}">${codeHtml}</code></pre>`
    );
  }
  // 펜스가 닫히지 않은 채 끝났으면 안전하게 렌더 (diagram이면 vertical, 아니면 type별 기본).
  if (inFence && fenceBuf.length > 0) {
    out.push(renderFence(fenceType, fenceVariant, fenceBuf));
    out.push(SPACER_HTML);
  }

  return out.join("\n");
}

// ::: 펜스 type별 분기 렌더.
// 건강 블로그에서 쓰는 것: tip / warn / info (콜아웃), quote (풀쿼트).
// 그 외(diagram/stat/compare 등 옛 IT용)는 프롬프트에서 금지했고, 혹시 들어와도 info 박스로 폴백.
function renderFence(type: string, _variant: string, lines: string[]): string {
  switch (type) {
    case "tip":
    case "warn":
    case "info":
      return renderCallout(type, lines);
    case "quote":
      return renderPullQuote(lines);
    default:
      // 알 수 없는/미지원 type은 info 박스로 안전 렌더.
      return renderCallout("info", lines);
  }
}

function splitTableRow(line: string): string[] {
  return line
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

// 풀쿼트 — 본문 중간 핵심 문장 1~2줄을 가운데 강조. 글 벽 끊기용.
function renderPullQuote(rawLines: string[]): string {
  const text = rawLines.map((l) => l.trim()).filter(Boolean).join(" ");
  if (!text) return "";
  return `<blockquote style="${PULLQUOTE_STYLE}">${inlineFormat(text)}</blockquote>`;
}

// 컬러 콜아웃 — tip / warn / info
function renderCallout(kind: CalloutKind, rawLines: string[]): string {
  const cleaned = rawLines.map((l) => l.replace(/\s+$/, "")).filter((l) => l.length > 0);
  if (cleaned.length === 0) return "";
  const theme = CALLOUT_THEMES[kind];

  // 줄 단위로 단락 합성. 빈 줄이 있으면 그대로 단락 분리.
  const paragraphs: string[][] = [[]];
  for (const l of rawLines) {
    if (!l.trim()) {
      if (paragraphs[paragraphs.length - 1].length > 0) paragraphs.push([]);
      continue;
    }
    paragraphs[paragraphs.length - 1].push(l.trim());
  }

  const body = paragraphs
    .filter((p) => p.length > 0)
    .map(
      (p) =>
        `<p style="margin:0 0 8px;line-height:1.85;color:#1f2937;">${inlineFormat(p.join(" "))}</p>`
    )
    .join("");

  const wrapStyle =
    `background:${theme.bg};border-left:5px solid ${theme.border};border-radius:0 10px 10px 0;` +
    `padding:14px 18px;margin:20px 0;`;
  const labelStyle =
    `display:inline-block;font-weight:800;color:${theme.iconColor};font-size:12px;` +
    `letter-spacing:1px;margin-bottom:6px;`;

  return (
    `<div style="${wrapStyle}">` +
    `<div style="${labelStyle}">${theme.icon} ${theme.label}</div>` +
    body +
    `</div>`
  );
}

function inlineFormat(s: string): string {
  let r = escapeHtml(normalizeBoldMarkers(s));
  r = r.replace(/`([^`]+)`/g, `<code style="${INLINE_CODE_STYLE}">$1</code>`);
  // 볼드/이탤릭 — SE3는 <b style="font-weight:bold">를 가장 안정적으로 bold로 인식한다.
  // (<strong style="font-weight:700">는 paste 시 무시되어 ** 가 텍스트로 남는 경우가 있음)
  r = r.replace(
    /\*\*([^*]+)\*\*/g,
    '<b style="font-weight:bold;">$1</b>'
  );
  r = r.replace(
    /(?<!\*)\*([^*]+)\*(?!\*)/g,
    '<i style="font-style:italic;">$1</i>'
  );
  // 깨진 bold 마커가 발행문에 그대로 보이는 것을 방지한다.
  r = r.replace(/\*\*/g, "");
  // href는 큰따옴표 속성이라 "를 이스케이프하고, http(s) 주소가 아니면 링크 대신 글자만 남긴다.
  r = r.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text: string, href: string) =>
    /^https?:\/\//i.test(href.trim()) ? `<a href="${href.trim().replace(/"/g, "&quot;")}">${text}</a>` : text);
  return r;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
