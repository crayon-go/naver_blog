// 소재 분류(ThemeGroup) 커버리지 로테이션.
//
// 문제(2026-07 진단): 자동완성 시드·성과 키워드가 전부 "이미 쓴 글" 주변에서 나와
// 사과를 쓰면 사과 근처만 또 추천되는 피드백 루프가 생긴다.
// 해법: 최근 토픽이 어느 분류를 다뤘는지 세고, 오래 안 다룬 분류를
//   ① 프롬프트에 "이번에 우선할 분류"로 명시  ② 그 분류의 대표 소재를 자동완성 시드로 주입.
import { db } from "./db";
import { categoryTheme, type ThemeGroup } from "./anthropic";
import { sampleRandom } from "./naver-autocomplete";

export interface ThemeCoverage {
  group: ThemeGroup;
  recentCount: number; // 최근 토픽 중 이 분류에 매칭된 수
}

// 최근 N개 토픽을 분류에 매칭해 "덜 다룬 순"으로 반환.
// 매칭은 exemplar/라벨 단어의 부분 문자열 포함으로 근사한다 — 완벽할 필요 없이
// 로테이션이 한쪽으로 쏠리지만 않으면 된다.
export function getThemeCoverage(category: string, recentLimit = 60): ThemeCoverage[] {
  const theme = categoryTheme(category);
  if (!theme) return [];

  const rows = db()
    .prepare(
      `SELECT title, keyword FROM topics
       WHERE category = ? AND status != 'archived'
       ORDER BY id DESC LIMIT ?`
    )
    .all(category, recentLimit) as { title: string; keyword: string | null }[];

  const counts = theme.themes.map((group) => ({ group, recentCount: 0 }));
  for (const row of rows) {
    const text = `${row.title} ${row.keyword ?? ""}`.replace(/\s+/g, "");
    for (const entry of counts) {
      if (matchesGroup(text, entry.group)) entry.recentCount++;
    }
  }
  return counts.sort((a, b) => a.recentCount - b.recentCount);
}

function matchesGroup(compactText: string, group: ThemeGroup): boolean {
  for (const ex of group.exemplars) {
    if (compactText.includes(ex.replace(/\s+/g, ""))) return true;
  }
  return false;
}

// 덜 다룬 분류 상위 pickCount개 — 프롬프트 "우선 분류" 지시용.
export function underexploredGroups(category: string, pickCount = 3): ThemeGroup[] {
  return getThemeCoverage(category)
    .slice(0, pickCount)
    .map((c) => c.group);
}

// 덜 다룬 분류의 대표 소재를 자동완성 시드로 — 기존 글 키워드 편향을 상쇄한다.
// 이미 다룬 소재(최근 토픽에 등장)는 제외하고 랜덤 샘플.
export function explorationSeeds(category: string, count = 6): string[] {
  const theme = categoryTheme(category);
  if (!theme) return [];

  const recent = db()
    .prepare(
      `SELECT title, keyword FROM topics
       WHERE category = ? AND status != 'archived'
       ORDER BY id DESC LIMIT 60`
    )
    .all(category) as { title: string; keyword: string | null }[];
  const recentText = recent.map((r) => `${r.title} ${r.keyword ?? ""}`).join(" ").replace(/\s+/g, "");

  const pool: string[] = [];
  for (const group of underexploredGroups(category, 4)) {
    for (const ex of group.exemplars) {
      if (!recentText.includes(ex.replace(/\s+/g, ""))) pool.push(ex);
    }
  }
  return sampleRandom(pool, count);
}
