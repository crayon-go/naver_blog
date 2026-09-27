import { redirect } from "next/navigation";
import { listAccounts } from "@/lib/account-context";

export const dynamic = "force-dynamic";

// 계정별 주소 도입 전 북마크(/edit/<id>) 호환 — 초안 id는 기본 계정 DB의 것이다.
export default async function LegacyEditPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  redirect(`/${encodeURIComponent(listAccounts()[0].key)}/edit/${encodeURIComponent(id)}`);
}
