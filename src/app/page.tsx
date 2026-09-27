import { redirect } from "next/navigation";
import { listAccounts } from "@/lib/account-context";

export const dynamic = "force-dynamic";

// 화면은 계정별 주소(/<계정 key>) 아래에 있다 — 루트는 기본 계정으로 보낸다.
export default function RootPage() {
  redirect(`/${encodeURIComponent(listAccounts()[0].key)}`);
}
