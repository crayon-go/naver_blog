import { ReaderPanel } from "../home/reader-board";
import { notFound } from "next/navigation";
import HomeClient from "../home-client";
import type { TopicRow } from "../home/types";
import { findAccount, runWithAccount } from "@/lib/account-context";
import { listTopics } from "@/lib/topics-query";
import { blogIdOrNull } from "@/lib/blog-identity";

export const dynamic = "force-dynamic";

export default async function Home({ params }: { params: Promise<{ account: string }> }) {
  const account = findAccount((await params).account);
  if (!account) notFound();
  // 레이아웃과 페이지는 따로 렌더링된다 — 계정 컨텍스트는 여기서 다시 연다.
  const { topics, blogId } = runWithAccount(account, () => ({
    topics: listTopics() as TopicRow[],
    blogId: blogIdOrNull(),
  }));
  // 블로그 ID는 서버 환경변수·계정 목록에만 있다 — 헤더 표시용으로 내려준다(코드에 하드코딩하지 않는다).
  return <HomeClient overview={<ReaderPanel />} initialTopics={topics} blogId={blogId} />;
}
