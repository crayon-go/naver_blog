import { redirect } from "next/navigation";
import { listAccounts } from "@/lib/account-context";

export const dynamic = "force-dynamic";

// 계정별 주소 도입 전 북마크(/neighbors) 호환 — 기본 계정 화면으로 보낸다.
export default function LegacyNeighborsPage() {
  redirect(`/${encodeURIComponent(listAccounts()[0].key)}/neighbors`);
}
