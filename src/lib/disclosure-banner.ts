// 대가성 문구 배너 이미지(2026-11-19).
//
// 왜: 문구를 글 맨 위 글자로 넣은 뒤(11-05) 네이버가 만드는 글 요약이 전부 "이 포스팅은 쿠팡 파트너스 활동의
// 일환으로…"로 시작했다(블로그 글 목록·관련글 카드에서 실측). 글마다 다른 글머리(후킹 문장)가 요약에 나오게 하려고
// 문구를 이미지로 바꾼다 — 위치는 그대로 글 맨 위다. 쿠팡파트너스가 이미지 표기를 인정한다는 것은 사용자가 확인했다.
//
// 배너가 대표 이미지(목록·피드 썸네일)가 되면 안 된다 — 네이버는 첫 이미지를 대표로 잡으므로 발행기가 표지를
// 대표로 다시 지정하고, 그게 확인되지 않으면 글자 문구로 되돌린다(naver-publisher·naver-worker).

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { sharedDataPath } from "./account-context";

const WIDTH = 900;
const HEIGHT = 200;
const FONT_SIZE = 33;

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

let fontCache: string | null = null;
function fontDataUri(): string {
  if (fontCache !== null) return fontCache;
  try {
    fontCache = `data:font/otf;base64,${fs.readFileSync(path.join(process.cwd(), "assets", "fonts", "Pretendard-Black.otf")).toString("base64")}`;
  } catch {
    fontCache = "";
  }
  return fontCache;
}

/** 문구를 쉼표 뒤에서 두 줄로 나눈다(쉼표가 없으면 가운데 어절에서). */
export function splitDisclosure(text: string): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  const comma = clean.indexOf(",");
  if (comma > 0 && comma < clean.length - 2) return [clean.slice(0, comma + 1).trim(), clean.slice(comma + 1).trim()];
  const words = clean.split(" ");
  if (words.length < 4) return [clean];
  const half = Math.ceil(words.length / 2);
  return [words.slice(0, half).join(" "), words.slice(half).join(" ")];
}

export async function renderDisclosureBanner(text: string): Promise<Buffer> {
  const lines = splitDisclosure(text);
  const lineHeight = Math.round(FONT_SIZE * 1.55);
  const blockTop = Math.round((HEIGHT - lineHeight * lines.length) / 2);
  const uri = fontDataUri();
  const fontFace = uri ? `@font-face { font-family: 'Pretendard'; src: url('${uri}') format('opentype'); font-weight: 900; }` : "";
  const texts = lines.map((line, index) =>
    `<text x="${WIDTH / 2}" y="${blockTop + lineHeight * index + Math.round(FONT_SIZE * 1.1)}" text-anchor="middle" font-family="Pretendard, 'Apple SD Gothic Neo', sans-serif" font-weight="900" font-size="${FONT_SIZE}" fill="#374151">${escapeXml(line)}</text>`);
  // 본문과 구분되는 옅은 회색 바탕 + 테두리. 모바일(폭 390)로 줄어도 14px쯤으로 읽힌다.
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <defs><style>${fontFace}</style></defs>
  <rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="#FFFFFF"/>
  <rect x="6" y="6" width="${WIDTH - 12}" height="${HEIGHT - 12}" rx="18" fill="#F3F4F6" stroke="#D1D5DB" stroke-width="2"/>
  ${texts.join("\n  ")}
</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** 배너 파일 경로 — 없으면 만든다. 문구가 바뀌면 파일 이름(해시)이 달라져 새로 만든다. 실패하면 null(글자 문구로). */
export async function ensureDisclosureBanner(text: string): Promise<string | null> {
  try {
    const hash = crypto.createHash("sha1").update(`v1:${WIDTH}x${HEIGHT}:${text}`).digest("hex").slice(0, 10);
    const file = sharedDataPath(path.join("disclosure-banners", `disclosure-${hash}.png`));
    if (fs.existsSync(file) && fs.statSync(file).size > 1000) return file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, await renderDisclosureBanner(text));
    fs.renameSync(tmp, file);
    return file;
  } catch (error) {
    console.warn("[disclosure-banner] 배너를 만들지 못했습니다 — 글자 문구로 넣습니다:", error instanceof Error ? error.message : error);
    return null;
  }
}
