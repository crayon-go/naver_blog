import HomeClient from "./home-client";
import type { TopicRow } from "./home/types";
import { listTopics } from "@/lib/topics-query";
import { blogIdOrNull } from "@/lib/blog-identity";

export const dynamic = "force-dynamic";

export default function Home() {
  const topics = listTopics() as TopicRow[];
  // 블로그 ID는 서버 환경변수에만 있다 — 헤더 표시용으로 내려준다(코드에 하드코딩하지 않는다).
  return <HomeClient initialTopics={topics} blogId={blogIdOrNull()} />;
}
