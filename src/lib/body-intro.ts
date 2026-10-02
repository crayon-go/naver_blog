// 본문 마크다운에서 첫 H2 앞 도입부를 잘라낸다. 편집 페이지(클라이언트)도 import하므로
// 서버 전용 모듈(account-context 등)을 끌어오면 안 된다 — content-studio.ts는 blog-identity를 거쳐
// node:async_hooks까지 닿아 Turbopack 클라이언트 번들이 깨진다(2026-10-02).

/** Returns null when the body has no H2 outside fences or contains an unclosed fence. */
export function extractBodyIntro(bodyMd: string): string | null {
  const lines = bodyMd.replace(/\r\n?/g, "\n").split("\n");
  const firstH2 = findFirstH2OutsideFences(lines);
  if (firstH2 == null || firstH2 < 0) return null;
  return lines.slice(0, firstH2).join("\n").trim();
}

export function findFirstH2OutsideFences(lines: readonly string[]): number | null {
  let fence: { marker: "`" | "~" | ":"; length: number } | null = null;
  let firstH2 = -1;
  for (let index = 0; index < lines.length; index++) {
    const trimmed = lines[index].trim();
    if (fence?.marker === ":") {
      if (trimmed === ":::") fence = null;
      continue;
    }
    if (fence && (fence.marker === "`" || fence.marker === "~")) {
      const closing = trimmed.match(/^(`+|~+)\s*$/)?.[1];
      if (closing?.[0] === fence.marker && closing.length >= fence.length) fence = null;
      continue;
    }
    const callout = trimmed.match(/^:::(quote|tip|warn|info)$/);
    if (callout) {
      fence = { marker: ":", length: 3 };
      continue;
    }
    const code = trimmed.match(/^(`{3,}|~{3,})/g)?.[0];
    if (code) {
      fence = { marker: code[0] as "`" | "~", length: code.length };
      continue;
    }
    if (fence == null && firstH2 < 0 && /^##(?!#)(?:\s+|$)/.test(lines[index])) firstH2 = index;
  }
  return fence == null ? firstH2 : null;
}
