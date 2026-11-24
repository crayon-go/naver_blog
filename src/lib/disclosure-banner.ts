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

// 2026-11-23 사용자: "본문 이미지들보다 너무 커, 보고 바로 돌아나갈 것 같다" — 900×200·Black 33px 배너가 문서 전체
// 너비(content-fit)로 떴다. SE3는 원본 폭을 그대로 표시 폭으로 쓴다(공개 글 실측: 640px 배너 → max-width 640px,
// 1024px 사진 → 664px). 11-23에 640×92로 줄였지만 사진(664)과 폭이 거의 같아 여전히 크다(11-24 사용자) →
// 사진 폭의 2/3쯤인 420×60, 글씨 14px(본문 15px보다 작게). 모바일은 원래 화면 폭(약 360)에 맞춰 줄어 크기가 같다.
const WIDTH = 420;
const HEIGHT = 60;
const FONT_SIZE = 14;
const FONT_FAMILY = "'Apple SD Gothic Neo', 'Noto Sans KR', 'Malgun Gothic', sans-serif";

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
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
  const lineHeight = Math.round(FONT_SIZE * 1.5);
  const blockTop = Math.round((HEIGHT - lineHeight * lines.length) / 2);
  const texts = lines.map((line, index) =>
    `<text x="${WIDTH / 2}" y="${blockTop + lineHeight * index + Math.round(FONT_SIZE * 1.05)}" text-anchor="middle" font-family="${FONT_FAMILY}" font-weight="500" font-size="${FONT_SIZE}" fill="#6B7280">${escapeXml(line)}</text>`);
  // 본문과 구분되는 아주 옅은 회색 바탕 + 가는 테두리 — 눈에 띄는 광고판이 아니라 안내 한 줄처럼.
  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="#FFFFFF"/>
  <rect x="2" y="2" width="${WIDTH - 4}" height="${HEIGHT - 4}" rx="8" fill="#F7F7F8" stroke="#E5E7EB" stroke-width="1.5"/>
  ${texts.join("\n  ")}
</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** 배너 파일 경로 — 없으면 만든다. 문구가 바뀌면 파일 이름(해시)이 달라져 새로 만든다. 실패하면 null(글자 문구로). */
export async function ensureDisclosureBanner(text: string): Promise<string | null> {
  try {
    const hash = crypto.createHash("sha1").update(`v3:${WIDTH}x${HEIGHT}:${text}`).digest("hex").slice(0, 10);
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
