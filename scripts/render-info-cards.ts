// 초안 본문으로 정보 카드(info-cards.ts)를 그려 보는 확인용 스크립트 — 발행·DB 변경 없음.
// 사용: npx tsx scripts/render-info-cards.ts --draft 1320 [--account ai_daily] [--out /tmp/cards]
import fs from "node:fs/promises";
import path from "node:path";
import { db } from "../src/lib/db";
import { planInfoCards, renderInfoCard } from "../src/lib/info-cards";
import { blogName } from "../src/lib/blog-identity";
import { currentAccountKeyOrNull, listAccounts, runWithAccount } from "../src/lib/account-context";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const draftIds = (arg("draft") ?? "").split(",").map(Number).filter(Boolean);
  if (!draftIds.length) throw new Error("--draft <id[,id]> 가 필요합니다.");
  const out = arg("out") ?? "/tmp/info-cards";
  await fs.mkdir(out, { recursive: true });
  for (const draftId of draftIds) {
    const row = db().prepare("SELECT body_md, title FROM drafts WHERE id = ?").get(draftId) as { body_md: string | null; title: string } | undefined;
    if (!row) { console.log(`#${draftId} 없음`); continue; }
    const plans = planInfoCards(row.body_md ?? "");
    console.log(`#${draftId} ${row.title} — 카드 ${plans.length}장`);
    for (const plan of plans) {
      const file = path.join(out, `${draftId}-${plan.sectionIndex}-${plan.kind}.jpg`);
      await fs.writeFile(file, await renderInfoCard(plan, { accountKey: currentAccountKeyOrNull(), footer: blogName() }));
      console.log(`  ${plan.kind} '${plan.heading}' → ${file}`);
    }
  }
}

runWithAccount(arg("account") ?? listAccounts()[0], main).catch((error) => { console.error(error); process.exit(1); });
