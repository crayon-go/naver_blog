export type TemplateRiskLevel = "safe" | "warn" | "risky";

export interface TemplateRisk {
  level: TemplateRiskLevel;
  reasons: string[];
}

const RISK_PATTERNS: { re: RegExp; reason: string; level: Exclude<TemplateRiskLevel, "safe"> }[] = [
  { re: /https?:\/\/|www\.|카톡|오픈채팅|(?:^|\D)01[016789][- .]?\d{3,4}[- .]?\d{4}(?!\d)/i, reason: "외부 연락처·링크", level: "risky" },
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

export function isSafeCommentText(comment: string): boolean {
  return analyzeTemplateRisk(comment).level === "safe";
}
