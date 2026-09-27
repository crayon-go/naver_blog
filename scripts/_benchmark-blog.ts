// 벤치마크 블로그 수집/분석 — 같은 분야 상위 블로그의 글 구조를 실측한다.
// 카테고리별 글 목록을 받아 각 글의 본문을 열고 구조 지표를 추출한다.
// 출력: data/benchmark-blog.json
//
// 대상 블로그는 남의 블로그이므로 코드에 박지 않는다(저장소를 공개하면 그 사람을
// 지목하는 셈이다). 실행할 때 환경변수로 넘긴다:
//   BENCHMARK_BLOG_ID=<blogId> BENCHMARK_CATEGORIES='건강 리뷰:23,리빙 정보:33' \
//     npx tsx scripts/_benchmark-blog.ts
import "./_account-arg";
import { chromium, type BrowserContext } from "playwright";
import { chromiumLaunchOptions } from "../src/lib/browser-ua";
import fs from "node:fs/promises";
import path from "node:path";

const BLOG_ID = process.env.BENCHMARK_BLOG_ID?.trim();
if (!BLOG_ID) {
  console.error("BENCHMARK_BLOG_ID 환경변수가 필요합니다. 예: BENCHMARK_BLOG_ID=someblog npx tsx scripts/_benchmark-blog.ts");
  process.exit(1);
}
const MAX_PER_CAT = 15; // 카테고리당 분석할 글 수
// "이름:카테고리번호" 목록. 블로그마다 카테고리 번호가 달라 대상과 함께 넘겨야 한다.
const CATS = (process.env.BENCHMARK_CATEGORIES ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const at = entry.lastIndexOf(":");
    const no = Number(entry.slice(at + 1));
    if (at < 0 || !Number.isInteger(no)) throw new Error(`BENCHMARK_CATEGORIES 형식 오류: ${entry} (이름:번호)`);
    return { name: entry.slice(0, at).trim(), no };
  });
if (CATS.length === 0) {
  console.error("BENCHMARK_CATEGORIES 환경변수가 필요합니다. 예: BENCHMARK_CATEGORIES='건강 리뷰:23,리빙 정보:33'");
  process.exit(1);
}

interface PostListItem {
  logNo: string;
  title: string;
  addDate: string;
  commentCount: string;
}

interface PostMetrics {
  category: string;
  logNo: string;
  title: string;
  titleLen: number;
  addDate: string;
  commentCount: number;
  bodyCharsNoSpace: number;
  bodyCharsWithSpace: number;
  textParagraphs: number; // 비어있지 않은 텍스트 문단 수
  emptyParagraphs: number; // 빈 줄(간격용) 수
  avgParaLen: number; // 비어있지 않은 문단 평균 글자수
  medianParaLen: number;
  maxParaLen: number;
  longLines: number; // 40자 초과 문단 수
  images: number;
  stickers: number;
  quotations: number;
  oglinks: number;
  tables: number;
  videos: number;
  headings: number;
  components: number;
  // 이미지 위치: 본문을 10등분했을 때 각 이미지가 몇 번째 구간(0~9)에 있는지
  imagePositionBuckets: number[];
  firstComponentIsImage: boolean;
  hasGreeting: boolean; // "안녕하세요" 인사
  hasAffiliate: boolean; // 제휴/수수료 고지
}

// 네이버 응답 JSON에는 title 등에 \' 같은 비표준 이스케이프가 섞여 있어 JSON.parse가 실패한다.
// 유효한 JSON 이스케이프(\" \\ \/ \b \f \n \r \t \uXXXX)가 아닌 \X는 백슬래시를 떼어낸다.
function sanitizeJson(s: string): string {
  return s.replace(/\\(.)/g, (m, c) => ('"\\/bfnrtu'.includes(c) ? m : c));
}

// 브라우저 안에서 실행될 본문 분석 코드(문자열). 즉시실행 함수로 객체를 반환한다.
const EVAL_BODY = `(() => {
  const ZWS = String.fromCharCode(8203); // zero-width space (네이버 빈 줄)
  const se = document.querySelector(".se-main-container");
  if (!se) return null;

  const comps = Array.prototype.slice.call(se.querySelectorAll(".se-component"));
  const count = (sel) => se.querySelectorAll(sel).length;

  const paraEls = Array.prototype.slice.call(se.querySelectorAll(".se-text-paragraph"));
  const paraLens = paraEls.map((p) => (p.textContent || "").split(ZWS).join("").trim().length);
  const nonEmpty = paraLens.filter((l) => l > 0);
  const empty = paraLens.filter((l) => l === 0).length;
  const sorted = nonEmpty.slice().sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const avg = nonEmpty.length ? nonEmpty.reduce((a, b) => a + b, 0) / nonEmpty.length : 0;

  const imageIdx = [];
  comps.forEach((c, i) => {
    if (c.querySelector(".se-image") || c.classList.contains("se-image")) imageIdx.push(i);
  });
  const buckets = [0,0,0,0,0,0,0,0,0,0];
  for (const idx of imageIdx) {
    const b = Math.min(9, Math.floor((idx / Math.max(1, comps.length)) * 10));
    buckets[b]++;
  }

  const fullText = (se.textContent || "").split(ZWS).join("");
  const headings = se.querySelectorAll(".se-section-heading, .se-quotation").length;

  return {
    bodyCharsNoSpace: fullText.replace(/\\s+/g, "").length,
    bodyCharsWithSpace: fullText.trim().length,
    textParagraphs: nonEmpty.length,
    emptyParagraphs: empty,
    avgParaLen: Math.round(avg * 10) / 10,
    medianParaLen: median,
    maxParaLen: nonEmpty.length ? Math.max.apply(null, nonEmpty) : 0,
    longLines: nonEmpty.filter((l) => l > 40).length,
    images: count(".se-image"),
    stickers: count(".se-sticker"),
    quotations: count(".se-quotation"),
    oglinks: count(".se-oglink"),
    tables: count(".se-table"),
    videos: count(".se-video, .se-vod"),
    headings: headings,
    components: comps.length,
    imagePositionBuckets: buckets,
    firstComponentIsImage: imageIdx[0] !== undefined && imageIdx[0] <= 1,
    hasGreeting: /안녕하세요/.test(fullText),
    hasAffiliate: /수수료|제휴|쿠팡 파트너스|커넥트 활동/.test(fullText),
  };
})()`;

async function fetchPostList(ctx: BrowserContext, no: number): Promise<PostListItem[]> {
  const url = `https://blog.naver.com/PostTitleListAsync.naver?blogId=${BLOG_ID}&viewdate=&currentPage=1&categoryNo=${no}&countPerPage=30`;
  const resp = await ctx.request.get(url, {
    headers: {
      Referer: `https://blog.naver.com/PostList.naver?blogId=${BLOG_ID}&categoryNo=${no}`,
      Accept: "application/json, text/plain, */*",
    },
    timeout: 30_000,
  });
  const data = JSON.parse(sanitizeJson(await resp.text())) as { postList: PostListItem[] };
  return data.postList.map((p) => ({
    logNo: p.logNo,
    title: decodeURIComponent((p.title ?? "").replace(/\+/g, " ")),
    addDate: p.addDate,
    commentCount: p.commentCount,
  }));
}

async function analyzePost(
  ctx: BrowserContext,
  category: string,
  item: PostListItem
): Promise<PostMetrics | null> {
  const page = await ctx.newPage();
  try {
    const url = `https://blog.naver.com/PostView.naver?blogId=${BLOG_ID}&logNo=${item.logNo}`;
    await page.goto(url, { waitUntil: "networkidle", timeout: 60_000 });
    // tsx(esbuild)가 evaluate 함수에 __name 헬퍼를 주입해 브라우저에서 ReferenceError가 나므로
    // 평가 본문을 문자열로 넘긴다.
    const m = (await page.evaluate(EVAL_BODY)) as Omit<
      PostMetrics,
      "category" | "logNo" | "title" | "titleLen" | "addDate" | "commentCount"
    > | null;
    if (!m) return null;
    return {
      category,
      logNo: item.logNo,
      title: item.title,
      titleLen: item.title.length,
      addDate: item.addDate,
      commentCount: Number(item.commentCount) || 0,
      ...m,
    };
  } catch (e) {
    console.error(`  x ${item.logNo}: ${e instanceof Error ? e.message : e}`);
    return null;
  } finally {
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch(chromiumLaunchOptions(true));
  const ctx = await browser.newContext({ locale: "ko-KR", timezoneId: "Asia/Seoul" });

  const all: PostMetrics[] = [];
  for (const c of CATS) {
    const list = await fetchPostList(ctx, c.no);
    const slice = list.slice(0, MAX_PER_CAT);
    console.log(`\n[${c.name}] 목록 ${list.length}개 중 ${slice.length}개 분석`);
    for (const item of slice) {
      const m = await analyzePost(ctx, c.name, item);
      if (m) {
        all.push(m);
        console.log(
          `  ok ${m.bodyCharsNoSpace}자 / 문단 ${m.textParagraphs} / 사진 ${m.images} - ${m.title.slice(0, 30)}`
        );
      }
    }
  }

  const outPath = path.join(process.cwd(), "data", "benchmark-blog.json");
  await fs.writeFile(outPath, JSON.stringify(all, null, 2), "utf8");
  console.log(`\n저장: ${outPath} (총 ${all.length}개)`);
  await browser.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
