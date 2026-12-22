// 대표 이미지 자막 문구 — 제목 전문 대신 짧은 두 줄(키워드 줄 + 끌리는 줄).
//
// 배경(2026-11-04 검토): 제목 30자 이상을 3줄에 꽉 채워 "목 / 칼칼한"처럼 말 중간에서 끊겼고,
// 강조색은 의미와 무관하게 가운데 줄에 칠해졌다. 홈피드 썸네일은 작게 보이므로 한눈에 읽히는
// 두 줄이 낫다. 문구는 제목 모델이 쓰고, 형식이 틀리면 제목에서 기계적으로 만든다.

import { CONTENT_STUDIO_MODEL_ID, createWithMinThinking } from "./anthropic";

export interface ThumbnailCopy {
  lines: [string, string];
  // 강조색으로 칠할 말(키워드). 두 줄 어디에도 없으면 강조 없음.
  accent: string;
  source: "model" | "fallback";
}

const MAX_LINE = 11;
const BANNED = /충격|경악|무조건|100%|완치|특효|기적|최고의|대박|[<>{}]/;

function chars(value: string): number {
  return [...value.replace(/\s+/g, "")].length;
}

function normalizeLine(value: string): string {
  return value.replace(/[“”"'`]/g, "").replace(/\s+/g, " ").trim();
}

/** 모델 응답 → 두 줄. 줄당 공백 제외 2~11자, 금지어 없음, 키워드(또는 엔티티)가 한 줄에 그대로 있어야 한다. */
export function parseThumbnailCopy(raw: string, anchors: readonly string[]): ThumbnailCopy | null {
  const pick = (tag: string) => normalizeLine(raw.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? "");
  const lines: [string, string] = [pick("line1"), pick("line2")];
  if (lines.some((line) => chars(line) < 2 || chars(line) > MAX_LINE || BANNED.test(line))) return null;
  const joined = lines.join(" ").replace(/\s+/g, "");
  const accent = anchors.find((anchor) => anchor && joined.includes(anchor.replace(/\s+/g, "")));
  if (!accent) return null;
  return { lines, accent, source: "model" };
}

/** 제목에서 기계적으로: 첫 줄 = 쉼표 앞(또는 키워드), 둘째 줄 = 나머지 앞부분을 어절 단위로 11자 안에서. */
export function fallbackThumbnailCopy(title: string, keyword?: string | null): ThumbnailCopy {
  const clean = normalizeLine(title.replace(/[!?]/g, ""));
  const [head, ...rest] = clean.split(/[,，]/);
  const first = chars(head) <= MAX_LINE ? head.trim() : (keyword?.trim() || head.trim().split(" ").slice(0, 2).join(" "));
  const remainder = (rest.join(" ").trim() || clean.replace(first, "").trim()).split(" ");
  let second = "";
  for (const word of remainder) {
    const next = second ? `${second} ${word}` : word;
    if (chars(next) > MAX_LINE) break;
    second = next;
  }
  const accent = keyword?.trim() && clean.includes(keyword.trim()) ? keyword.trim() : first;
  return { lines: [first, second || first], accent, source: "fallback" };
}

// 홈판 갈래(content-track.ts)의 자막 — 검색어 줄 대신 제목의 상황과 결과를 두 줄로 줄인다.
// 건강판에 뜬 글의 자막이 이 꼴이다("매일 뒤꿈치 들고 양치질 / 한 달 후 생기는 일", "가난을 부르는 / 소비 습관 3가지").
export function buildFeedThumbnailCopyPrompt(title: string): string {
  return [
    `글 제목: ${title}`,
    "",
    "네이버 메인 추천 피드에 작게 보일 대표 이미지(정사각형)에 크게 얹을 자막 두 줄을 쓰세요. 제목을 두 줄로 줄인 것입니다.",
    "- 1줄: 제목 앞부분의 대상·상황·행동(공백 빼고 11자 이내). 예: \"뒤꿈치 들고 양치\", \"50대 단톡방 피로\".",
    "- 2줄: 제목이 약속한 결과나 숫자(공백 빼고 11자 이내). 예: \"한 달 후 생기는 일\", \"마음 덜 쓰는 4가지\".",
    "- 제목에 있는 낱말로만 씁니다. 제목에 없는 숫자·효과를 만들지 않습니다. 과장(충격·무조건·완치·특효) 금지. 물음표·느낌표는 쓰지 않습니다.",
    "출력: <line1>첫 줄</line1><line2>둘째 줄</line2> 만 출력합니다.",
  ].join("\n");
}

export function buildThumbnailCopyPrompt(title: string, keyword: string): string {
  return [
    `글 제목: ${title}`,
    `핵심 키워드: ${keyword}`,
    "",
    "네이버 블로그 대표 이미지(정사각형 썸네일)에 크게 얹을 자막 두 줄을 쓰세요. 홈 피드에서 작게 보이므로 한눈에 읽혀야 합니다.",
    "- 1줄: 핵심 키워드를 그대로 담은 말(공백 빼고 11자 이내). 예: \"모과차 효능\", \"왼쪽 눈떨림\".",
    "- 2줄: 글을 눌러 보고 싶게 만드는 짧은 말(공백 빼고 11자 이내). 제목이 약속한 답을 압축합니다. 예: \"부작용부터 보세요\", \"피곤 탓만은 아니에요\", \"이 순서로 고르세요\".",
    "- 제목에 없는 숫자·효과를 만들지 않습니다. 과장(충격·무조건·완치·특효) 금지. 물음표·느낌표는 쓰지 않습니다.",
    "출력: <line1>첫 줄</line1><line2>둘째 줄</line2> 만 출력합니다.",
  ].join("\n");
}

export type AskCopyModel = (prompt: string) => Promise<string>;

const defaultAsk: AskCopyModel = async (prompt) => {
  const res = await createWithMinThinking(
    { model: CONTENT_STUDIO_MODEL_ID, max_tokens: 2000, messages: [{ role: "user", content: prompt }] },
    { timeout: 30_000, maxRetries: 1 }
  );
  return res.content.filter((block) => block.type === "text").map((block) => (block as { text: string }).text).join("");
};

export async function generateThumbnailCopy(
  title: string,
  keyword?: string | null,
  entity?: string | null,
  ask: AskCopyModel = defaultAsk,
  options: { track?: "search" | "homefeed" } = {},
): Promise<ThumbnailCopy> {
  const query = keyword?.trim() || title.split(/[,，]/)[0].trim();
  const feed = options.track === "homefeed";
  // 홈판 자막은 검색어가 꼭 들어가지 않는다 — 제목의 낱말 하나만 그대로 있으면 된다(강조색은 그 낱말에).
  const titleWords = feed ? normalizeLine(title).split(/[\s,，]+/).filter((word) => chars(word) >= 2) : [];
  const anchors = [query, entity?.trim() ?? "", query.split(/\s+/)[0], ...titleWords].filter(Boolean);
  try {
    const parsed = parseThumbnailCopy(await ask(feed ? buildFeedThumbnailCopyPrompt(title) : buildThumbnailCopyPrompt(title, query)), anchors);
    if (parsed) return parsed;
  } catch (error) {
    console.warn("[thumbnail-copy] 자막 문구 생성 실패, 제목에서 만듦:", error instanceof Error ? error.message.slice(0, 120) : error);
  }
  return fallbackThumbnailCopy(title, keyword);
}
