export type TemplateRiskLevel = "safe" | "warn" | "risky";

export interface TemplateRisk {
  level: TemplateRiskLevel;
  reasons: string[];
}

export const SAFE_COMMENT_FALLBACKS = [
  "좋은 글 잘 읽었습니다. 정리해주신 내용이 도움이 됐어요.",
  "관심 있던 주제라 끝까지 읽었습니다. 유익한 정보 감사합니다.",
  "내용이 깔끔하게 정리되어 있어 참고가 됐습니다.",
  "공감되는 내용이 많았습니다. 좋은 하루 보내세요.",
];

const RISK_PATTERNS: { re: RegExp; reason: string; level: Exclude<TemplateRiskLevel, "safe"> }[] = [
  { re: /(반사|맞팔|맞구독|서이추|품앗이)/i, reason: "상호반응 요구", level: "risky" },
  { re: /(제\s*블로그|제\s*글|놀러오세요|방문\s*부탁|와주세요)/i, reason: "자기 블로그 유도", level: "risky" },
  { re: /(구독하고|구독\s*누르고|공감\s*누르고|공감\s*꾹|꾸욱|꾹\s*누르고)/i, reason: "공감/구독 유도", level: "warn" },
  { re: /^(잘\s*(봤어요|보고갑니다|읽었습니다|읽고갑니다)|좋은\s*글\s*감사합니다)[.!\s~]*$/i, reason: "너무 짧고 일반적", level: "warn" },
  { re: /[😀-🙏✨💖😊]{2,}/u, reason: "이모지 과다", level: "warn" },
];

export function analyzeTemplateRisk(template: string): TemplateRisk {
  const text = template.trim();
  const reasons: string[] = [];
  let level: TemplateRiskLevel = "safe";

  for (const pattern of RISK_PATTERNS) {
    if (!pattern.re.test(text)) continue;
    reasons.push(pattern.reason);
    if (pattern.level === "risky") level = "risky";
    else if (level === "safe") level = "warn";
  }

  if (text.length > 0 && text.length < 12) {
    reasons.push("문구가 너무 짧음");
    if (level === "safe") level = "warn";
  }

  return { level, reasons: [...new Set(reasons)] };
}

export function summarizeTemplateRisks(templates: string[]): { risky: number; warn: number } {
  return templates.reduce(
    (acc, template) => {
      const risk = analyzeTemplateRisk(template);
      if (risk.level === "risky") acc.risky += 1;
      if (risk.level === "warn") acc.warn += 1;
      return acc;
    },
    { risky: 0, warn: 0 }
  );
}

export function safeCommentTemplates(templates: string[]): string[] {
  const safe = templates
    .map((template) => template.trim())
    .filter(Boolean)
    .filter((template) => analyzeTemplateRisk(template).level === "safe");
  return safe.length > 0 ? [...new Set(safe)] : SAFE_COMMENT_FALLBACKS;
}

export function isSafeCommentText(comment: string): boolean {
  return analyzeTemplateRisk(comment).level === "safe";
}
