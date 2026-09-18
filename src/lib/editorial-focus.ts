const CATEGORY_DIRECTIONS = new Map([
  ["생활건강::몸 건강정보", "송편 등 명절 음식의 영양, 섭취량과 주의점"],
  ["생활건강::생활건강 가이드", "귀성길 장시간 이동, 벌초 안전, 명절 과식과 수면 관리"],
  ["생활건강::부모님 건강", "귀성 때 살필 부모님 건강 신호, 복약 확인과 진료 준비"],
  ["생활건강::마음건강 심리", "명절 가족 대화, 관계 갈등과 부담에 대처하는 방법"],
  ["리빙::리빙 정보", "추석 음식 보관, 선물 포장 분리배출과 명절 뒤 정리"],
]);

export function activeEditorialFocus(now = new Date()): {
  id: "chuseok-2026";
  phase: string;
  brief: string;
} | null {
  const time = now.getTime();
  if (!(time >= Date.parse("2026-09-18T00:00:00+09:00") &&
        time < Date.parse("2026-09-30T00:00:00+09:00"))) return null;

  const phase = time < Date.parse("2026-09-25T00:00:00+09:00") ? "prep"
    : time < Date.parse("2026-09-28T00:00:00+09:00") ? "during" : "recovery";
  const direction = {
    prep: "준비 단계(2026-09-18~2026-09-24): 귀성, 음식 준비, 부모님 돌봄과 명절 부담의 사전 대비",
    during: "명절 단계(2026-09-25~2026-09-27): 명절 식사, 가족 만남, 이동 중 실천할 건강과 생활 관리",
    recovery: "회복 단계(2026-09-28~2026-09-29): 귀경 뒤 수면과 식사 리듬 회복, 남은 음식 보관과 정리",
  }[phase];
  return {
    id: "chuseok-2026",
    phase,
    brief: `[2026 추석 편집 초점]
추석 당일은 2026-09-25입니다. 편집 적용 기간은 한국시간(KST) 2026-09-18 00:00 포함부터 2026-09-30 00:00 미포함까지입니다. 이는 편집 기간이며 공휴일 기간을 뜻하지 않습니다.
${direction}를 실제 주제와 관련 있을 때만 반영하세요.
발행일을 추정해 오늘, 내일, 며칠 뒤가 추석이라고 단정하지 말고 필요한 날짜는 절대 날짜로 쓰세요.
원래 주제의 핵심 질문과 검색 의도에 먼저 답하세요. 추석 맥락 때문에 주제를 바꾸거나 모든 제목에 추석을 넣지 마세요.
의료 안전 기준을 유지하세요. 진단, 치료 효과를 단정하거나 임의로 약을 중단하도록 권하지 말고, 심하거나 지속되는 증상은 진료를 안내하세요.
직접 겪지 않은 본인이나 가족의 경험을 만들지 마세요.`,
  };
}

export function isEditorialFocusTopic(input: {
  title: string;
  keyword?: string | null;
  rationale?: string;
  category: string;
}, now?: Date): boolean {
  return activeEditorialFocus(now) !== null && CATEGORY_DIRECTIONS.has(input.category) &&
    [input.title, input.keyword, input.rationale].some((text) =>
      /추석|명절|귀성|귀경|성묘|벌초|송편|한가위|차례상/.test(text ?? ""));
}

export function focusSuggestionInstructions(now?: Date): string {
  const focus = activeEditorialFocus(now);
  if (!focus) return "";
  return `${focus.brief}

[주제 제안 비중]
아래 대상 카테고리의 제안 중 약 80%는 추석과 구체적으로 관련된 주제, 나머지는 일반 주제로 제안하세요.
${Array.from(CATEGORY_DIRECTIONS, ([category, direction]) => `- ${category}: ${direction}`).join("\n")}
생활건강::꿈 심리와 생활건강::건강 리뷰는 집중 편집 대상에서 제외합니다.
추석 후보의 rationale에 실제 주제와 추석의 관계를 설명하세요. 추석, 명절, 귀성, 귀경, 성묘, 벌초, 송편 등의 구체적 맥락이 필요하며 일반적인 연휴 언급만으로는 부족합니다. 일반 후보의 rationale에는 명절을 언급하지 말고 그 주제 자체의 추천 근거만 쓰세요.
모든 제목에 추석을 강제로 넣거나 intent를 seasonal로 강제하지 마세요. 원래 질문과 검색 의도를 유지하세요.
기존 품질, 수요, 중복 제거 등 게이트와 카테고리별 배정 및 상한을 그대로 지키세요. 비중을 맞추려고 부적격 후보를 추가하지 마세요.`;
}

// Both inputs are already gated/deduplicated; candidates arrive in descending score order.
export function selectEditorialFocus<T extends {
  category: string;
  suggestion: { title: string; keyword?: string | null; rationale?: string };
}>(selected: T[], candidates: T[], now = new Date()): T[] {
  if (!activeEditorialFocus(now)) return selected.slice();

  const counts = new Map<string, number>();
  for (const item of selected) {
    if (CATEGORY_DIRECTIONS.has(item.category)) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
    }
  }
  const total = Array.from(counts.values()).reduce((sum, count) => sum + count, 0);
  if (!total) return selected.slice();
  const target = Math.round(total * 0.8);
  const pool = Array.from(new Set([...selected, ...candidates]));
  const allocations = Array.from(counts, ([category, count]) => {
    const share = target * count;
    const focused: T[] = [];
    const normal: T[] = [];
    for (const item of pool) {
      if (item.category !== category) continue;
      (isEditorialFocusTopic({ ...item.suggestion, category }, now) ? focused : normal).push(item);
    }
    return { category, count, focused, normal, quota: Math.floor(share / total), remainder: share % total };
  });
  let extra = target - allocations.reduce((sum, allocation) => sum + allocation.quota, 0);
  // Rotate equal-remainder priority once per KST calendar day, independent of host timezone.
  const day = Math.floor((now.getTime() + 9 * 60 * 60 * 1000) / (24 * 60 * 60 * 1000));
  const offset = day % allocations.length;
  const priority = [...allocations.slice(offset), ...allocations.slice(0, offset)]
    .sort((a, b) => b.remainder - a.remainder);
  for (const allocation of priority) {
    if (extra-- > 0) allocation.quota++;
  }

  for (const allocation of allocations) {
    allocation.quota = Math.min(allocation.quota, allocation.focused.length);
  }
  extra = target - allocations.reduce((sum, allocation) => sum + allocation.quota, 0);
  // Reassign focus quota, never category slots, using only available gated topics.
  for (const allocation of priority) {
    const added = Math.min(extra, Math.min(allocation.count, allocation.focused.length) - allocation.quota);
    allocation.quota += added;
    extra -= added;
  }

  const result = selected.slice();
  const selectedSet = new Set(selected);
  for (const { category, count, quota, focused, normal } of allocations) {
    const chosen = focused.slice(0, quota);
    chosen.push(...normal.slice(0, count - chosen.length));
    // If normal topics are scarce too, retain surplus focus rather than lose category slots.
    chosen.push(...focused.slice(quota, quota + count - chosen.length));
    const chosenSet = new Set(chosen);
    const replacements = chosen.filter((item) => !selectedSet.has(item));
    let replacementIndex = 0;
    for (let index = 0; index < selected.length; index++) {
      const item = selected[index];
      if (item.category === category && !chosenSet.has(item)) {
        result[index] = replacements[replacementIndex++];
      }
    }
  }
  return result;
}

export function editorialDraftBrief(
  seasonalContext: Record<string, string | null>,
  now?: Date,
): string {
  const focus = activeEditorialFocus(now);
  return focus && seasonalContext.editorialFocus === focus.id ? focus.brief : "";
}
