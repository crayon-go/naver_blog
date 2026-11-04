import type { TrendItem } from "./trends";

export const LIVE_TRENDS_URL = "https://trends.google.com/trending/rss?geo=KR";
const RELEVANT = /건강|독감|감기|예방접종|검진|식중독|식품|리콜|미세먼지|꽃가루|폭염|한파|장마|난방|전기요금|김장|수면|영양|혈당|혈압|치매|연금|돌봄|장기요양|세탁|곰팡이/;

export function parseLiveTrends(xml: string, now = new Date()): TrendItem[] {
  const decode = (value: string) => value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/<[^>]*>/g, "").trim();
  const out: TrendItem[] = [];
  for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const pick = (tag: string) => decode(match[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1] ?? "");
    const text = pick("title");
    const publishedAt = new Date(pick("pubDate"));
    const age = now.getTime() - publishedAt.getTime();
    if (!text || text.length > 80 || !RELEVANT.test(text) || !Number.isFinite(age) || age < -3600_000 || age > 48 * 3600_000) continue;
    out.push({ source: "google", text, meta: `한국 실시간 검색 · ${publishedAt.toISOString()} · ${LIVE_TRENDS_URL}` });
  }
  return out.slice(0, 20);
}

export async function fetchLiveTrends(): Promise<TrendItem[]> {
  const response = await fetch(LIVE_TRENDS_URL, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`Google Trends RSS HTTP ${response.status}`);
  const xml = await response.text();
  if (!xml.includes("<rss")) throw new Error("Google Trends RSS 응답 형식 오류");
  return parseLiveTrends(xml);
}
