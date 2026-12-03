// 쿠팡파트너스 실적 보기(필요할 때만): npm run coupang:report [-- --days 30]
// 클릭·주문·수익을 블로그별·카테고리별·글별로 보여 준다. 네이버에는 접속하지 않는다.
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { listAccounts } from "../src/lib/account-context";
import { coupangApiKeys } from "../src/lib/coupang-open-api";
import { fetchCoupangReport, summarizeCoupangReport, type CoupangCancelRow, type CoupangClickRow, type CoupangOrderRow, type LinkedPost } from "../src/lib/coupang-report";

const daysArg = process.argv.indexOf("--days");
const days = daysArg > 0 ? Math.max(1, Math.min(90, Number(process.argv[daysArg + 1]) || 30)) : 30;
const ymd = (d: Date) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10).replace(/-/g, "");
const end = new Date(Date.now() - 86_400_000); // 실적은 매일 15시에 전날까지 갱신된다
const start = new Date(end.getTime() - (days - 1) * 86_400_000);

const keys = coupangApiKeys();
if (!keys) {
  console.error(".env.local에 COUPANG_PARTNERS_ACCESS_KEY / COUPANG_PARTNERS_SECRET_KEY가 없습니다.");
  process.exit(1);
}
const apiKeys = keys;

const linked = new Map<string, LinkedPost>();
for (const account of listAccounts()) {
  const dir = path.join(account.dataDir, "affiliate-links");
  const dbFile = path.join(account.dataDir, "studio.db");
  if (!fs.existsSync(dir) || !fs.existsSync(dbFile)) continue;
  const db = new Database(dbFile, { readonly: true });
  const categoryOf = db.prepare("SELECT t.category FROM drafts d JOIN topics t ON t.id = d.topic_id WHERE d.id = ?");
  for (const file of fs.readdirSync(dir).filter((name) => /^\d+\.json$/.test(name))) {
    try {
      const plan = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")) as { provider?: string; title?: string; picks?: { productId: number; productName: string; backup?: { productId: number; productName: string } }[] };
      if (plan.provider !== "coupang") continue;
      const draftId = Number(file.slice(0, -5));
      const category = ((categoryOf.get(draftId) as { category?: string } | undefined)?.category ?? "?").split("::").pop() ?? "?";
      for (const pick of plan.picks ?? []) {
        const base = { account: account.label, draftId, title: plan.title ?? "", category };
        linked.set(String(pick.productId), { ...base, productName: pick.productName, backup: false });
        if (pick.backup && !linked.has(String(pick.backup.productId))) linked.set(String(pick.backup.productId), { ...base, productName: pick.backup.productName, backup: true });
      }
    } catch {
      // 깨진 기록은 건너뛴다.
    }
  }
  db.close();
}

async function main() {
  const [clicks, orders, cancels] = await Promise.all([
    fetchCoupangReport<CoupangClickRow>(apiKeys, "clicks", ymd(start), ymd(end)),
    fetchCoupangReport<CoupangOrderRow>(apiKeys, "orders", ymd(start), ymd(end)),
    fetchCoupangReport<CoupangCancelRow>(apiKeys, "cancels", ymd(start), ymd(end)),
  ]);
  const s = summarizeCoupangReport(clicks, orders, cancels, linked);
  const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;
  console.log(`쿠팡파트너스 실적 ${ymd(start)}~${ymd(end)} (${days}일)`);
  console.log(`  클릭 ${s.clicks} · 주문 ${s.orders} · 취소 ${s.cancels} · 수익 ${won(s.commission)} · 구매액 ${won(s.gmv)} · 클릭당 ${s.clicks ? won(Math.round(s.commission / s.clicks)) : "-"}`);
  console.log(`  글 상품으로 확인 못 한 클릭 ${s.unknownClicks}`);
  console.log("\n블로그별");
  for (const [account, v] of Object.entries(s.byAccount)) console.log(`  ${account}: 클릭 ${v.clicks} · 주문 ${v.orders} · 수익 ${won(v.commission)}`);
  console.log("\n카테고리별 클릭");
  for (const [category, n] of Object.entries(s.byCategory).sort((a, b) => b[1] - a[1])) console.log(`  ${category}: ${n}`);
  console.log("\n클릭 많은 글");
  for (const { clicks: n, post } of s.topPosts) console.log(`  ${n} · ${post.account} · ${post.title} → ${post.productName.slice(0, 30)}${post.backup ? " (예비)" : ""}`);
  console.log("\n주문");
  for (const line of s.orderLines) console.log(`  ${line.date} ${line.bought.slice(0, 30)} · 수익 ${won(line.commission)} · ${line.sameProduct ? "링크한 상품" : "다른 상품"} · ${line.linked}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
