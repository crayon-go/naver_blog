// 개편 형식(content-formats.ts) 시험 글 — 형식마다 한 편씩 오늘 기사를 근거로 써서 data/overhaul-samples/에 저장한다.
// 발행·DB 저장 없음. 실행: npx tsx --env-file=.env.local scripts/sample-format-posts.ts [형식...]
import fs from "node:fs";
import path from "node:path";
import { anthropic, DRAFT_MODEL_ID } from "../src/lib/anthropic";
import { formatSystemPrompt, overhaulCategory, type ContentFormat } from "../src/lib/content-formats";
import { gatherNewsEvidence, newsEvidenceLines } from "../src/lib/news-sources";
import { focusDraftLines } from "../src/lib/topic-focus";

const SAMPLES: { format: ContentFormat; category: string; keyword: string; news: string }[] = [
  { format: "issue", category: "연예·방송::스타 소식", keyword: "지예은 바타 결혼식", news: "지예은 바타 결혼식" },
  { format: "info", category: "연예·방송::드라마·OTT", keyword: "천천히 강렬하게 등장인물", news: "천천히 강렬하게 넷플릭스" },
  { format: "money", category: "이슈·뉴스::정부지원금", keyword: "근로장려금 지급일", news: "근로장려금 지급" },
  { format: "apptech", category: "경제·재테크::앱테크·이벤트", keyword: "케이뱅크 돈나무 키우기", news: "케이뱅크 돈나무" },
  { format: "guide", category: "IT·AI::AI 서비스", keyword: "메타 뮤즈 사용법", news: "메타 뮤즈 사용법" },
];

async function main() {
  const only = process.argv.slice(2);
  const outDir = path.join(process.cwd(), "data", "overhaul-samples");
  fs.mkdirSync(outDir, { recursive: true });
  const now = new Date();
  const today = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", weekday: "short" }).format(now);
  await Promise.all(SAMPLES.filter((sample) => only.length === 0 || only.includes(sample.format)).map(async (sample) => {
    const evidence = await gatherNewsEvidence(sample.news, { max: 4, days: 7, now });
    const system = formatSystemPrompt(sample.category, "시험 블로그")!;
    const user = [
      `오늘: ${today}`,
      `카테고리: ${overhaulCategory(sample.category)!.key}`,
      `검색어(키워드): ${sample.keyword}`,
      "",
      ...newsEvidenceLines(evidence),
      ...focusDraftLines({ title: sample.keyword, keyword: sample.keyword }, now),
      "",
      "위 형식으로 글을 써 주세요.",
    ].join("\n");
    const started = Date.now();
    const message = await anthropic().messages.stream({ model: DRAFT_MODEL_ID, max_tokens: 40000, system, messages: [{ role: "user", content: user }] }).finalMessage();
    const text = message.content.find((block) => block.type === "text");
    const raw = text && text.type === "text" ? text.text : `(응답 없음: ${message.stop_reason})`;
    const body = raw.match(/<body>([\s\S]*?)<\/body>/)?.[1]?.trim() ?? raw;
    const title = raw.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim() ?? "";
    const tags = raw.match(/<tags>([\s\S]*?)<\/tags>/)?.[1]?.trim() ?? "";
    const chars = body.replace(/\s/g, "").length;
    const file = path.join(outDir, `${sample.format}.md`);
    fs.writeFileSync(file, `# ${title}\n\n태그: ${tags}\n\n근거 기사 ${evidence.length}건(본문 ${evidence.filter((item) => item.fullText).length})\n\n---\n\n${body}\n`);
    console.log(`${sample.format.padEnd(8)} ${chars}자 · 소제목 ${(body.match(/^## /gm) ?? []).length} · ${Math.round((Date.now() - started) / 1000)}초 · ${title}`);
  }));
}

main().catch((error) => { console.error(error); process.exit(1); });
