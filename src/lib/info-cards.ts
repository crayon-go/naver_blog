// 정보 카드 — 본문 내용을 그대로 옮겨 코드로 그린 그림(2026-12-19, 개편 형식 글 전용).
//
// 배경: 12-19 사용자 지적 — "6회에서 무슨 일이 있었나" 같은 소제목 그림이 회색 줄과 사람 아이콘뿐이라 "무슨 의미가 있는 사진이지?"
// 소제목마다 AI 그림을 한 장씩 채우던 규칙 때문이다(글자가 틀릴까 봐 소제목 외 글씨를 금지해 정보가 빠졌다).
// 이제 개편 글의 본문 그림은 이 카드만 쓴다 — 본문에 타임라인·표·순서·인물 목록이 있는 소제목에만, 글자는 코드로 찍어 틀리지 않는다.
// 그런 내용이 없는 소제목에는 그림을 넣지 않는다. 표지(대표 이미지)는 그대로 AI 인포그래픽.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { dataPath } from "./data-path";
import { splitBodyByHeadings } from "./markdown";

export type InfoCardKind = "timeline" | "table" | "steps" | "people";

export interface InfoCardPlan {
  sectionIndex: number;
  heading: string;
  kind: InfoCardKind;
  rows: string[][];
}

interface CardTheme { background: string; panel: string; accent: string; text: string; muted: string }

// 계정별 색 — 표지 인포그래픽(thumbnails.ts infographicPalette)과 같은 계열.
const THEMES: Record<string, CardTheme> = {
  main: { background: "#FFF6E8", panel: "#FFFFFF", accent: "#E8590C", text: "#3B2416", muted: "#8A6A55" },
  ai_daily: { background: "#F1ECFF", panel: "#FFFFFF", accent: "#6741D9", text: "#1E1B4B", muted: "#6B6894" },
  moscato21: { background: "#EAF2FF", panel: "#FFFFFF", accent: "#1C7ED6", text: "#0F1E3D", muted: "#55657F" },
};

export function infoCardTheme(accountKey?: string | null): CardTheme {
  return (accountKey && THEMES[accountKey]) || THEMES.main;
}

const clean = (value: string) => value.replace(/\*\*/g, "").replace(/`/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();

const DATE_LABEL = /(?:\d{4}년\s*)?\d{1,2}월(?:\s*\d{1,2}일)?(?:\([^)]*\))?(?:\s*(?:오전|오후|저녁|밤|새벽|낮))?(?:\s*\d{1,2}시(?:\s*\d{1,2}분)?)?/;
const UNKNOWN_CELL = /^(?:-|–|—|\?|없음|미정|미기재|미공개|미확인|확인 ?(?:안 ?됨|불가|중)|.*(?:미기재|확인되지 않|알려지지 않|발표되지 않|나오지 않)[^,]*)$/;

/** 소제목마다 카드로 그릴 내용이 있는지 — 타임라인(날짜 목록 3+), 표(2행+), 순서 목록(3+), 인물 목록(굵은 이름: 설명 2+). */
export function planInfoCards(bodyMd: string): InfoCardPlan[] {
  const plans: InfoCardPlan[] = [];
  for (const block of splitBodyByHeadings(bodyMd)) {
    if (block.sectionIndex < 0 || !block.heading || /^(마무리|정리)$/.test(block.heading.trim())) continue;
    const lines = block.md.split("\n").map((line) => line.trim());
    const timeline = lines
      .map((line) => line.match(/^[-*]\s+((?:\d{4}년\s*)?\d{1,2}월(?:\s*\d{1,2}일)?(?:\([^)]*\))?(?:\s*(?:오전|오후|저녁|밤|새벽|낮))?(?:\s*\d{1,2}시(?:\s*\d{1,2}분)?)?)\s*[:：]\s*(.+)$/))
      .filter((match): match is RegExpMatchArray => Boolean(match))
      .map((match) => [clean(match[1]), clean(match[2])]);
    if (timeline.length >= 3) { plans.push({ sectionIndex: block.sectionIndex, heading: clean(block.heading), kind: "timeline", rows: timeline }); continue; }
    const tableLines = lines.filter((line) => line.startsWith("|"));
    if (tableLines.length >= 3 && /^\|[\s\-:|]+\|$/.test(tableLines[1])) {
      const parsed = [tableLines[0], ...tableLines.slice(2)].map((line) => line.replace(/^\||\|$/g, "").split("|").map(clean));
      // '확인한 기사에 미기재'처럼 값이 없는 행은 카드에서 뺀다(12-19 — 빈 칸만 늘어놓은 카드는 의미가 없다).
      const rows = [parsed[0], ...parsed.slice(1).filter((row) => row.slice(1).some((cell) => cell && !UNKNOWN_CELL.test(cell)))];
      if (rows.length >= 3 && rows[0].length >= 2 && rows[0].length <= 4) { plans.push({ sectionIndex: block.sectionIndex, heading: clean(block.heading), kind: "table", rows }); continue; }
    }
    const steps = lines.map((line) => line.match(/^\d+[.)]\s+(.+)$/)).filter((match): match is RegExpMatchArray => Boolean(match)).map((match) => [clean(match[1])]);
    // 번호 목록인데 항목이 거의 'M월 D일…: 내용'이면 순서가 아니라 일정 — 타임라인으로 그린다(12-19 '회차별 공개 일정').
    const dated = steps.map(([step]) => step.match(new RegExp(`^(${DATE_LABEL.source}|이후|그 뒤|다음)\\s*[:：]\\s*(.+)$`)));
    if (steps.length >= 3 && dated.filter(Boolean).length >= steps.length - 1 && dated[0]) {
      plans.push({ sectionIndex: block.sectionIndex, heading: clean(block.heading), kind: "timeline",
        rows: steps.map(([step], i) => (dated[i] ? [clean(dated[i]![1]), clean(dated[i]![dated[i]!.length - 1])] : ["", step])) });
      continue;
    }
    if (steps.length >= 3 && steps.length <= 6) { plans.push({ sectionIndex: block.sectionIndex, heading: clean(block.heading), kind: "steps", rows: steps.slice(0, 6) }); continue; }
    const people = lines
      .map((line) => line.match(/^[-*]\s+\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/))
      .filter((match): match is RegExpMatchArray => Boolean(match))
      .map((match) => [clean(match[1]), clean(match[2])]);
    if (people.length >= 2 && people.length <= 6) plans.push({ sectionIndex: block.sectionIndex, heading: clean(block.heading), kind: "people", rows: people.slice(0, 6) });
  }
  return plans.filter(plan =>
    plan.rows.length <= (plan.kind === "table" ? 8 : 7) &&
    plan.rows.every(row => row.length === plan.rows[0].length && row.every(Boolean)));
}

// 짧은 글에 그림을 연달아 붙이지 않는다. 글에 남은 원본 표·목록은 그대로 읽을 수 있다.
export function selectInfoCards(bodyMd: string) {
  const max = bodyMd.replace(/\s/g, "").length < 1400 ? 1 : 2;
  const selected: InfoCardPlan[] = [];
  const seen = new Set<string>();
  for (const plan of planInfoCards(bodyMd)) {
    const signature = JSON.stringify(plan.rows);
    if (seen.has(signature) || selected.some(p => Math.abs(p.sectionIndex - plan.sectionIndex) < 2)) continue;
    selected.push(plan);
    seen.add(signature);
    if (selected.length === max) break;
  }
  return selected;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function units(value: string): number {
  let width = 0;
  for (const ch of value) width += /\s/.test(ch) ? 0.32 : /[가-힣ㄱ-ㅎㅏ-ㅣ一-鿿]/.test(ch) ? 1 : 0.56;
  return width;
}

// 칸보다 긴 낱말(띄어쓰기 없는 '취업활동비용(참여수당)' 등)은 글자 단위로 끊어 칸 밖으로 넘치지 않게 한다.
function splitLongWord(word: string, maxUnits: number): string[] {
  if (units(word) <= maxUnits) return [word];
  const pieces: string[] = [];
  let piece = "";
  for (const ch of word) {
    if (piece && units(piece + ch) > maxUnits) { pieces.push(piece); piece = ch; } else piece += ch;
  }
  if (piece) pieces.push(piece);
  return pieces;
}

function wrap(text: string, maxUnits: number, maxLines: number): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean).flatMap((item) => splitLongWord(item, maxUnits))) {
    const next = current ? `${current} ${word}` : word;
    if (current && units(next) > maxUnits) { lines.push(current); current = word; } else current = next;
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1].replace(/[.,]?$/, "")}…`;
  return kept;
}

const FONT = "'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif";
const W = 1024;
const PAD = 72;

function textEl(x: number, y: number, size: number, weight: number, fill: string, value: string, anchor = "start"): string {
  return `<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${FONT}" font-weight="${weight}" font-size="${size}" fill="${fill}">${escapeXml(value)}</text>`;
}

function frame(theme: CardTheme, heading: string, inner: string, innerHeight: number, footer: string): string {
  const titleLines = wrap(heading, (W - PAD * 2) / 52, 2);
  const titleH = titleLines.length * 64;
  const top = PAD + titleH + 40;
  const H = Math.max(480, top + innerHeight + PAD + 40);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${theme.background}"/>
  <rect x="${PAD - 24}" y="${PAD - 30}" width="${W - (PAD - 24) * 2}" height="${H - (PAD - 30) * 2}" rx="36" fill="${theme.panel}"/>
  ${titleLines.map((line, i) => textEl(PAD + 8, PAD + 40 + i * 64, 52, 800, theme.text, line)).join("")}
  <rect x="${PAD + 8}" y="${PAD + titleH + 4}" width="110" height="8" rx="4" fill="${theme.accent}"/>
  <g transform="translate(0, ${top})">${inner}</g>
  ${footer ? textEl(W - PAD, H - PAD + 4, 26, 600, theme.muted, footer, "end") : ""}
</svg>`;
}

function renderTimeline(plan: InfoCardPlan, theme: CardTheme): { inner: string; height: number } {
  const dateW = 230;
  const x0 = PAD + 30;
  const textX = x0 + dateW + 40;
  const maxUnits = (W - textX - PAD - 10) / 34;
  let y = 0;
  const parts: string[] = [];
  const rows = plan.rows.slice(0, 7);
  rows.forEach(([date, event], index) => {
    const lines = wrap(event, maxUnits, 3);
    // 날짜가 길면('12월 16일 저녁 9시') 자르지 않고 두 줄로.
    const dateLines = wrap(date, dateW / 34, 2);
    const h = Math.max(70, Math.max(lines.length, dateLines.length) * 46 + 24);
    parts.push(`<circle cx="${x0}" cy="${y + 30}" r="13" fill="${theme.accent}"/>`);
    if (index < rows.length - 1) parts.push(`<rect x="${x0 - 3}" y="${y + 44}" width="6" height="${h - 20}" fill="${theme.accent}" opacity="0.35"/>`);
    dateLines.forEach((line, i) => parts.push(textEl(x0 + 30, y + 42 + i * 46, 34, 800, theme.accent, line)));
    lines.forEach((line, i) => parts.push(textEl(textX, y + 42 + i * 46, 34, 600, theme.text, line)));
    y += h + 14;
  });
  return { inner: parts.join(""), height: y };
}

function renderTable(plan: InfoCardPlan, theme: CardTheme): { inner: string; height: number } {
  const cols = plan.rows[0].length;
  const tableW = W - PAD * 2;
  // 칸 너비는 내용에 맞춰 나눈다(가격 칸이 세 줄로 접히던 문제) — 첫 칸(항목 이름)은 한 줄에 들어갈 만큼,
  // 나머지 칸은 남은 너비를 칸 내용 길이 비율로. 어느 칸이든 가장 긴 낱말('148가구')은 한 줄에 들어가게 최소 너비를 둔다.
  const sample = plan.rows.slice(0, 8);
  const px = (u: number) => u * 31 + 40;
  const longestWord = (c: number) => Math.min(6, Math.max(0, ...sample.map((row) => Math.max(0, ...(row[c] ?? "").split(/\s+/).map(units)))));
  const firstW = cols === 2 ? Math.min(tableW * 0.4, px(Math.min(8, Math.max(...sample.map((row) => units(row[0] ?? ""))))))
    : Math.min(tableW * 0.3, px(Math.min(7, Math.max(...sample.map((row) => units(row[0] ?? ""))))));
  const rest = Array.from({ length: cols - 1 }, (_, i) => i + 1);
  const want = rest.map((c) => Math.max(4, Math.min(18, Math.max(...sample.map((row) => units(row[c] ?? ""))))));
  const wantSum = want.reduce((sum, value) => sum + value, 0);
  let others = want.map((value, i) => Math.max(px(longestWord(rest[i])), ((tableW - firstW) * value) / wantSum));
  const othersSum = others.reduce((sum, value) => sum + value, 0);
  others = others.map((value) => (value * (tableW - firstW)) / othersSum);
  const widths = [firstW, ...others];
  let y = 0;
  const parts: string[] = [];
  plan.rows.slice(0, 8).forEach((row, r) => {
    // 표 칸은 잘라 내지 않는다(정보가 빠지면 카드 의미가 없다) — 5줄까지.
    const cells = row.map((cell, c) => wrap(cell, (widths[c] - 36) / (r === 0 ? 31 : 30), 5));
    const h = Math.max(72, Math.max(...cells.map((lines) => lines.length)) * 42 + 30);
    if (r === 0) parts.push(`<rect x="${PAD}" y="${y}" width="${tableW}" height="${h}" rx="16" fill="${theme.accent}"/>`);
    else if (r % 2 === 0) parts.push(`<rect x="${PAD}" y="${y}" width="${tableW}" height="${h}" fill="${theme.background}" opacity="0.7"/>`);
    let x = PAD;
    cells.forEach((lines, c) => {
      lines.forEach((line, i) => parts.push(textEl(x + 18, y + 46 + i * 42, r === 0 ? 31 : 30, r === 0 || c === 0 ? 800 : 600, r === 0 ? "#FFFFFF" : c === 0 ? theme.accent : theme.text, line)));
      x += widths[c];
    });
    y += h;
  });
  return { inner: parts.join(""), height: y };
}

function renderSteps(plan: InfoCardPlan, theme: CardTheme): { inner: string; height: number } {
  const textX = PAD + 110;
  const maxUnits = (W - textX - PAD) / 34;
  let y = 0;
  const parts: string[] = [];
  plan.rows.forEach(([step], index) => {
    const lines = wrap(step, maxUnits, 3);
    const h = Math.max(80, lines.length * 46 + 30);
    parts.push(`<circle cx="${PAD + 46}" cy="${y + 34}" r="32" fill="${theme.accent}"/>`);
    parts.push(textEl(PAD + 46, y + 47, 36, 800, "#FFFFFF", String(index + 1), "middle"));
    lines.forEach((line, i) => parts.push(textEl(textX, y + 46 + i * 46, 34, 600, theme.text, line)));
    y += h + 12;
  });
  return { inner: parts.join(""), height: y };
}

function renderPeople(plan: InfoCardPlan, theme: CardTheme): { inner: string; height: number } {
  const textX = PAD + 30;
  const maxUnits = (W - textX - PAD - 20) / 32;
  let y = 0;
  const parts: string[] = [];
  plan.rows.forEach(([name, desc]) => {
    const lines = wrap(desc, maxUnits, 2);
    const h = 64 + lines.length * 44 + 22;
    parts.push(`<rect x="${PAD}" y="${y}" width="${W - PAD * 2}" height="${h}" rx="20" fill="${theme.background}"/>`);
    parts.push(textEl(textX, y + 50, 36, 800, theme.accent, wrap(name, maxUnits, 1)[0]));
    lines.forEach((line, i) => parts.push(textEl(textX, y + 98 + i * 44, 32, 600, theme.text, line)));
    y += h + 16;
  });
  return { inner: parts.join(""), height: y };
}

export async function renderInfoCard(plan: InfoCardPlan, options: { accountKey?: string | null; footer?: string } = {}): Promise<Buffer> {
  const theme = infoCardTheme(options.accountKey);
  const body = plan.kind === "timeline" ? renderTimeline(plan, theme)
    : plan.kind === "table" ? renderTable(plan, theme)
      : plan.kind === "steps" ? renderSteps(plan, theme)
        : renderPeople(plan, theme);
  const svg = frame(theme, plan.heading, body.inner, body.height, options.footer ?? "");
  return sharp(Buffer.from(svg)).jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
}

/** 발행 직전 — 카드를 그려 초안 그림 폴더에 저장하고 {sectionIndex, filePath} 목록을 돌려준다. 실패한 카드는 빼고 간다. */
export async function prepareInfoCards(draftId: number, bodyMd: string, options: { accountKey?: string | null; footer?: string } = {}): Promise<{ sectionIndex: number; filePath: string }[]> {
  const out: { sectionIndex: number; filePath: string }[] = [];
  const dir = dataPath("thumbnails", String(draftId));
  for (const plan of selectInfoCards(bodyMd)) {
    try {
      const hash = crypto.createHash("sha1").update(JSON.stringify([plan, options])).digest("hex").slice(0, 10);
      const filePath = path.join(dir, `card-${plan.sectionIndex}-${hash}.jpg`);
      try {
        await fs.access(filePath);
      } catch {
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(filePath, await renderInfoCard(plan, options));
      }
      out.push({ sectionIndex: plan.sectionIndex, filePath });
    } catch (error) {
      console.warn(`[info-cards] draft ${draftId} 카드 ${plan.sectionIndex} 실패:`, error instanceof Error ? error.message : error);
    }
  }
  return out;
}
