import { blogSignature, greeting } from "./blog-identity";
import { inferTopicIntent } from "./topic-strategy";
import { getExperienceProfile, inspectExperienceComposition } from "./experience-archetypes";
import type { TopicBlueprintShadow } from "./topic-universe";

export interface TitleCandidate {
  title: string;
  score: number;
  reason: string;
}

export interface QualityCheck {
  label: string;
  status: "good" | "warn" | "bad";
  message: string;
}

export interface DraftQualityReport {
  overallScore: number;
  titleScore: number;
  hookScore: number;
  safetyScore: number;
  readabilityScore: number;
  titleCandidates: TitleCandidate[];
  checks: QualityCheck[];
  recommendations: string[];
}

const OVERCLAIM_RE = /(완치|기적|암\s*치료|100%\s*(효과|개선|완화)|하루만에|싹 사라)/;
const SOURCE_RE = /(식약처|질병관리청|보건복지부|국민건강보험|학회|공식 자료|자료에 따르면|연구에 따르면|보고서|가이드라인)/;
const MEDICAL_RE = /(통증|증상|질환|병원|전문의|약|영양제|복용|혈당|혈압|콜레스테롤|암|염증|치료|진단)/;
const HOOK_WORDS = ["원인", "효능", "부작용", "방법", "이유", "주의", "관리", "보관", "먹는 법", "좋은"];

function clamp(n: number): number {
  return Math.max(1, Math.min(100, Math.round(n)));
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function cleanTitle(s: string): string {
  return s.replace(/[·]/g, " ").replace(/\s+/g, " ").trim();
}

function titleLengthScore(title: string): number {
  const len = title.replace(/\s/g, "").length;
  if (len >= 18 && len <= 32) return 28;
  if (len >= 14 && len <= 38) return 20;
  return 10;
}

function scoreTitle(title: string, keyword: string | null): { score: number; reason: string } {
  let score = titleLengthScore(title);
  const reasons: string[] = [];
  const normalized = title.replace(/\s+/g, "");
  const key = keyword?.replace(/\s+/g, "") ?? "";

  if (key && normalized.includes(key)) {
    score += 22;
    reasons.push("키워드 포함");
  }
  const hook = HOOK_WORDS.find((word) => title.includes(word));
  if (hook) {
    score += 18;
    reasons.push(`${hook} 의도`);
  }
  if (/\d/.test(title)) {
    score += 8;
    reasons.push("숫자 후킹");
  }
  if (/[?]/.test(title) || /(왜|이유|주의|좋은)/.test(title)) {
    score += 8;
    reasons.push("궁금증 유도");
  }
  if (OVERCLAIM_RE.test(title)) {
    score -= 35;
    reasons.push("과장 위험");
  }

  return { score: clamp(score), reason: reasons.join(" · ") || "기본형" };
}

export function buildTitleCandidates(input: {
  title: string;
  keyword: string | null;
  topicTitle?: string | null;
  bodyMd: string;
}): TitleCandidate[] {
  const keyword = input.keyword?.trim() || cleanTitle(input.title).split(" ").slice(0, 2).join(" ");
  const intent = inferTopicIntent(input.title, input.keyword);
  const base = keyword.replace(/\s+/g, " ").trim();
  const methodTitle = /(법|방법|요령|팁)$/.test(base)
    ? `${base}, 놓치기 쉬운 체크포인트`
    : `${base} 방법, 집에서 쉽게 관리하는 법`;
  const candidates = unique([
    cleanTitle(input.title),
    intent === "benefit" ? `${withWord(base, "효능")} 부작용, 중년이 먹기 전 확인` : "",
    intent === "cause" ? `${withWord(base, "원인")} 5가지, 그냥 넘기면 안 되는 경우` : "",
    intent === "how_to" ? methodTitle : "",
    intent === "storage" ? `${withWord(base, "보관방법")}, 오래 두고 먹는 요령` : "",
    intent === "side_effect" ? `${withWord(base, "부작용")}과 주의할 사람` : "",
    `${base}, 자주 묻는 질문부터 확인해보세요`,
    input.topicTitle ? cleanTitle(input.topicTitle) : "",
  ].filter(Boolean).map(cleanTitle));

  return candidates
    .map((title) => {
      const scored = scoreTitle(title, input.keyword);
      return { title, score: scored.score, reason: scored.reason };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

function countMatches(s: string, re: RegExp): number {
  return [...s.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))].length;
}

function inspectMarkdownContract(body: string): {
  h2: { title: string; index: number }[];
  quoteCount: number;
  validFences: boolean;
} {
  const h2: { title: string; index: number }[] = [];
  let quoteCount = 0;
  let activeFence: string | null = null;
  let validFences = true;
  let offset = 0;
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    const opening = trimmed.match(/^:::(quote|tip|warn|info)$/);
    if (opening) {
      if (activeFence) validFences = false;
      else {
        activeFence = opening[1];
        if (activeFence === "quote") quoteCount++;
      }
    } else if (trimmed === ":::") {
      if (!activeFence) validFences = false;
      activeFence = null;
    } else if (!activeFence) {
      const heading = line.match(/^##\s+(.+)$/);
      if (heading && !line.startsWith("###")) h2.push({ title: heading[1].trim(), index: offset });
    }
    offset += line.length + 1;
  }
  if (activeFence) validFences = false;
  return { h2, quoteCount, validFences };
}

// 키워드가 이미 그 단어로 끝나면 다시 붙이지 않는다("마른기침 원인 원인 5가지" 방지).
function withWord(base: string, word: string): string {
  return base.replace(/\s+/g, "").endsWith(word) ? base : `${base} ${word}`;
}

function firstContentLines(md: string, limit: number): string[] {
  // 인사말은 계정 설정(NAVER_BLOG_GREETING)으로 바뀔 수 있다 — 고정 문구로 거르면 다른 인사말이 본문으로 잡힌다.
  const greetingLines = new Set(greeting().split("\n").map((line) => line.trim()).filter(Boolean));
  return md
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith(":::") && !greetingLines.has(line) && !line.includes(blogSignature()))
    .slice(0, limit);
}

function recommendationFor(check: QualityCheck): string | null {
  if (check.status === "good") return null;
  switch (check.label) {
    case "소제목 구조":
      return "소제목을 4~7개로 조정해 모바일에서 훑어보기 쉽게 만드세요.";
    case "H2 청사진":
      return "확정된 H2 제목·순서와 섹션별 인용구 수를 구조 계획에 맞추세요.";
    case "시각적 호흡":
      return "본문 중간의 :::quote 인용구를 계약 수량(기본 3~5개)에 맞추세요.";
    case "경험 구성":
      return "선택된 경험 유형에 맞게 도입 계기, 본문 경험 장면 2개, 마무리 판단을 연결하세요.";
    case "체크리스트 계약":
      return "마지막 H2 바로 앞 섹션에 3개 이상의 목록형 체크리스트를 넣으세요.";
    case "마무리 계약":
      return "마지막 H2 제목에 '마무리'를 넣고 경험에서 얻은 판단으로 끝내세요.";
    case "마크다운 블록":
      return ":::quote/tip/warn/info 블록의 열기와 닫기를 맞추고 중첩하지 마세요.";
    case "본문 분량":
      return "본문은 공백 제외 1,200~2,200자 안에서 핵심만 유지하세요.";
    case "첫 5줄 후킹":
      return "첫 5줄 안에 검색 키워드, 독자 상황, 이 글에서 얻을 답을 넣으세요.";
    case "근거/안전":
      return "건강 주장에는 식약처·질병관리청·전문의·병원 자료 같은 근거 표현을 자연스럽게 넣으세요.";
    case "과장 표현":
      return "완치·100%·하루만에 같은 단정 표현은 완화된 표현으로 바꾸세요.";
    case "AI 티 패턴":
      return "구어 어미(~더라고요) 남발·첫째/둘째 나열·연결어미 뒤 쉼표를 정리해 사람 글 리듬으로 바꾸세요.";
    default:
      return null;
  }
}

export function analyzeDraftQuality(input: {
  title: string;
  keyword: string | null;
  topicTitle?: string | null;
  bodyMd: string;
  metaDescription?: string | null;
  blueprint?: Pick<TopicBlueprintShadow, "experienceArchetype" | "structureArchetype"> | null;
}): DraftQualityReport {
  const body = input.bodyMd ?? "";
  const bodyNoSpace = body.replace(/\s+/g, "");
  const title = cleanTitle(input.title);
  const titleResult = scoreTitle(title, input.keyword);
  const checks: QualityCheck[] = [];
  const markdownContract = inspectMarkdownContract(body);

  const h2Count = markdownContract.h2.length;
  const expectedH2 = input.blueprint?.structureArchetype.h2Count;
  const h2Difference = expectedH2 == null ? null : Math.abs(h2Count - expectedH2);
  checks.push({
    label: "소제목 구조",
    status: h2Difference == null
      ? h2Count >= 4 && h2Count <= 7 ? "good" : h2Count === 3 || h2Count === 8 ? "warn" : "bad"
      : h2Difference === 0 ? "good" : "bad",
    message: expectedH2 == null ? `소제목 ${h2Count}개` : `소제목 ${h2Count}개 / 계약 ${expectedH2}개`,
  });

  const sectionPlan = input.blueprint?.structureArchetype.sectionPlan;
  if (sectionPlan) {
    // 계획의 H2 제목은 역할 예시다 — 작성 모델이 주제에 맞게 새로 쓰므로 개수·마무리 위치·섹션별 인용구 배치만 맞춘다.
    const actualHeadings = markdownContract.h2.map((heading) => heading.title);
    const expectedCount = sectionPlan.sections.length;
    const headingsMatch = actualHeadings.length === expectedCount &&
      actualHeadings.at(-1) === sectionPlan.sections.at(-1)?.heading;
    const sectionQuotesMatch = headingsMatch && markdownContract.h2.every((heading, index) => {
      const section = body.slice(heading.index, markdownContract.h2[index + 1]?.index ?? body.length);
      return countMatches(section, /^:::quote$/m) === sectionPlan.sections[index].quoteCount;
    });
    checks.push({
      label: "H2 청사진",
      status: headingsMatch && sectionQuotesMatch ? "good" : "bad",
      message: !headingsMatch
        ? "확정된 H2 개수 또는 마무리 위치와 다름"
        : sectionQuotesMatch ? `H2 ${expectedCount}개와 섹션별 인용구 배치 일치` : "섹션별 인용구 수와 다름",
    });
  }

  const quoteCount = markdownContract.quoteCount;
  const expectedQuotes = input.blueprint?.structureArchetype.quoteCount;
  const quoteDifference = expectedQuotes == null ? null : Math.abs(quoteCount - expectedQuotes);
  checks.push({
    label: "시각적 호흡",
    status: quoteDifference == null
      ? quoteCount >= 3 && quoteCount <= 5 ? "good" : quoteCount === 2 || quoteCount === 6 ? "warn" : "bad"
      : quoteDifference === 0 ? "good" : "bad",
    message: expectedQuotes == null ? `인용구 ${quoteCount}개` : `인용구 ${quoteCount}개 / 계약 ${expectedQuotes}개`,
  });
  checks.push({
    label: "마크다운 블록",
    status: markdownContract.validFences ? "good" : "bad",
    message: markdownContract.validFences ? "강조 블록 열기·닫기 정상" : "중첩되거나 닫히지 않은 강조 블록이 있음",
  });

  const experienceProfile = input.blueprint ? getExperienceProfile(input.blueprint.experienceArchetype) : null;
  if (experienceProfile) {
    const experience = inspectExperienceComposition(body, experienceProfile);
    checks.push({ label: "경험 구성", status: experience.status, message: experience.message });
  } else {
    const broadExperience = /(나는|내가|저는|제가|직접|해봤|써봤|먹어봤|겪었|느꼈|기록했|비교했)/.test(body);
    checks.push({
      label: "경험 구성",
      status: broadExperience ? "warn" : "bad",
      message: broadExperience ? "경험 표지는 있으나 선택된 경험 Profile이 없어 넓게 확인했습니다." : "직접 경험 표지가 없습니다.",
    });
  }

  if (input.blueprint) {
    const headings = markdownContract.h2;
    const preClosing = headings.length >= 2
      ? body.slice(headings.at(-2)!.index, headings.at(-1)!.index)
      : "";
    const checklistCount = countTrailingChecklistItems(preClosing);
    checks.push({
      label: "체크리스트 계약",
      status: checklistCount >= 3 && checklistCount <= 5 ? "good" : "bad",
      message: `마무리 직전 목록 ${checklistCount}개`,
    });
    const closingTitle = headings.at(-1)?.title ?? "";
    checks.push({
      label: "마무리 계약",
      status: closingTitle === "마무리" ? "good" : "bad",
      message: closingTitle === "마무리" ? `마지막 H2 '${closingTitle}'` : "마지막 H2 제목이 정확히 '마무리'가 아님",
    });
  }

  const length = bodyNoSpace.length;
  checks.push({
    label: "본문 분량",
    status: length >= 1200 && length <= 2200 ? "good" : length >= 900 && length <= 2600 ? "warn" : "bad",
    message: `${length.toLocaleString()}자`,
  });

  const intro = body.split(/^##\s+/m)[0] ?? "";
  const firstLines = firstContentLines(intro, 5);
  const firstFiveText = firstLines.join(" ");
  const firstKeyword = input.keyword?.split(" ")[0] ?? "";
  checks.push({
    label: "첫 5줄 후킹",
    status: firstLines.length >= 3 && (firstKeyword ? firstFiveText.includes(firstKeyword) : true) ? "good" : "warn",
    message: firstLines.length >= 3 ? "첫 5줄에 검색 의도 확인" : "도입부가 짧음",
  });

  const hasSource = SOURCE_RE.test(body);
  const medical = MEDICAL_RE.test(`${title} ${body}`);
  checks.push({
    label: "근거/안전",
    status: !medical || hasSource ? "good" : "warn",
    message: hasSource ? "근거 표현 있음" : "건강 주장에는 출처 표현 권장",
  });

  const overclaim = OVERCLAIM_RE.test(`${title} ${body}`);
  checks.push({
    label: "과장 표현",
    status: overclaim ? "bad" : "good",
    message: overclaim ? "과장/단정 표현 점검 필요" : "과장 위험 낮음",
  });

  // AI 티 패턴 — DRAFT_SYSTEM_PROMPT가 금지하는 시그니처를 채점기도 검사한다
  // (프롬프트-채점기 정합. 프롬프트만으로는 새는 것이 실측 초안에서 확인됨).
  const colloquialCount = countMatches(body, /더라고요/) + countMatches(body, /거든요/);
  const ordinalListing = /\*\*첫째|첫째[,.][\s\S]*둘째[,.]/.test(body);
  const connectiveComma = countMatches(body, /(?:이고|하고|하며|지만|어서|아서|해서|거나),\s/);
  const aiTellSignals: string[] = [];
  if (colloquialCount >= 4) aiTellSignals.push(`구어 어미 ${colloquialCount}회(상한 3)`);
  if (ordinalListing) aiTellSignals.push("첫째/둘째 나열");
  if (connectiveComma >= 3) aiTellSignals.push(`연결어미+쉼표 ${connectiveComma}회`);
  checks.push({
    label: "AI 티 패턴",
    status: aiTellSignals.length === 0 ? "good" : aiTellSignals.length === 1 ? "warn" : "bad",
    message: aiTellSignals.length ? aiTellSignals.join(" · ") : "반복 패턴 없음",
  });

  const badCount = checks.filter((c) => c.status === "bad").length;
  const warnCount = checks.filter((c) => c.status === "warn").length;
  const readabilityScore = clamp(100 - badCount * 22 - warnCount * 8);
  const safetyScore = clamp(100 - (overclaim ? 45 : 0) - (medical && !hasSource ? 12 : 0));
  const hookScore = clamp(titleResult.score + (intro.length >= 120 ? 8 : 0));
  const overallScore = clamp(titleResult.score * 0.3 + hookScore * 0.25 + safetyScore * 0.25 + readabilityScore * 0.2);
  const recommendations = unique(checks.map(recommendationFor).filter((item): item is string => Boolean(item))).slice(0, 5);

  return {
    overallScore,
    titleScore: titleResult.score,
    hookScore,
    safetyScore,
    readabilityScore,
    titleCandidates: buildTitleCandidates(input),
    checks,
    recommendations,
  };
}

function countTrailingChecklistItems(section: string): number {
  const lines = section.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines[0]?.startsWith("## ")) lines.shift();
  let count = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (!/^(?:[-*+]\s+|\d+\.\s+)/.test(lines[index])) break;
    count++;
  }
  return count;
}
