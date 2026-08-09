export type TopicStatus =
  | "queued"
  | "drafting"
  | "thumbnailing"
  | "review"
  | "review_done"
  | "scheduled"
  | "published"
  | "archived";

export interface TopicRow {
  id: number;
  title: string;
  keyword: string | null;
  category: string;
  difficulty: number;
  status: TopicStatus;
  draft_id: number | null;
  scheduled_at: string | null;
  schedule_status: "pending" | "processing" | "submitted" | "submitted_unverified" | "failed" | null;
  naver_post_url: string | null;
  topic_source: string | null;
  topic_intent: string | null;
  topic_cluster: string | null;
  topic_strategy: string | null;
  suggestion_score: number | null;
  suggestion_reason: string | null;
  competition_score: number | null;
  competition_summary: string | null;
}

export interface TopicClusterSummary {
  cluster: string;
  posts: number;
  queued: number;
  review: number;
  scheduled: number;
  published: number;
  totalSympathy: number;
  totalComment: number;
  avgSympathy: number;
  avgComment: number;
  latestCreatedAt: string | null;
  sampleTitles: string[];
  recommendation: "expand" | "maintain" | "watch";
}

export interface InflowKeywordOpportunity {
  query: string;
  rank: number | null;
  rankChange: number | null;
  ratio: number | null;
  score: number;
  cluster: string;
  existingTopics: number;
  publishedTopics: number;
  scheduledTopics: number;
  reason: string;
  suggestedAngles: string[];
}

export type Status = TopicRow["status"];

// 'candidates'  : queued + drafting + review (작업 진행 중)
// 'review_done' : 검토 완료 — 다음 '발행' 버튼 클릭 대상
// 'scheduled'   : 네이버에 예약등록 완료, 아직 발행 시각 안 됨
// 'published'   : 실제 발행 완료
export type Section = "candidates" | "review_done" | "scheduled" | "published";

export interface CreatingState {
  topicId: number;
  draftId: number | null;
  phase: "drafting" | "thumbnailing";
  abort: AbortController;
  startedAt: number;
  outputTokens: number;
  outputChars: number;
  estimatedTotal: number;
  lastTokenAt: number; // 마지막으로 토큰을 받은 시각 (stall 감지)
  // 썸네일 단계용 — 슬롯 done 카운트
  thumbsTotal: number;
  thumbsDone: number;
}

export interface PublishCardProgress {
  draftId: number;
  step: string;
  percent: number;
}
