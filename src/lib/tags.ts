export function normalizeNaverTag(tag: string): string {
  return tag
    .trim()
    .replace(/^#+/, "")
    .replace(/[\s\u00a0]+/g, "")
    .replace(/[，、]/g, "")
    .trim();
}

export function normalizeNaverTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = normalizeNaverTag(raw);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

export function parseNaverTags(input: string | null | undefined): string[] {
  return normalizeNaverTags((input ?? "").split(","));
}
