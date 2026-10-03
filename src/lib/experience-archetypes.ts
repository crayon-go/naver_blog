import { EXPERIENCE_ARCHETYPES, type StructureArchetype } from "./topic-universe";

export type ExperienceArchetypeId = typeof EXPERIENCE_ARCHETYPES[number];
export type ExperienceOutcomeTone =
  | "positive"
  | "mixed"
  | "no-change"
  | "stopped"
  | "conditional"
  | "comparison"
  | "undecided";

export interface ExperienceProfile {
  id: ExperienceArchetypeId;
  label: string;
  introDirection: string;
  bodyMoments: readonly [string, string, ...string[]];
  closingDirection: string;
  outcomeTone: ExperienceOutcomeTone;
  detailAxes: readonly [string, string, string, string, ...string[]];
  avoidPhrases: readonly [string, string, ...string[]];
  signals: readonly [string, string, ...string[]];
}

export interface ExperiencePlan {
  archetype: ExperienceArchetypeId;
  profile: ExperienceProfile;
  outcomeTone: ExperienceOutcomeTone;
}

const EXPERIENCE_INTENT_COMPATIBILITY: Partial<Record<ExperienceArchetypeId, readonly string[]>> = {
  공복식후비교: ["benefit", "side_effect", "how_to", "review"],
  보관실수: ["storage", "how_to", "review"],
  전문가상담: ["cause", "side_effect", "psychology", "general"],
  용량조절: ["benefit", "side_effect", "how_to", "review"],
  출장중사용: ["how_to", "storage", "review", "general"],
  제품변경: ["comparison", "review", "how_to", "benefit"],
  재구매판단: ["comparison", "review", "benefit", "general"],
};

// 장면이 정해진 경험 유형은 주제(제목·키워드)에 그 상황이 있을 때만 배정한다.
// 없으면 모델이 장면을 주제에 끼워 넣어 글의 주제가 바뀐다(2026-10-03 실측: 집진드기·욕실 청소 → '출장 숙소에서',
// 환절기 비염 → '사용량을 바꿔보니').
const EXPERIENCE_TOPIC_CONTEXT: Partial<Record<ExperienceArchetypeId, RegExp>> = {
  출장중사용: /(출장|여행|숙소|캠핑|휴가|기내|이동 중)/,
  공복식후비교: /(공복|식후|식전|먹는\s*시간|복용\s*시간|섭취\s*시간|언제\s*먹|흡수)/,
  // 곰팡이·습기는 청소 주제에도 나온다 — 보관 상황 자체를 뜻하는 말만 본다(욕실 줄눈 곰팡이 → 세정제 보관 이야기로 샌 실측).
  보관실수: /(보관|냉장|냉동|상온|유통기한|소비기한|변질|상한)/,
  용량조절: /(용량|섭취량|복용량|적정량|권장량|하루\s*섭취|몇\s*알|몇\s*스푼|얼마나\s*먹|과다|많이\s*먹|먹는\s*양|사용량)/,
  시간대비교: /(아침|저녁|밤|새벽|오전|오후|자기\s*전|잠들기|시간대|먹는\s*시간|언제)/,
  계절변화: /(계절|환절기|봄|여름|가을|겨울|장마|폭염|한파|건조|습도|기온|추위|더위|제철)/,
};

export interface ExperienceMetadata {
  archetype: ExperienceArchetypeId;
  label: string;
  outcomeTone: ExperienceOutcomeTone;
  introDirection: string;
  bodyMoments: string[];
  closingDirection: string;
  detailAxes: string[];
  avoidPhrases: string[];
  structure: {
    id: string;
    label: string;
    h2Count: number;
    quoteCount: number;
    preClosingChecklist: boolean;
    closingRequired: boolean;
      imageForEveryNonClosingH2: boolean;
      sectionPlan?: StructureArchetype["sectionPlan"];
  };
}

const profile = (
  id: ExperienceArchetypeId,
  label: string,
  introDirection: string,
  bodyMoments: ExperienceProfile["bodyMoments"],
  closingDirection: string,
  outcomeTone: ExperienceOutcomeTone,
  detailAxes: ExperienceProfile["detailAxes"],
  avoidPhrases: ExperienceProfile["avoidPhrases"],
  signals: ExperienceProfile["signals"]
): ExperienceProfile => ({ id, label, introDirection, bodyMoments, closingDirection, outcomeTone, detailAxes, avoidPhrases, signals });

export const EXPERIENCE_PROFILES: Readonly<Record<ExperienceArchetypeId, ExperienceProfile>> = {
  첫시도: profile("첫시도", "처음 직접 해본 경험", "시작 전 기대와 망설임이 함께 드러나는 첫 장면으로 연다.", ["처음 준비하면서 기준을 몰라 확인한 과정", "직접 실행한 직후 예상과 달랐던 감각이나 반응"], "첫 경험만으로 단정하지 않고 다음 시도에서 확인할 점을 남긴다.", "undecided", ["시작 계기", "준비물", "첫 사용 시점", "즉각 반응"], ["처음인데 완벽했다", "누구나 무조건 성공한다"], ["처음", "직접", "막상"]),
  실패후조정: profile("실패후조정", "실패 뒤 방법을 바꾼 경험", "첫 실패가 드러난 구체적인 순간과 당시 판단을 먼저 보여준다.", ["실패 원인을 되짚으며 한 조건씩 바꾼 과정", "조정 전후를 같은 기준으로 다시 확인한 장면"], "효과가 있었던 조정과 여전히 남은 한계를 구분한다.", "mixed", ["실패 증상", "원인 추정", "바꾼 조건", "재시도 결과"], ["한 번에 해결됐다", "실패는 성공의 어머니였다"], ["실패", "바꿔", "다시"]),
  시간대비교: profile("시간대비교", "시간대를 달리해 비교한 경험", "같은 행동을 다른 시간에 해보게 된 생활상의 이유로 시작한다.", ["첫 시간대의 일정과 몸 상태 속에서 실행한 장면", "다른 시간대에 같은 기준으로 반복하고 차이를 기록한 장면"], "어느 시간이 낫다는 결론을 적용 조건과 함께 제시한다.", "comparison", ["실행 시각", "직전 일정", "지속 시간", "시간대별 차이"], ["아침이 무조건 최고다", "시간만 바꾸면 된다"], ["아침", "저녁", "시간대"]),
  공복식후비교: profile("공복식후비교", "공복과 식후를 비교한 경험", "공복 또는 식후에 불편이나 궁금증을 느낀 실제 계기로 연다.", ["공복 상태에서 시도하고 몸의 반응을 살핀 장면", "비슷한 조건의 식후에 다시 시도해 차이를 확인한 장면"], "개인 반응임을 밝히고 선택한 조건과 중단 기준을 함께 정리한다.", "comparison", ["식사 간격", "먹은 음식", "체감 시작 시점", "불편 정도"], ["공복이 흡수가 최고다", "식후면 부작용이 없다"], ["공복", "식후", "속"]),
  중단: profile("중단", "도중에 그만둔 경험", "계속하기 어렵다고 느낀 첫 경고 신호를 숨기지 않고 제시한다.", ["중단 전까지 반복해서 나타난 불편과 대응", "중단을 결정한 기준과 그 뒤 상태를 확인한 과정"], "중단 이유와 재개하지 않거나 상담할 조건을 명확히 남긴다.", "stopped", ["사용 기간", "불편했던 점", "중단 기준", "중단 후 변화"], ["참으면 적응된다", "끝까지 해야 효과가 있다"], ["중단", "그만", "불편"]),
  제품변경: profile("제품변경", "제품을 바꿔 본 경험", "기존 제품에서 바꾸려 한 구체적인 불편이나 필요로 시작한다.", ["기존 제품을 쓰며 확인한 장점과 교체 이유", "새 제품을 같은 상황에서 써 보고 달라진 점을 확인한 장면"], "변경이 유리했던 조건과 기존 제품이 나은 조건을 나눠 판단한다.", "comparison", ["교체 이유", "성분·규격", "사용감", "적응 기간"], ["신제품이 무조건 낫다", "갈아타고 인생템이 됐다"], ["기존", "바꾼", "차이"]),
  보관실수: profile("보관실수", "보관을 잘못한 경험", "꺼내 보니 상태가 달라져 실수를 알아챈 순간으로 연다.", ["어디에 얼마나 두었고 어떤 변화로 문제를 발견했는지", "폐기·이동·소분 등 수습한 뒤 새 보관법을 점검한 장면"], "손실을 과장하지 않고 다시 막기 위한 확인 기준을 남긴다.", "mixed", ["보관 장소", "온도·습도", "경과 시간", "상태 변화"], ["냉장고면 다 안전하다", "아깝지만 좋은 경험이었다"], ["보관", "꺼내", "상태"]),
  비용고민: profile("비용고민", "비용을 따져 본 경험", "결제 직전 가격 때문에 멈춰 비교하게 된 장면으로 시작한다.", ["표시 가격 외에 사용량과 유지비를 계산한 과정", "싼 선택과 비싼 선택의 실제 편의·낭비 차이를 확인한 장면"], "최저가가 아니라 자신의 사용 빈도에 맞는 비용 기준으로 결론낸다.", "conditional", ["구매가", "회당 비용", "사용 빈도", "숨은 비용"], ["가성비가 압도적이다", "비싸면 무조건 좋다"], ["가격", "비용", "계산"]),
  지인질문: profile("지인질문", "지인의 질문에서 시작된 경험", "지인이 실제로 던진 질문과 바로 답하지 못한 상황을 제시한다.", ["내 경험을 떠올리며 질문의 조건을 다시 확인한 대화", "함께 확인하거나 직접 다시 해 본 뒤 답이 달라진 과정"], "지인에게 최종적으로 전한 답과 예외 조건을 자연스럽게 정리한다.", "conditional", ["질문 맥락", "상대 조건", "확인 방법", "답의 변화"], ["친구도 인정했다", "주변에서 다 물어본다"], ["물어", "질문", "답"]),
  일주일기록: profile("일주일기록", "일주일 동안 기록한 경험", "기록을 시작한 요일과 확인하려던 한 가지 변화를 밝힌다.", ["초반 며칠의 실행 편차와 빠뜨린 날까지 기록한 장면", "후반에 반복된 변화와 우연처럼 보인 변화를 나눠 본 장면"], "7일 관찰의 한계를 인정하며 유지·중단·연장 판단을 제시한다.", "mixed", ["날짜·요일", "매일 조건", "누락 여부", "주간 변화"], ["딱 일주일 만에 달라졌다", "매일 꾸준히 완벽하게 했다"], ["일주일", "기록", "며칠"]),
  한달관찰: profile("한달관찰", "한 달 동안 관찰한 경험", "한 달을 지켜보기로 정한 이유와 시작 상태를 수치나 생활 장면으로 연다.", ["초·중반에 나타난 변화와 정체 구간을 나눠 기록한 과정", "말미에 시작점과 같은 기준으로 다시 확인한 장면"], "한 달 뒤 유지된 변화와 확신하기 어려운 부분을 함께 평가한다.", "mixed", ["시작일", "주차별 변화", "빠진 날", "종료 시점 비교"], ["한 달이면 충분하다", "30일의 기적이었다"], ["한 달", "주차", "관찰"]),
  가족반응: profile("가족반응", "가족의 반응을 함께 본 경험", "가족이 먼저 알아차리거나 의견을 말한 생활 장면으로 시작한다.", ["내 체감과 가족의 첫 반응이 같거나 달랐던 장면", "며칠 뒤 같은 상황에서 반응이 유지되는지 확인한 과정"], "가족 의견을 객관적 사실처럼 단정하지 않고 내 판단과 분리한다.", "mixed", ["가족 관계", "반응 시점", "관찰 장면", "내 체감과 차이"], ["온 가족이 극찬했다", "가족도 효과를 인정했다"], ["가족", "말했", "반응"]),
  전문가상담: profile("전문가상담", "전문가와 상담한 경험", "혼자 판단하기 어려워 상담을 예약하거나 질문한 계기로 연다.", ["상담 전에 증상·사용 내역·질문을 정리한 과정", "전문가가 확인한 조건과 조언을 생활에 적용해 본 장면"], "개별 상담 내용임을 밝히고 독자가 별도 상담해야 할 기준을 남긴다.", "conditional", ["상담 이유", "전달한 정보", "받은 조언", "적용 후 확인"], ["전문가가 무조건 추천했다", "의사도 효과를 보장했다"], ["상담", "질문", "조언"]),
  대체재시도: profile("대체재시도", "대체재를 써 본 경험", "원래 선택을 쓸 수 없어 대안을 찾게 된 제약으로 시작한다.", ["대체재를 고를 때 포기한 조건과 유지한 기준", "실제 같은 용도로 써 보며 기능·감각 차이를 확인한 장면"], "완전한 대체인지 임시 대안인지 사용 조건에 따라 구분한다.", "comparison", ["대체 이유", "선택 기준", "사용 차이", "대체 가능 범위"], ["완벽한 대체품이다", "원본보다 모든 면에서 낫다"], ["대신", "대체", "차이"]),
  용량조절: profile("용량조절", "양을 조절해 본 경험", "처음 쓴 양에서 과하거나 부족하다고 느낀 신호로 연다.", ["첫 용량과 그때 나타난 체감·불편을 확인한 장면", "한 번에 한 단계만 바꾸고 같은 조건에서 다시 본 장면"], "내게 맞았던 범위와 더 늘리지 않기로 한 안전 기준을 제시한다.", "conditional", ["첫 용량", "조절 단위", "반응 시간", "상한·하한 기준"], ["많을수록 효과가 좋다", "정량만 지키면 모두 같다"], ["양", "줄였", "늘렸"]),
  계절변화: profile("계절변화", "계절이 바뀌며 달라진 경험", "기온·습도·일조 변화가 생활에 들어온 구체적인 날로 시작한다.", ["이전 계절과 같은 방식으로 했을 때 달라진 반응", "계절 조건에 맞춰 시간·보관·사용법을 바꾼 뒤의 장면"], "계절 자체와 함께 달라진 생활 조건을 분리해 판단한다.", "conditional", ["기온", "습도", "계절 전 방식", "조정 후 변화"], ["환절기라 어쩔 수 없다", "계절만 바뀌면 해결된다"], ["계절", "기온", "습도"]),
  출장중사용: profile("출장중사용", "출장 중 낯선 환경에서 쓴 경험", "짐을 꾸리거나 숙소에 도착해 평소 조건이 깨진 장면으로 연다.", ["이동·수하물 제약 속에서 챙기고 보관한 과정", "숙소나 일정 중 실제 사용하며 평소와 달랐던 점"], "출장에서 유효했던 최소 준비와 다음에는 빼거나 더할 것을 정리한다.", "mixed", ["이동 수단", "짐 제약", "숙소 환경", "일정 변화"], ["여행 필수템이다", "어디서나 평소처럼 쓸 수 있다"], ["출장", "숙소", "짐"]),
  재구매판단: profile("재구매판단", "다시 살지 판단한 경험", "거의 다 쓰거나 재주문 화면 앞에서 망설인 순간으로 시작한다.", ["처음 기대와 실제 사용 빈도·잔량을 대조한 과정", "가격·대안·불편을 놓고 재구매 조건을 정한 장면"], "재구매 여부를 분명히 말하되 상황이 바뀌면 달라질 조건도 남긴다.", "conditional", ["사용 기간", "소진 속도", "재구매 가격", "대안 유무"], ["무조건 재구매한다", "평생 정착템이다"], ["재구매", "다시 살", "잔량"]),
  습관화과정: profile("습관화과정", "생활 습관으로 만든 경험", "자꾸 빼먹던 실제 패턴과 습관을 만들기로 한 계기로 연다.", ["기존 행동에 붙이거나 알림을 두며 시행착오를 겪은 과정", "알림 없이도 한 날과 다시 놓친 날을 비교한 장면"], "완전히 굳었다고 과장하지 않고 유지 장치와 깨지는 조건을 정리한다.", "positive", ["기존 루틴", "실행 계기", "누락 횟수", "유지 장치"], ["21일이면 습관이 된다", "이제 절대 빼먹지 않는다"], ["습관", "루틴", "빼먹"]),
  예상밖결과: profile("예상밖결과", "예상과 다른 결과를 겪은 경험", "기대한 결과와 실제로 먼저 나타난 결과의 간극으로 시작한다.", ["예상한 지표에는 변화가 없거나 반대였던 장면", "뜻밖의 변화를 우연인지 보려고 조건을 다시 확인한 과정"], "놀라운 결과를 인과로 단정하지 않고 관찰 범위 안에서 평가한다.", "mixed", ["사전 기대", "실제 결과", "발견 시점", "다른 변수"], ["뜻밖의 대박 효과였다", "전혀 상상도 못 했다"], ["예상", "뜻밖", "오히려"]),
  초보자실수: profile("초보자실수", "초보 때 저지른 실수", "몰라서 잘못 선택하거나 순서를 놓친 순간을 솔직하게 제시한다.", ["실수로 생긴 불편과 뒤늦게 원인을 알아챈 과정", "순서·도구·양을 바로잡고 같은 작업을 다시 한 장면"], "초보가 바로 확인할 한 가지 기준과 실수를 멈출 시점을 남긴다.", "positive", ["몰랐던 규칙", "실수한 순서", "발견 계기", "교정 결과"], ["초보라면 다 하는 실수다", "이것만 알면 실패가 없다"], ["초보", "실수", "몰랐"]),
  장단점재평가: profile("장단점재평가", "장단점을 다시 평가한 경험", "처음 평가와 시간이 지난 뒤의 판단이 달라진 지점으로 연다.", ["처음에는 장점이었지만 반복 사용에서 불편해진 요소", "처음에는 단점이었지만 특정 상황에서 유용해진 요소"], "장단점의 우선순위를 현재 사용 조건에 맞춰 다시 매긴다.", "comparison", ["첫인상", "반복 사용 횟수", "상황별 장점", "새로 드러난 단점"], ["장점이 단점을 압도한다", "솔직한 장단점 총정리"], ["장점", "단점", "다시"]),
};

const profileIds = Object.keys(EXPERIENCE_PROFILES);
if (profileIds.length !== EXPERIENCE_ARCHETYPES.length || EXPERIENCE_ARCHETYPES.some((id) => !EXPERIENCE_PROFILES[id])) {
  throw new Error("모든 경험 archetype에 ExperienceProfile이 필요합니다.");
}

export function getExperienceProfile(id: string): ExperienceProfile | null {
  return EXPERIENCE_ARCHETYPES.includes(id as ExperienceArchetypeId)
    ? EXPERIENCE_PROFILES[id as ExperienceArchetypeId]
    : null;
}

export function isExperienceArchetypeCompatible(id: ExperienceArchetypeId, intent?: string | null): boolean {
  const compatible = EXPERIENCE_INTENT_COMPATIBILITY[id];
  return !compatible || !intent || compatible.includes(intent);
}

export function isExperienceArchetypeTopicFit(id: ExperienceArchetypeId, topic: { title: string; keyword?: string | null }): boolean {
  const pattern = EXPERIENCE_TOPIC_CONTEXT[id];
  return !pattern || pattern.test(`${topic.title} ${topic.keyword ?? ""}`);
}

function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function resolveExperiencePlan(input: {
  requestedArchetype?: string | null;
  title: string;
  keyword?: string | null;
  recentArchetypes: readonly string[];
  intent?: string | null;
}): ExperiencePlan {
  const requested = input.requestedArchetype ? getExperienceProfile(input.requestedArchetype) : null;
  const fits = (id: ExperienceArchetypeId) =>
    isExperienceArchetypeCompatible(id, input.intent) && isExperienceArchetypeTopicFit(id, input);
  const compatibleRequested = requested && fits(requested.id) ? requested : null;
  let selected = compatibleRequested?.id;
  if (!selected) {
    const compatible = EXPERIENCE_ARCHETYPES.filter(fits);
    const available = compatible.filter((id) => !input.recentArchetypes.includes(id));
    let pool: readonly ExperienceArchetypeId[] = available;
    if (pool.length === 0) {
      const oldestIndex = Math.max(...compatible.map((id) => input.recentArchetypes.indexOf(id)));
      pool = compatible.filter((id) => input.recentArchetypes.indexOf(id) === oldestIndex);
    }
    const seed = `${input.title.trim()}\u0000${input.keyword?.trim() ?? ""}`;
    selected = pool[stableHash(seed) % pool.length];
  }
  const selectedProfile = EXPERIENCE_PROFILES[selected];
  return { archetype: selected, profile: selectedProfile, outcomeTone: selectedProfile.outcomeTone };
}

export function buildExperiencePrompt(plan: ExperiencePlan, counts: { h2Count: number; quoteCount: number }): string {
  return [
    "[경험 구성 필수 계약]",
    `경험 유형: ${plan.profile.label} (${plan.archetype})`,
    `도입: ${plan.profile.introDirection} 반드시 화자의 직접 경험 장면을 포함한다.`,
    `본문 장면 1: ${plan.profile.bodyMoments[0]}`,
    `본문 장면 2: ${plan.profile.bodyMoments[1]}`,
    "본문 경험 배치(필수): 위 두 장면을 서로 다른 두 개 이상의 소제목 섹션에 나눠 배치하고, 각 섹션에 '저는/제가/직접' 같은 1인칭과 '해보니/써보니/먹어보니/기록했다/확인했다/느꼈다/겪었다/바꿨다/며칠/한 달' 같은 실제 경험 표지를 최소 한 문장씩 넣는다. 경험을 한 섹션에만 몰지 않는다.",
    `마무리: ${plan.profile.closingDirection}`,
    "마무리 경험·판단(필수): 마무리에는 (1) 내가 직접 겪은 결과를 1인칭 경험 표지로 한 문장 이상 남기고, (2) 그로부터 내린 판단을 '유지/중단/추천/재구매/다음에는/앞으로/이런 조건이면' 중 실제 상황에 맞는 표현으로 분명히 밝힌다. 두 가지가 모두 드러나야 한다.",
    `결과 톤: ${plan.outcomeTone}. 실제 경험 범위를 넘어 성공이나 효과를 단정하지 않는다.`,
    `구체성 축: ${plan.profile.detailAxes.join(", ")}`,
    `피할 최근 표현: ${plan.profile.avoidPhrases.join(" / ")}`,
    `구조 계약: H2는 정확히 ${counts.h2Count}개(4~7개), 인용구는 정확히 ${counts.quoteCount}개(3~5개)로 작성한다.`,
    "마지막 H2 바로 앞에는 체크리스트를 두고, 마지막 H2는 경험에서 얻은 판단과 다음 행동을 담은 closing으로 쓴다.",
    `이미지 계약: 발행 단계에서 closing을 제외한 모든 H2마다 이미지 1개, 총 ${Math.max(0, counts.h2Count - 1)}개가 자동으로 붙는다. 본문에는 이미지 문법이나 이미지 설명을 추가하지 않는다.`,
  ].join("\n");
}

export function buildExperienceMetadata(plan: ExperiencePlan, structure: StructureArchetype): ExperienceMetadata {
  return {
    archetype: plan.archetype,
    label: plan.profile.label,
    outcomeTone: plan.outcomeTone,
    introDirection: plan.profile.introDirection,
    bodyMoments: [...plan.profile.bodyMoments],
    closingDirection: plan.profile.closingDirection,
    detailAxes: [...plan.profile.detailAxes],
    avoidPhrases: [...plan.profile.avoidPhrases],
    structure: {
      id: structure.id,
      label: structure.label,
      h2Count: structure.h2Count,
      quoteCount: structure.quoteCount,
      preClosingChecklist: structure.preClosingChecklist,
      closingRequired: structure.closing.required,
      imageForEveryNonClosingH2: structure.imageForEveryNonClosingH2,
      ...(structure.sectionPlan ? { sectionPlan: structure.sectionPlan } : {}),
    },
  };
}

const FIRST_PERSON_MARKER = /(나는|나도|내가|저는|저도|제가|내게|제게|직접|우리 집|우리 가족)/;
// 경험 표지: "~해봤/보니"류 + 실제로 겪은 행동을 나타내는 흔한 과거형 동사 어간.
// 1인칭 주어와 AND로 결합되므로(정보성 서술이 아닌 경험 회상만 통과) 폭넓게 인정한다.
// 단독 "봤·보니·샀·당시"는 "TV에서 봤는데", "알고 보니", "당시 연구" 같은 일반 서술에도 걸려 빼고,
// 앞말에 붙은 보조용언("살펴봤", "해 봤", "먹어 보니")과 "사 봤/샀던"처럼 행동이 드러나는 꼴만 인정한다.
const EXPERIENCE_MARKER = /(해봤|해보니|써봤|써보니|먹어봤|먹어보니|사용했|시도했|느꼈|느껴|겪었|그랬|기록했|확인했|바꿨|바꿔봤|바꿔|줄였|늘렸|중단했|그만뒀|비교했|관찰했|지켜봤|결정했|골랐|사 ?봤|사 ?왔|샀던|샀는데|샀어요|샀습니다|구입했|주문했|찾아봤|알아봤|[가-힣]봤|[가-힣](?<![가고과는도를서아에와은을의이]) 봤(?!자)|[가-힣]보니|[가-힣](?<![가고과는도를서아에와은을의이]) 보니|마셨|마신|먹었|먹은|받았|다녀|지냈|돌이켜|그날|며칠|일주일|한 달)/;
const IMPLICIT_FIRST_PERSON_EXPERIENCE = /(해보니|써보니|먹어보니|직접 해봤|직접 써봤|직접 먹어봤|저도 그랬)/;
const JUDGMENT_MARKER = /(판단|결론|선택|추천|권하|권합|권해|다음에는|다음엔|앞으로|유지|중단|재구매|조건이면|조건이라면|알게 됐|알게 되|정리하면|나을 거|낫다)/;

function hasExperience(text: string): boolean {
  return IMPLICIT_FIRST_PERSON_EXPERIENCE.test(text) || (FIRST_PERSON_MARKER.test(text) && EXPERIENCE_MARKER.test(text));
}

export function inspectExperienceComposition(bodyMd: string, profile: ExperienceProfile): {
  status: "good" | "warn" | "bad";
  metrics: {
    introExperience: boolean;
    bodySectionCount: number;
    experiencedBodySections: number;
    closingExperience: boolean;
    closingJudgment: boolean;
    signalMatches: string[];
    signalSectionCount: number;
    experienceMarkerCount: number;
  };
  message: string;
} {
  const headings = [...bodyMd.matchAll(/^##\s+.+$/gm)];
  const intro = headings.length > 0 ? bodyMd.slice(0, headings[0].index) : bodyMd;
  const sections = headings.map((heading, index) =>
    bodyMd.slice(heading.index, headings[index + 1]?.index ?? bodyMd.length)
  );
  const bodySections = sections.slice(0, -1);
  const closing = sections.at(-1) ?? "";
  const introExperience = hasExperience(intro);
  const experiencedBodySections = bodySections.filter(hasExperience).length;
  const closingExperience = hasExperience(closing) || /(제 판단|저는[\s\S]*(?:유지|중단|선택|재구매|다음에는))/.test(closing);
  const closingJudgment = JUDGMENT_MARKER.test(closing);
  const signalMatches = profile.signals.filter((signal) => bodyMd.includes(signal));
  const signalSectionCount = [intro, ...bodySections, closing]
    .filter((section) => profile.signals.some((signal) => section.includes(signal)))
    .length;
  const experienceMarkerCount = [intro, ...bodySections, closing].filter(hasExperience).length;
  const metrics = {
    introExperience,
    bodySectionCount: bodySections.length,
    experiencedBodySections,
    closingExperience,
    closingJudgment,
    signalMatches: [...signalMatches],
    signalSectionCount,
    experienceMarkerCount,
  };
  if (experienceMarkerCount === 0) {
    return { status: "bad", metrics, message: "직접 경험을 나타내는 1인칭 또는 경험 표지가 없습니다." };
  }
  if (
    introExperience && experiencedBodySections >= 2 && closingExperience && closingJudgment &&
    signalMatches.length >= 2 && signalSectionCount >= 2
  ) {
    return { status: "good", metrics, message: "도입, 두 개 이상의 본문 장면, 마무리 판단이 경험 유형에 맞게 연결됩니다." };
  }
  if (
    !introExperience || experiencedBodySections < 2 || !closingExperience || !closingJudgment ||
    signalMatches.length < 2 || signalSectionCount < 2
  ) {
    return { status: "bad", metrics, message: "경험은 도입, 서로 다른 본문 두 장면, 마무리 판단에 모두 연결되어야 합니다." };
  }
  return { status: "warn", metrics, message: "경험 구성 계약을 부분적으로만 확인했습니다." };
}
