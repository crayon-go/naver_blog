import type {
  SectionStructurePlan,
  StructureArchetype,
} from "./topic-universe";

// 받침 유무로 조사를 고른다 — 고정 "가"/"를"은 "계란 콜레스테롤가"처럼 틀렸다(2026-09-25).
// 한글로 끝나지 않는 주제(영문·숫자)는 판단하지 않고 받침 없는 쪽을 쓴다.
function josa(subject: string, withFinal: string, withoutFinal: string): string {
  const code = subject.trim().charCodeAt(subject.trim().length - 1) - 0xac00;
  if (code < 0 || code > 11171) return withoutFinal;
  return code % 28 === 0 ? withoutFinal : withFinal;
}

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
  증상: (subject) => `${subject}에서 먼저 보인 신호`,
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
  return normalized.length > 18 ? normalized.slice(0, 18) : normalized || "이 주제";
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

export function buildSectionStructurePrompt(plan: SectionStructurePlan): string {
  return [
    "[H2 구조 조립 필수 계약]",
    "아래 H2 제목과 순서를 글자 하나도 바꾸지 않는다. 각 H2 직후 첫 문장은 해당 섹션의 답부터 쓴다.",
    ...plan.sections.map((section) => {
      const contracts = [
        `목적: ${section.purpose}`,
        section.experienceMoment ? `경험 장면: ${section.experienceMoment}` : null,
        `:::quote 정확히 ${section.quoteCount}개`,
        section.checklist ? "섹션 마지막에 연속 목록 체크리스트 3~5개" : null,
        section.imageRole ? `자동 이미지 역할: ${section.imageRole}` : "이미지 없음",
      ].filter(Boolean).join(" | ");
      return `${section.index + 1}. ## ${section.heading}\n   ${contracts}`;
    }),
    "체크리스트는 지정된 섹션의 맨 끝에 두고, 그 뒤에는 정확히 ## 마무리만 이어 쓴다.",
  ].join("\n");
}
