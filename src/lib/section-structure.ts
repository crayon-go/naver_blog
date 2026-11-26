import type {
  SectionStructurePlan,
  StructureArchetype,
} from "./topic-universe";
import { josa } from "./korean-josa";

const PHASE_HEADINGS: Readonly<Record<string, (subject: string) => string>> = {
  문제: (subject) => `${subject}, 처음 막힌 지점`,
  관찰: () => "직접 살펴보며 확인한 변화",
  조정: () => "한 조건씩 바꿔 본 과정",
  질문: (subject) => `${subject}, 가장 궁금했던 점`,
  기준: () => "먼저 세운 선택 기준",
  비교: () => "같은 조건에서 비교한 차이",
  계기: (subject) => `${subject}${josa(subject, "을", "를")} 다시 보게 된 계기`,
  과정: () => "직접 해보며 거친 과정",
  실수: () => "막상 해보니 드러난 실수",
  증상: (subject) => `${subject}에서 먼저 눈에 띈 변화`,
  원인: () => "생활 속에서 짚어 본 원인",
  대응: () => "불편을 줄이려고 해본 대응",
  기대: (subject) => `${subject}에 처음 기대했던 점`,
  사용: () => "직접 사용하며 확인한 부분",
  변화: () => "시간을 두고 살펴본 변화",
  상황: (subject) => `${subject}${josa(subject, "이", "가")} 궁금해진 상황`,
  선택지: () => "현실적으로 비교한 선택지",
  검증: () => "같은 기준으로 다시 확인한 결과",
  준비: (subject) => `${subject} 전에 챙긴 준비`,
  실행: () => "순서대로 직접 해본 과정",
  점검: () => "끝나고 다시 확인한 지점",
  오해: (subject) => `${subject}에서 제가 했던 오해`,
  사실: () => "자료와 경험으로 구분한 사실",
  적용: () => "제 생활에 맞춰 적용한 방법",
  비용: (subject) => `${subject} 비용을 따져 본 이유`,
  효율: () => "가격보다 먼저 본 사용 효율",
  대안: () => "비용을 줄이려고 비교한 대안",
  초보실수: (subject) => `${subject} 초보 때 놓친 부분`,
  교정: () => "순서와 조건을 바로잡은 과정",
  습관: () => "다시 놓치지 않게 만든 습관",
  시간대: (subject) => `${subject} 시간대를 바꾼 이유`,
  차이: () => "아침과 저녁에 달랐던 점",
  적응: () => "생활 리듬에 맞춰 적응한 과정",
};

const EXTRA_SECTIONS = [
  { heading: "직접 해보며 남긴 첫 기록", purpose: "첫 실행 장면과 당시 조건을 구체적으로 보여준다." },
  { heading: "조건을 바꿔 다시 확인한 차이", purpose: "한 조건만 바꾼 뒤 전후 차이와 한계를 비교한다." },
  { heading: "놓치기 쉬웠던 한계와 주의점", purpose: "적용하지 말아야 할 조건과 멈출 기준을 분리한다." },
] as const;

function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function conciseSubject(value: string): string {
  const normalized = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (normalized.length <= 18) return normalized || "이 주제";
  // 단어 중간에서 자르면 조사가 잘린 글자 기준으로 붙는다 — 18자 안의 마지막 공백에서 끊는다.
  const cut = normalized.slice(0, 18);
  const lastSpace = cut.lastIndexOf(" ");
  return lastSpace >= 6 ? cut.slice(0, lastSpace) : cut;
}

export function assembleSectionStructure(input: {
  structure: StructureArchetype;
  subject: string;
  sourceKey: string;
  experienceArchetype: string;
  experienceMoments: readonly string[];
  closingDirection: string;
  imageRoles: readonly string[];
}): SectionStructurePlan {
  const nonClosingCount = input.structure.h2Count - 1;
  const phases = input.structure.label.split("-").map((phase) => phase.trim()).filter(Boolean);
  const corePhases = phases.slice(0, 3);
  while (corePhases.length < 3) corePhases.push(`핵심 ${corePhases.length + 1}`);
  const seed = stableHash(`${input.structure.id}\u0000${input.subject}`);
  const extraCount = nonClosingCount - corePhases.length;
  const extras = Array.from({ length: extraCount }, (_, index) => EXTRA_SECTIONS[(seed + index) % EXTRA_SECTIONS.length]);
  const slots = [
    { phase: corePhases[0], purpose: `${corePhases[0]}이 생긴 구체적인 상황과 검색 의도를 먼저 답한다.` },
    { phase: corePhases[1], purpose: `${corePhases[1]}의 기준을 자료와 직접 경험으로 나눠 설명한다.` },
    ...extras.map((extra) => ({ phase: "경험 확장", purpose: extra.purpose, heading: extra.heading })),
    { phase: corePhases[2], purpose: `${corePhases[2]}에서 얻은 실행 기준과 예외 조건을 정리한다.` },
  ];
  const quoteCounts = Array.from({ length: nonClosingCount }, () => 0);
  for (let index = 0; index < input.structure.quoteCount; index++) {
    quoteCounts[(seed + index) % nonClosingCount]++;
  }
  const experienceIndexes = new Set([1, Math.max(2, nonClosingCount - 1)]);
  const subject = conciseSubject(input.subject);
  const sections: SectionStructurePlan["sections"] = slots.map((slot, index) => ({
    index,
    heading: "heading" in slot ? slot.heading : (PHASE_HEADINGS[slot.phase]?.(subject) ?? `${slot.phase}에서 확인한 핵심`),
    phase: slot.phase,
    purpose: slot.purpose,
    experienceMoment: experienceIndexes.has(index)
      ? input.experienceMoments[index === 1 ? 0 : 1] ?? input.experienceMoments[0] ?? null
      : null,
    quoteCount: quoteCounts[index],
    checklist: index === nonClosingCount - 1,
    imageRole: input.imageRoles.length > 0 ? input.imageRoles[(seed + index) % input.imageRoles.length] : "context",
  }));
  sections.push({
    index: nonClosingCount,
    heading: "마무리",
    phase: phases[3] ?? "마무리",
    purpose: input.closingDirection,
    experienceMoment: input.closingDirection,
    quoteCount: 0,
    checklist: false,
    imageRole: null,
  });
  return {
    schemaVersion: 1,
    archetypeId: input.structure.id,
    experienceArchetype: input.experienceArchetype,
    subject,
    sourceKey: input.sourceKey,
    sections,
  };
}

// 계획의 H2 제목은 섹션 역할을 보여주는 예시다. 그대로 쓰면 글마다 같은 소제목이 반복되고 주제 핵심어가 빠진다.
export function buildSectionStructurePrompt(plan: SectionStructurePlan, topicWords: readonly string[] = []): string {
  const words = topicWords.length > 0 ? topicWords.join(", ") : plan.subject;
  return [
    "[H2 구조 조립 필수 계약]",
    "H2 개수·순서·섹션별 역할은 아래대로 지킨다. 각 H2 직후 첫 문장은 해당 섹션의 답부터 쓴다.",
    "H2 제목은 '역할 예시'를 그대로 옮기지 말고 이 글에만 맞는 소제목으로 새로 쓴다. 소제목마다 그 섹션에서 다루는 구체적인 대상·조건·수치·행동을 넣는다.",
    `비마무리 H2 중 2개 이상에는 주제 핵심어(${words})를 자연스럽게 넣는다.`,
    "'직접 해보며 거친 과정', '막상 해보니 드러난 실수'처럼 어느 글에나 붙는 소제목과 H2끼리 같은 틀 반복은 쓰지 않는다.",
    "H2는 독자가 검색창에 칠 법한 질문·대상·방법으로 쓴다(예: '이불킥 안 하는 법', '모과차 하루 몇 잔'). 경험 장면은 소제목이 아니라 그 섹션 본문 안에 넣는다. '~했던 첫날', '~만 바꿔 본 차이', '~했던 날의 조건' 같은 일기형 소제목은 쓰지 않는다.",
    ...plan.sections.map((section) => {
      if (section.index === plan.sections.length - 1) {
        return `${section.index + 1}. ## ${section.heading} (이 소제목은 글자 그대로)\n   목적: ${section.purpose} | 이미지 없음`;
      }
      const contracts = [
        `목적: ${section.purpose}`,
        section.experienceMoment ? `경험 장면(1인칭 한 토막): ${section.experienceMoment}` : null,
        `:::quote 참고 ${section.quoteCount}개(중복되거나 강조할 내용이 없으면 생략)`,
        section.checklist ? "섹션 마지막에 연속 목록 체크리스트 3~5개" : null,
        section.imageRole ? `자동 이미지 역할: ${section.imageRole}` : "이미지 없음",
      ].filter(Boolean).join(" | ");
      return `${section.index + 1}. 역할 예시: ${section.heading}\n   ${contracts}`;
    }),
    "체크리스트는 지정된 섹션의 맨 끝에 두고, 그 뒤에는 정확히 ## 마무리만 이어 쓴다.",
  ].join("\n");
}

function headingKey(value: string): string {
  return value.normalize("NFKC").replace(/[\s,.·:!?~'"“”‘’()\[\]-]/g, "");
}

// 작성 모델이 역할 예시를 그대로 쓰거나 주제 핵심어를 빠뜨려도 글을 멈추지 않고 소제목만 고친다:
// 역할 예시 그대로인 소제목, 그리고 핵심어가 든 소제목이 2개가 안 될 때 모자란 만큼 앞에 주제를 붙인다.
export function repairSectionHeadings(
  bodyMd: string,
  plan: SectionStructurePlan,
  topicWords: readonly string[],
  // requireTopical=false(홈판 갈래): 핵심어가 든 소제목 2개를 채우려고 앞에 주제를 붙이지 않는다 —
  // '1. 알림만 꺼도…' 같은 번호형 소제목 앞에 붙으면 '단톡방 피로, 2. 답장은…'이 된다(11-27 실측).
  options: { requireTopical?: boolean } = {},
): { bodyMd: string; repaired: Array<{ from: string; to: string }> } {
  const templates = new Set([
    ...Object.values(PHASE_HEADINGS).map((heading) => headingKey(heading(plan.subject))),
    ...EXTRA_SECTIONS.map((extra) => headingKey(extra.heading)),
    ...plan.sections.map((section) => headingKey(section.heading)),
  ]);
  const words = topicWords.map((word) => word.trim()).filter((word) => [...word].length >= 2);
  const hasTopicWord = (heading: string) => words.some((word) => heading.includes(word)) || heading.includes(plan.subject);
  const lines = bodyMd.split("\n");
  const headingLines = lines
    .map((line, index) => ({ index, match: line.startsWith("###") ? null : line.match(/^##\s+(.+)$/) }))
    .filter((item): item is { index: number; match: RegExpMatchArray } => item.match != null)
    .map((item) => ({ index: item.index, heading: item.match[1].trim() }))
    .filter((item) => item.heading !== "마무리");
  const prefix = (heading: string) => `${plan.subject}, ${heading}`;
  const next = headingLines.map((item) => ({
    ...item,
    to: templates.has(headingKey(item.heading)) && !hasTopicWord(item.heading) ? prefix(item.heading) : item.heading,
  }));
  let topical = next.filter((item) => hasTopicWord(item.to)).length;
  const required = options.requireTopical === false ? 0 : Math.min(2, next.length);
  for (const item of next) {
    if (topical >= required) break;
    if (hasTopicWord(item.to)) continue;
    item.to = prefix(item.to);
    topical++;
  }
  const repaired: Array<{ from: string; to: string }> = [];
  for (const item of next) {
    if (item.to === item.heading) continue;
    lines[item.index] = `## ${item.to}`;
    repaired.push({ from: item.heading, to: item.to });
  }
  return { bodyMd: lines.join("\n"), repaired };
}
