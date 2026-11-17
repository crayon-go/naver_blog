// 대표 썸네일에 제목 텍스트 오버레이를 합성한다.
// 디자인(벤치마크 샘플 기준):
//   - 생성된 사진 위에 하단 반투명 검정 박스
//   - 제목을 어절 단위로 3~4줄 자동 줄바꿈, 왼쪽 정렬
//   - 매우 굵은 한글 폰트(Pretendard Black) + 두꺼운 검정 외곽선
//   - 첫 줄·마지막 줄은 흰색, 가운데 줄(들)은 강조색(녹색)
//   - 3줄은 모두 같은 크기, 4줄은 가운데 줄(들)만 작게 처리

import sharp from "sharp";
import fs from "node:fs";
import path from "node:path";

const ACCENT = "#7CFF1E"; // 형광 녹색 (샘플 기준)
const WHITE = "#ffffff";
const STROKE = "#000000";

// 폰트를 base64로 임베드해 환경(리눅스 서버 등)에 폰트가 없어도 동작하게 한다.
let _fontDataUri: string | null = null;
function fontDataUri(): string {
  if (_fontDataUri !== null) return _fontDataUri;
  try {
    const p = path.join(process.cwd(), "assets", "fonts", "Pretendard-Black.otf");
    const b64 = fs.readFileSync(p).toString("base64");
    _fontDataUri = `data:font/otf;base64,${b64}`;
  } catch {
    _fontDataUri = "";
  }
  return _fontDataUri;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// 글자 1개의 상대 폭 (Pretendard Black 근사): 한글·한자 1.0, 영대문자 0.66,
// 영소문자/숫자 0.56, 공백 0.42, 좁은 기호 0.34. → fit/줄분배 정확도 향상.
function charWidth(ch: string): number {
  if (/\s/.test(ch)) return 0.42;
  if (/[가-힣ㄱ-ㅎㅏ-ㅣ　-〿一-鿿]/.test(ch)) return 1.0;
  if (/[A-Z]/.test(ch)) return 0.66;
  if (/[a-z0-9]/.test(ch)) return 0.56;
  if (/[.,!?·\-/()]/.test(ch)) return 0.34;
  return 0.7;
}
function visualWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch);
  return w;
}

// 너무 긴 한 어절을 글자 단위로 maxUnits(시각폭)씩 끊는다.
function breakLongWord(word: string, maxUnits: number): string[] {
  if (visualWidth(word) <= maxUnits) return [word];
  const out: string[] = [];
  let cur = "";
  let curW = 0;
  for (const ch of word) {
    const cw = charWidth(ch);
    if (cur && curW + cw > maxUnits) {
      out.push(cur);
      cur = ch;
      curW = cw;
    } else {
      cur += ch;
      curW += cw;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// 썸네일 전용 제목 라인 생성.
// 원문 텍스트를 생략하지 않고, 쉼표/공백만 줄 분리 힌트로 삼아 3줄을 우선 만든다.
export function buildThumbnailTitleLines(title: string): string[] {
  const normalized = normalizeThumbnailTitle(title);
  const words = normalized.split(/\s+/).filter(Boolean);
  if (words.length <= 1) return words.length ? breakLongWord(words[0], 9) : [""];
  return splitWordsIntoBalancedLines(words, Math.min(3, words.length));
}

function normalizeThumbnailTitle(title: string): string {
  return title
    .trim()
    .replace(/[!?]/g, "")
    .replace(/·/g, " ")
    .replace(/\s+/g, " ");
}

function splitWordsIntoBalancedLines(words: string[], lineCount: number): string[] {
  if (lineCount <= 1) return [words.join(" ")].filter(Boolean);
  if (words.length <= lineCount) return words;
  if (lineCount !== 3) return splitWordsIntoLines(words, lineCount);

  let best: string[] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i <= words.length - 2; i++) {
    for (let j = i + 1; j <= words.length - 1; j++) {
      const lines = [words.slice(0, i).join(" "), words.slice(i, j).join(" "), words.slice(j).join(" ")];
      const widths = lines.map(visualWidth);
      const max = Math.max(...widths);
      const min = Math.min(...widths);
      const avg = widths.reduce((a, b) => a + b, 0) / widths.length;
      const singleShortPenalty = widths.some((w) => w <= 3.5) ? 12 : 0;
      const tooLongPenalty = max > 15 ? (max - 15) * 2 : 0;
      const commaEndPenalty = lines.slice(0, 2).filter((line) => /[,，]$/.test(line)).length * 0.6;
      const score = (max - min) * 2 + widths.reduce((sum, w) => sum + Math.abs(w - avg), 0) + singleShortPenalty + tooLongPenalty - commaEndPenalty;
      if (score < bestScore) {
        bestScore = score;
        best = lines;
      }
    }
  }
  return best ?? splitWordsIntoLines(words, lineCount);
}

function splitWordsIntoLines(words: string[], lineCount: number): string[] {
  if (lineCount <= 1) return [words.join(" ")].filter(Boolean);
  if (words.length <= lineCount) return words;
  if (lineCount === 2) {
    let best = 1;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let i = 1; i < words.length; i++) {
      const left = words.slice(0, i).join(" ");
      const right = words.slice(i).join(" ");
      const lw = visualWidth(left);
      const rw = visualWidth(right);
      const score = Math.abs(lw - rw) + Math.max(lw, rw) * 0.05;
      if (score < bestScore) {
        bestScore = score;
        best = i;
      }
    }
    return [words.slice(0, best).join(" "), words.slice(best).join(" ")];
  }

  const total = words.reduce((sum, word) => sum + visualWidth(word), 0);
  const target = total / lineCount;
  const out: string[] = [];
  let cur: string[] = [];
  let curW = 0;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const wordW = visualWidth(word);
    const remainingLines = lineCount - out.length;
    const remainingWords = words.length - i;
    if (cur.length === 0) {
      cur.push(word);
      curW = wordW;
      continue;
    }
    const mustBreak = remainingWords <= remainingLines - 1;
    const shouldBreak = curW + wordW > target && remainingLines > 1;
    if (mustBreak || shouldBreak) {
      out.push(cur.join(" "));
      cur = [word];
      curW = wordW;
    } else {
      cur.push(word);
      curW += wordW;
    }
  }
  if (cur.length > 0) out.push(cur.join(" "));
  return out;
}

// 줄별 색상: 첫·마지막 흰색, 가운데 강조색.
function lineColor(idx: number, count: number): string {
  if (idx === 0 || idx === count - 1) return WHITE;
  return ACCENT;
}

// 줄별 폰트 크기: 3줄까지는 모두 base, 4줄 이상은 가운데 줄(들)만 축소.
function lineFontSize(idx: number, count: number, base: number): number {
  if (count <= 3) return base;
  if (idx === 0 || idx === count - 1) return base;
  return Math.round(base * 0.82);
}

// 입력 이미지(1024×1024 정사각형) 위에 제목 오버레이를 합성해 JPEG 버퍼 반환.
// 좌표는 모두 W/H 비율 기준이라 정사각형·가로형 모두 대응한다.
export async function applyTitleOverlay(input: Buffer, title: string): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const W = meta.width ?? 1024;
  const H = meta.height ?? 1024;

  const lines = buildThumbnailTitleLines(title);
  const n = lines.length;

  // 레이아웃 (정사각형/가로 모두 대응하도록 H 비율 기준)
  // 벤치마크 샘플처럼 글씨를 크고 꽉 차게, 줄 간격은 좁게.
  const baseFont = Math.round(H * 0.23);
  const padX = Math.round(W * 0.045);
  const boxTop = Math.round(H * 0.5);
  const boxOpacity = 0.48;
  const boxH = H - boxTop;
  const boxPadY = Math.max(padX, Math.round(boxH * 0.005));
  const usableH = boxH - boxPadY * 2;

  // 줄별 기본 폰트 크기. 3줄은 모든 줄을 같은 크기로 맞추고,
  // 4줄 이상일 때만 첫/마지막 줄 크기를 같게 맞춘다.
  const usableW = W - padX * 2;
  const fitW = usableW * 0.94;
  // 글자 시각폭(units) × fontSize × 0.96 ≈ 실제 픽셀 폭 (Pretendard Black 한글 1units≈0.96×fs).
  const PX_PER_UNIT = 0.82;
  const lineWidthPx = (text: string, fs: number) => visualWidth(text) * fs * PX_PER_UNIT;
  const rawSizes = lines.map((_, i) => lineFontSize(i, n, baseFont));
  if (n <= 3) {
    const commonFit = Math.min(
      ...lines.map((line) => Math.floor((fitW / lineWidthPx(line, baseFont)) * baseFont)),
      baseFont
    );
    rawSizes.fill(Math.max(1, commonFit));
  } else if (n > 3) {
    const mainIndexes = [0, n - 1];
    const mainFit = Math.min(
      ...mainIndexes.map((idx) => Math.floor((usableW / lineWidthPx(lines[idx], baseFont)) * baseFont)),
      baseFont
    );
    for (const idx of mainIndexes) rawSizes[idx] = Math.max(1, mainFit);
  }
  let sizes = rawSizes.map((fs, i) => {
    if (lineWidthPx(lines[i], fs) <= fitW) return fs;
    return Math.max(1, Math.floor((fitW / lineWidthPx(lines[i], fs)) * fs));
  });

  let lineGap = Math.round(Math.max(...sizes) * (n === 3 ? 0.14 : 0.12));
  let blockH = sizes.reduce((a, s) => a + s, 0) + lineGap * (n - 1);
  if (blockH < usableH * 0.99) {
    const heightScale = usableH / blockH;
    const widthScale = Math.min(
      ...sizes.map((fs, i) => (lineWidthPx(lines[i], fs) > 0 ? fitW / lineWidthPx(lines[i], fs) : 1))
    );
    const scale = Math.min(heightScale, widthScale, 3.0);
    if (scale > 1.02) {
      sizes = sizes.map((fs) => Math.max(1, Math.floor(fs * scale)));
      lineGap = Math.max(1, Math.floor(lineGap * scale));
      blockH = sizes.reduce((a, s) => a + s, 0) + lineGap * (n - 1);
    }
  }
  if (blockH > usableH) {
    const scale = usableH / blockH;
    sizes = sizes.map((fs) => Math.max(1, Math.floor(fs * scale)));
    lineGap = Math.max(1, Math.floor(lineGap * scale));
    blockH = sizes.reduce((a, s) => a + s, 0) + lineGap * (n - 1);
  }
  const strokeW = Math.round(Math.max(...sizes) * 0.13);

  // 텍스트 블록은 고정된 하단 50% 배경 영역 안에서만 세로 중앙 정렬한다.
  const visualShiftUp = Math.round(Math.max(...sizes) * 0.08);
  const minBlockTop = boxTop + boxPadY;
  const maxBlockTop = H - boxPadY - blockH;
  const centeredTop = boxTop + Math.floor((boxH - blockH) / 2) - visualShiftUp;
  const blockTop = Math.max(minBlockTop, Math.min(maxBlockTop, centeredTop));

  // 각 줄의 baseline y 좌표 누적
  let cursorY = blockTop;
  const tspans: string[] = [];
  for (let i = 0; i < n; i++) {
    const fs2 = sizes[i];
    const baselineY = cursorY + fs2; // 대략 baseline
    const color = lineColor(i, n);
    tspans.push(
      `<text x="${padX}" y="${baselineY}" font-family="Pretendard, 'Apple SD Gothic Neo', sans-serif" font-weight="900" font-size="${fs2}" fill="${color}" stroke="${STROKE}" stroke-width="${strokeW}" paint-order="stroke" stroke-linejoin="round">${escapeXml(lines[i])}</text>`
    );
    cursorY = baselineY + lineGap;
  }

  const uri = fontDataUri();
  const fontFace = uri
    ? `@font-face { font-family: 'Pretendard'; src: url('${uri}') format('opentype'); font-weight: 900; }`
    : "";

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <style>${fontFace}</style>
  </defs>
  <rect x="0" y="${boxTop}" width="${W}" height="${H - boxTop}" fill="#000000" opacity="${boxOpacity}"/>
  ${tspans.join("\n  ")}
</svg>`;

  return sharp(input)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: "4:2:0", progressive: true })
    .toBuffer();
}

// =================================
// 두 줄 자막 + 계정별 디자인 (2026-11-04)
// =================================
// 제목 전문 3줄 대신 thumbnail-copy.ts의 두 줄(키워드 줄 + 끌리는 줄)을 크게 얹는다.
// 강조색은 가운데 줄이 아니라 키워드에 칠한다. 세 계정이 같은 틀이면 같은 운영자 표시가 되고
// 계정마다 알아볼 개성도 없어서, 계정 key별로 배치·색을 다르게 둔다(모르는 계정은 기본).

export interface ThumbnailTheme {
  layout: "bottom-box" | "bottom-card";
  text: string;
  accent: string;
  stroke: string | null;
  panel: string;
  panelOpacity: number;
}

export const THUMBNAIL_THEMES: Record<string, ThumbnailTheme> = {
  // 호두방정(기본 계정, key는 blogId라 이 표에 없으면 여기로) — 하단 검정 박스 + 형광 녹색 유지.
  main: { layout: "bottom-box", text: WHITE, accent: ACCENT, stroke: STROKE, panel: "#000000", panelOpacity: 0.5 },
  // 소담이 — 아래쪽 크림색 띠 + 진한 갈색 글씨, 주황 강조. 11-17 위쪽 띠에서 내림: 사진 속 얼굴·주요 정보가
  // 위쪽에 몰려 있어 자막에 가렸다(사용자 지적). 다른 블로그처럼 글씨는 아래, 개성은 색으로만 낸다.
  ai_daily: { layout: "bottom-box", text: "#3B2416", accent: "#E8590C", stroke: null, panel: "#FFF4E0", panelOpacity: 0.93 },
  // 차곡이 — 아래쪽 흰 카드 + 남색 글씨, 파랑 강조.
  moscato21: { layout: "bottom-card", text: "#1B2A4A", accent: "#1971C2", stroke: null, panel: "#FFFFFF", panelOpacity: 0.94 },
};

export function thumbnailTheme(accountKey?: string | null): ThumbnailTheme {
  return (accountKey && THUMBNAIL_THEMES[accountKey]) || THUMBNAIL_THEMES.main;
}

/** 한 줄을 강조 구간과 나머지로 나눈다. 줄에 강조어 전체가 없으면 강조어 첫 낱말만 본다. */
export function splitAccent(line: string, accent: string): { text: string; accent: boolean }[] {
  const candidates = [accent.trim(), accent.trim().split(/\s+/)[0]].filter((value) => [...value].length >= 2);
  for (const target of candidates) {
    const at = line.indexOf(target);
    if (at < 0) continue;
    return [
      { text: line.slice(0, at), accent: false },
      { text: target, accent: true },
      { text: line.slice(at + target.length), accent: false },
    ].filter((part) => part.text);
  }
  return [{ text: line, accent: false }];
}

export async function applyThumbnailCopyOverlay(
  input: Buffer,
  copy: { lines: readonly string[]; accent: string },
  theme: ThumbnailTheme = THUMBNAIL_THEMES.main,
): Promise<Buffer> {
  const meta = await sharp(input).metadata();
  const W = meta.width ?? 1024;
  const H = meta.height ?? 1024;
  const lines = copy.lines.map((line) => line.trim()).filter(Boolean);
  const PX_PER_UNIT = 0.86;

  const card = theme.layout === "bottom-card";
  const inset = card ? Math.round(W * 0.05) : 0;
  const panelH = Math.round(H * (lines.length > 1 ? 0.37 : 0.26));
  const panelTop = H - panelH - inset;
  const padX = Math.round(W * 0.06) + inset;
  const usableW = W - padX * 2;
  // 키워드 줄(첫 줄)을 더 크게 — 작은 썸네일에서 무엇에 관한 글인지가 먼저 읽힌다.
  const caps = lines.map((_, index) => Math.round(H * (index === 0 ? 0.16 : 0.13)));
  const sizes = lines.map((line, index) => Math.max(1, Math.min(caps[index], Math.floor(usableW / (visualWidth(line) * PX_PER_UNIT)))));
  const fontSize = Math.max(...sizes);
  const lineGap = Math.round(fontSize * 0.2);
  const blockH = sizes.reduce((sum, size) => sum + size, 0) + lineGap * (lines.length - 1);
  const blockTop = panelTop + Math.round((panelH - blockH) / 2) - Math.round(fontSize * 0.06);
  const strokeAttrs = (size: number) => theme.stroke
    ? `stroke="${theme.stroke}" stroke-width="${Math.round(size * 0.12)}" paint-order="stroke" stroke-linejoin="round"`
    : "";

  let cursor = blockTop;
  const texts = lines.map((line, index) => {
    const size = sizes[index];
    const baseline = cursor + size;
    cursor = baseline + lineGap;
    const spans = splitAccent(line, copy.accent)
      .map((part) => `<tspan fill="${part.accent ? theme.accent : theme.text}">${escapeXml(part.text)}</tspan>`)
      .join("");
    return `<text x="${padX}" y="${baseline}" font-family="Pretendard, 'Apple SD Gothic Neo', sans-serif" font-weight="900" font-size="${size}" ${strokeAttrs(size)} xml:space="preserve">${spans}</text>`;
  });

  const uri = fontDataUri();
  const fontFace = uri ? `@font-face { font-family: 'Pretendard'; src: url('${uri}') format('opentype'); font-weight: 900; }` : "";
  const panel = card
    ? `<rect x="${inset}" y="${panelTop}" width="${W - inset * 2}" height="${panelH}" rx="${Math.round(W * 0.035)}" fill="${theme.panel}" opacity="${theme.panelOpacity}"/>`
    : `<rect x="0" y="${panelTop}" width="${W}" height="${panelH}" fill="${theme.panel}" opacity="${theme.panelOpacity}"/>`;
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs><style>${fontFace}</style></defs>
  ${panel}
  ${texts.join("\n  ")}
</svg>`;

  return sharp(input)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 90, mozjpeg: true, chromaSubsampling: "4:2:0", progressive: true })
    .toBuffer();
}
