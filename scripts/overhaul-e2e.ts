// 개편 형식 한 편을 처음부터 끝까지(추천 → 형식별 초안 → 인포그래픽 그림) 만들어 보는 점검(2026-12-13). 발행하지 않는다.
// 만든 주제는 검토 완료 전 단계(review)로 남는다 — 확인 뒤 필요 없으면 --archive로 보관 처리.
// 실행: tsx --env-file=.env.local scripts/overhaul-e2e.ts --account <key> [--timing evergreen|issue]
//       tsx --env-file=.env.local scripts/overhaul-e2e.ts --account <key> --archive <topicId>
import { listAccounts, runWithAccount } from "../src/lib/account-context";
import { db } from "../src/lib/db";
import { startDraftGeneration } from "../src/lib/draft-generation";
import { startImageGeneration } from "../src/lib/image-generation";
import { waitForJobFinal } from "../src/lib/job-registry";
import { runOverhaulSuggest } from "../src/lib/overhaul-suggest";

const arg = (name: string) => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };

async function main() {
  const account = listAccounts().find((item) => item.key === arg("--account"));
  if (!account) throw new Error("--account <key> 필수");
  await runWithAccount(account, async () => {
    const archive = arg("--archive");
    if (archive) {
      db().prepare("UPDATE topics SET status = 'archived' WHERE id = ?").run(Number(archive));
      console.log("보관 처리:", archive);
      return;
    }
    const timing = arg("--timing") === "issue" ? "issue" : "evergreen";
    const suggestion = await runOverhaulSuggest({ count: 1, timing });
    const topicId = suggestion.ids[0];
    if (!topicId) throw new Error(`추천 0건: ${JSON.stringify(suggestion.rejected.slice(0, 3))}`);
    const topic = db().prepare("SELECT id, title, keyword, category FROM topics WHERE id = ?").get(topicId) as { id: number; title: string; keyword: string; category: string };
    console.log("주제:", topic);
    const draftJob = startDraftGeneration(topicId);
    if (!draftJob.ok) throw new Error(`초안 시작 실패: ${JSON.stringify(draftJob)}`);
    await waitForJobFinal(draftJob.job);
    const draft = db().prepare("SELECT id, title, length(body_md) AS len FROM drafts WHERE topic_id = ?").get(topicId) as { id: number; title: string; len: number } | undefined;
    if (!draft) throw new Error("초안 없음(로그 확인)");
    console.log("초안:", draft);
    const imageJob = startImageGeneration(draft.id, { onlyMissing: true });
    if (!imageJob.ok) throw new Error(`이미지 시작 실패: ${JSON.stringify(imageJob)}`);
    await waitForJobFinal(imageJob.job);
    const payload = db().prepare("SELECT payload FROM draft_body_images WHERE draft_id = ?").get(draft.id) as { payload: string } | undefined;
    const images = payload ? (JSON.parse(payload.payload).images as { sectionIndex: number; status: string; imageUrl?: string }[]) : [];
    console.log("그림:", images.map((image) => `${image.sectionIndex}:${image.status}`).join(" "));
    console.log(`topicId=${topicId} draftId=${draft.id}`);
  });
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
