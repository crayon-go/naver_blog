// data/benchmark-blog.json을 집계해 카테고리별/전체 통계 출력.
import fs from "node:fs";

interface M {
  category: string;
  title: string;
  titleLen: number;
  commentCount: number;
  bodyCharsNoSpace: number;
  bodyCharsWithSpace: number;
  textParagraphs: number;
  emptyParagraphs: number;
  avgParaLen: number;
  medianParaLen: number;
  maxParaLen: number;
  longLines: number;
  images: number;
  stickers: number;
  quotations: number;
  oglinks: number;
  tables: number;
  headings: number;
  components: number;
  imagePositionBuckets: number[];
  firstComponentIsImage: boolean;
  hasGreeting: boolean;
  hasAffiliate: boolean;
}

const data = JSON.parse(fs.readFileSync("data/benchmark-blog.json", "utf8")) as M[];

function stats(nums: number[]) {
  const s = [...nums].sort((a, b) => a - b);
  const sum = s.reduce((a, b) => a + b, 0);
  const avg = sum / s.length;
  const median = s[Math.floor(s.length / 2)];
  return { min: s[0], max: s[s.length - 1], avg: Math.round(avg * 10) / 10, median };
}

function report(label: string, rows: M[]) {
  const body = stats(rows.map((r) => r.bodyCharsNoSpace));
  const para = stats(rows.map((r) => r.textParagraphs));
  const img = stats(rows.map((r) => r.images));
  const apl = stats(rows.map((r) => r.avgParaLen));
  const mpl = stats(rows.map((r) => r.medianParaLen));
  const maxpl = stats(rows.map((r) => r.maxParaLen));
  const longl = stats(rows.map((r) => r.longLines));
  const tlen = stats(rows.map((r) => r.titleLen));
  const quo = stats(rows.map((r) => r.quotations));
  const stk = stats(rows.map((r) => r.stickers));
  const ogl = stats(rows.map((r) => r.oglinks));
  const cmt = stats(rows.map((r) => r.commentCount));
  // 글당 사진 1장당 텍스트 문단 수 (사진 간격)
  const imgGap = stats(rows.map((r) => (r.images ? r.textParagraphs / r.images : 0)));
  const greeting = rows.filter((r) => r.hasGreeting).length;
  const affiliate = rows.filter((r) => r.hasAffiliate).length;
  const firstImg = rows.filter((r) => r.firstComponentIsImage).length;

  console.log(`\n========== ${label} (n=${rows.length}) ==========`);
  console.log(`본문 글자수(공백제외): 평균 ${body.avg} / 중앙 ${body.median} / 범위 ${body.min}~${body.max}`);
  console.log(`텍스트 문단 수:        평균 ${para.avg} / 중앙 ${para.median} / 범위 ${para.min}~${para.max}`);
  console.log(`문단당 평균 글자수:    평균 ${apl.avg} / 중앙 ${apl.median}`);
  console.log(`문단 글자수 중앙값:    평균 ${mpl.avg} / 중앙 ${mpl.median}`);
  console.log(`가장 긴 문단(자):      평균 ${maxpl.avg} / 최대 ${maxpl.max}`);
  console.log(`40자 초과 문단 수:     평균 ${longl.avg} / 최대 ${longl.max}`);
  console.log(`사진 수:               평균 ${img.avg} / 중앙 ${img.median} / 범위 ${img.min}~${img.max}`);
  console.log(`사진 1장당 문단 수:    평균 ${imgGap.avg} (≈ 사진 간격)`);
  console.log(`인용구 박스 수:        평균 ${quo.avg} / 최대 ${quo.max}`);
  console.log(`스티커 수:             평균 ${stk.avg} / 최대 ${stk.max}`);
  console.log(`외부링크(oglink) 수:   평균 ${ogl.avg} / 최대 ${ogl.max}`);
  console.log(`제목 길이(자):         평균 ${tlen.avg} / 범위 ${tlen.min}~${tlen.max}`);
  console.log(`댓글 수:               평균 ${cmt.avg} / 최대 ${cmt.max}`);
  console.log(`"안녕하세요" 인사:     ${greeting}/${rows.length} (${Math.round((greeting / rows.length) * 100)}%)`);
  console.log(`제휴/수수료 고지:      ${affiliate}/${rows.length} (${Math.round((affiliate / rows.length) * 100)}%)`);
  console.log(`첫머리에 사진:         ${firstImg}/${rows.length} (${Math.round((firstImg / rows.length) * 100)}%)`);
}

// 전체
report("전체", data);

// 카테고리별
const cats = [...new Set(data.map((d) => d.category))];
for (const c of cats) report(c, data.filter((d) => d.category === c));

// 이미지 위치 분포 (전체 합산)
const totalBuckets = new Array(10).fill(0);
for (const d of data) d.imagePositionBuckets.forEach((v, i) => (totalBuckets[i] += v));
const totalImg = totalBuckets.reduce((a, b) => a + b, 0);
console.log(`\n========== 사진 위치 분포 (본문 0%→100% 10등분) ==========`);
totalBuckets.forEach((v, i) => {
  const pct = Math.round((v / totalImg) * 100);
  console.log(`${i * 10}~${i * 10 + 10}%: ${"#".repeat(pct)} ${pct}% (${v}장)`);
});

// 제목 패턴 분석
console.log(`\n========== 제목 패턴 ==========`);
const titles = data.map((d) => d.title);
const q = titles.filter((t) => /\?/.test(t)).length;
const comma = titles.filter((t) => /,/.test(t)).length;
const num = titles.filter((t) => /\d/.test(t)).length;
const fiveTypes = titles.filter((t) => /\d가지|\d가지|TOP|톱/.test(t)).length;
const hyo = titles.filter((t) => /(요|다|니다)[.?]?$/.test(t.trim())).length;
const keywords = ["효능", "부작용", "원인", "방법", "후기", "추천", "정리", "칼로리", "증상", "알아봐"];
console.log(`물음표(?) 포함:    ${q}/${titles.length} (${Math.round((q / titles.length) * 100)}%)`);
console.log(`쉼표(,) 포함:      ${comma}/${titles.length} (${Math.round((comma / titles.length) * 100)}%)`);
console.log(`숫자 포함:         ${num}/${titles.length} (${Math.round((num / titles.length) * 100)}%)`);
console.log(`"N가지/TOP" 포함:  ${fiveTypes}/${titles.length}`);
console.log(`종결어미로 끝남:   ${hyo}/${titles.length}`);
console.log(`키워드 빈도:`);
for (const k of keywords) {
  const cnt = titles.filter((t) => t.includes(k)).length;
  if (cnt) console.log(`   ${k}: ${cnt}`);
}
