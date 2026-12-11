// 체크리스트 요약 카드 — 마무리 직전 체크리스트를 코드로 그린 정보 이미지(AI 이미지 비용 없음).
//
// 배경(2026-11-04 검토): 본문 사진이 전부 분위기 사진이라 저장·공유할 거리가 없었다. 체크리스트를 한 장으로
// 보여주면 저장 가치가 생기고 이미지 검색에도 걸린다. 그 섹션의 AI 사진 자리를 이 카드가 대신한다
// (bodyImageHeadings가 그 섹션을 이미지 대상에서 뺀다). 발행 때 본문에서 바로 그리므로 재고 글에도 붙는다.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { dataPath } from "./data-path";
import { checklistSection } from "./markdown";

export interface ChecklistCardTheme {
  background: string;
  accent: string;
  text: string;
}

// 계정별 색은 대표 이미지 테마(thumbnail-overlay.ts THUMBNAIL_THEMES)와 같은 계열. 모르는 계정은 기본.
export const CHECKLIST_CARD_THEMES: Record<string, ChecklistCardTheme> = {
  main: { background: "#F2F9EC", accent: "#2B8A3E", text: "#1F2A1F" },
  ai_daily: { background: "#FFF4E0", accent: "#E8590C", text: "#3B2416" },
  moscato21: { background: "#EEF4FC", accent: "#1971C2", text: "#1B2A4A" },
};

export function checklistCardTheme(accountKey?: string | null): ChecklistCardTheme {
  return (accountKey && CHECKLIST_CARD_THEMES[accountKey]) || CHECKLIST_CARD_THEMES.main;
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function units(value: string): number {
  let width = 0;
  for (const ch of value) width += /\s/.test(ch) ? 0.35 : /[가-힣ㄱ-ㅎㅏ-ㅣ一-鿿]/.test(ch) ? 1 : 0.58;
  return width;
}

/** 어절 단위로 maxUnits 안에서 줄을 나눈다(최대 3줄, 넘치면 마지막 줄 말줄임). */
export function wrapCardText(text: string, maxUnits: number, maxLines = 3): string[] {
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = current ? `${current} ${word}` : word;
    if (current && units(next) > maxUnits) {
      lines.push(current);
      current = word;
    } else current = next;
  }
  if (current) lines.push(current);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1].replace(/[.,]?$/, "")}…`;
  return kept;
}

export async function renderChecklistCard(items: readonly string[], options: { title: string; footer: string; theme: ChecklistCardTheme }): Promise<Buffer> {
  const W = 1024;
  const pad = 84;
  const titleSize = 62;
  const itemSize = 42;
  const lineHeight = Math.round(itemSize * 1.38);
  const boxSize = 46;
  const textX = pad + boxSize + 30;
  const maxUnits = (W - textX - pad) / (itemSize * 0.98);
  const wrapped = items.map((item) => wrapCardText(item.replace(/\s+/g, " ").trim(), maxUnits));
  const itemGap = 34;
  const top = pad + titleSize + 56;
  const contentH = wrapped.reduce((sum, lines) => sum + lines.length * lineHeight, 0) + itemGap * (wrapped.length - 1);
  const H = Math.max(768, top + contentH + pad + 60);
  const { theme } = options;

  let cursor = top;
  const rows = wrapped.map((lines) => {
    const boxY = cursor + Math.round((lineHeight - boxSize) / 2) - 8;
    const check = `<rect x="${pad}" y="${boxY}" width="${boxSize}" height="${boxSize}" rx="10" fill="${theme.accent}"/>` +
      `<path d="M ${pad + 11} ${boxY + 24} l 9 9 l 16 -18" stroke="#FFFFFF" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
    const text = lines.map((line, index) =>
      `<text x="${textX}" y="${cursor + itemSize + index * lineHeight}" font-family="'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif" font-weight="700" font-size="${itemSize}" fill="${theme.text}">${escapeXml(line)}</text>`
    ).join("");
    cursor += lines.length * lineHeight + itemGap;
    return check + text;
  });

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="${theme.background}"/>
  <rect x="0" y="0" width="${W}" height="16" fill="${theme.accent}"/>
  <text x="${pad}" y="${pad + titleSize}" font-family="'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif" font-weight="800" font-size="${titleSize}" fill="${theme.text}">${escapeXml(options.title)}</text>
  <rect x="${pad}" y="${pad + titleSize + 22}" width="120" height="8" rx="4" fill="${theme.accent}"/>
  ${rows.join("\n  ")}
  <text x="${W - pad}" y="${H - 48}" text-anchor="end" font-family="'Apple SD Gothic Neo', 'Noto Sans KR', sans-serif" font-weight="600" font-size="30" fill="${theme.text}" opacity="0.55">${escapeXml(options.footer)}</text>
</svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 92, mozjpeg: true, chromaSubsampling: "4:4:4" }).toBuffer();
}

/** 본문에 체크리스트가 있으면 카드를 그려 저장하고 {sectionIndex, filePath}를 돌려준다. 실패하면 null — 발행은 카드 없이 간다. */
export async function prepareChecklistCard(
  draftId: number,
  bodyMd: string,
  options: { title: string; footer: string; accountKey?: string | null; productSlots?: boolean; checklistCard?: boolean },
): Promise<{ sectionIndex: number; filePath: string } | null> {
  const checklist = checklistSection(bodyMd, { productSlots: options.productSlots, checklistCard: options.checklistCard });
  if (!checklist) return null;
  try {
    const theme = checklistCardTheme(options.accountKey);
    const hash = crypto.createHash("sha1").update(JSON.stringify([checklist.items, options.title, options.footer, theme])).digest("hex").slice(0, 10);
    const dir = dataPath("thumbnails", String(draftId));
    const filePath = path.join(dir, `checklist-${hash}.jpg`);
    try {
      await fs.access(filePath);
    } catch {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(filePath, await renderChecklistCard(checklist.items, { title: options.title, footer: options.footer, theme }));
    }
    return { sectionIndex: checklist.sectionIndex, filePath };
  } catch (error) {
    console.warn(`[checklist-card] draft ${draftId} 카드 생성 실패, 카드 없이 진행:`, error instanceof Error ? error.message : error);
    return null;
  }
}
