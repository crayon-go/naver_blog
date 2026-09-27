import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AccountProvider } from "@/lib/account-client";
import { findAccount, listAccounts } from "@/lib/account-context";
import AccountBar from "./account-bar";

// 블로그 계정별 화면(/<계정 key>/...). 서버·ticker는 하나고, 화면·API 호출만 계정을 고른다.
export const dynamic = "force-dynamic";

type Props = { children: React.ReactNode; params: Promise<{ account: string }> };

export async function generateMetadata({ params }: Omit<Props, "children">): Promise<Metadata> {
  const account = findAccount((await params).account);
  return { title: account ? `발행 스튜디오 · ${account.label}` : "발행 스튜디오" };
}

export default async function AccountLayout({ children, params }: Props) {
  const account = findAccount((await params).account);
  if (!account) notFound();
  const accounts = listAccounts().map((item) => ({
    key: item.key,
    label: item.label,
    isDefault: item.isDefault,
    blogId: item.blogId,
    blogName: item.blogName,
    greeting: item.greeting,
  }));
  return (
    <AccountProvider account={{ key: account.key, label: account.label, isDefault: account.isDefault }}>
      <AccountBar accounts={accounts} />
      {children}
    </AccountProvider>
  );
}
