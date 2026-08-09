import { db } from "./db";
import { inferTopicCluster } from "./topic-strategy";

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

interface KeywordRow {
  query: string;
  rank: number | null;
  rankChange: number | null;
  ratio: number | null;
}

interface TopicRow {
  title: string;
  keyword: string | null;
  status: string;
  topicCluster: string | null;
}

function normalize(s: string): string {
  return s.replace(/\s+/g, "").toLowerCase();
}

function suggestedAngles(query: string): string[] {
  const base = query.trim();
  if (!base) return [];
  if (/(가격|마운자로)/.test(base)) {
    return [
      `${base} 비용과 확인할 점`,
      `${base} 처방 전 주의사항`,
      `${base} 궁금한 점 정리`,
    ];
  }
  if (/러브버그/.test(base)) {
    return [
      `${base} 생기는 이유와 대처법`,
      `${base} 퇴치법과 주의할 점`,
      `${base} 물림 걱정될 때 확인할 점`,
    ];
  }
  if (/(증상|통증|대상포진|당뇨)/.test(base)) {
    return [
      `${base} 원인과 확인할 점`,
      `${base} 대처법과 주의할 신호`,
      `${base} 병원 상담이 필요한 경우`,
    ];
  }
  if (/(효능|영양|마그네슘|살구|자두|블루베리)/.test(base)) {
    return [
      `${base}과 부작용 정리`,
      `${base} 먹는 법과 하루 적정량`,
      `${base} 주의할 사람`,
    ];
  }
  return [
    `${base} 원인과 확인할 점`,
    `${base} 방법과 주의할 점`,
    `${base} 중장년이 확인할 부분`,
  ];
}

export function scoreInflowKeyword(input: {
  rank: number | null;
  rankChange: number | null;
  ratio: number | null;
  existingTopics: number;
  publishedTopics: number;
}): number {
  let score = 50;
  if (input.rank != null) score += Math.max(0, 22 - input.rank);
  if (input.rankChange == null) score += 6; // new 키워드
  else if (input.rankChange > 0) score += Math.min(18, input.rankChange);
  else if (input.rankChange < 0) score -= Math.min(10, Math.abs(input.rankChange));
  if (input.ratio != null) score += Math.min(14, Math.round(input.ratio * 5000));
  if (input.existingTopics === 0) score += 12;
  else if (input.publishedTopics === 0) score += 6;
  else score -= Math.min(12, input.existingTopics * 2);
  return Math.max(1, Math.min(100, Math.round(score)));
}

export function getInflowKeywordOpportunities(limit = 12): InflowKeywordOpportunity[] {
  const latest = db()
    .prepare("SELECT MAX(measured_date) AS measuredDate FROM creator_advisor_trend_keywords WHERE category = '건강·의학'")
    .get() as { measuredDate: string | null };
  if (!latest.measuredDate) return [];
  const keywords = db()
    .prepare(
      `SELECT query, rank, rank_change AS rankChange, ratio
       FROM creator_advisor_trend_keywords
       WHERE measured_date = ? AND category = '건강·의학'
       ORDER BY rank ASC
       LIMIT 30`
    )
    .all(latest.measuredDate) as KeywordRow[];
  const topics = db()
    .prepare("SELECT title, keyword, status, topic_cluster AS topicCluster FROM topics WHERE status != 'archived'")
    .all() as TopicRow[];

  return keywords
    .map((keyword) => {
      const cluster = inferTopicCluster(keyword.query, keyword.query);
      const q = normalize(keyword.query);
      const related = topics.filter((topic) => {
        const topicCluster = topic.topicCluster?.trim() || inferTopicCluster(topic.title, topic.keyword);
        return topicCluster === cluster || normalize(topic.title).includes(q) || (topic.keyword ? normalize(topic.keyword).includes(q) : false);
      });
      const publishedTopics = related.filter((topic) => topic.status === "published").length;
      const scheduledTopics = related.filter((topic) => topic.status === "scheduled").length;
      const score = scoreInflowKeyword({
        rank: keyword.rank,
        rankChange: keyword.rankChange,
        ratio: keyword.ratio,
        existingTopics: related.length,
        publishedTopics,
      });
      const reason = [
        keyword.rank != null ? `${keyword.rank}위` : null,
        keyword.rankChange == null ? "신규" : keyword.rankChange > 0 ? `+${keyword.rankChange}` : keyword.rankChange < 0 ? `${keyword.rankChange}` : "변동없음",
        related.length === 0 ? "미작성 소재" : `관련 글 ${related.length}개`,
      ].filter(Boolean).join(" · ");
      return {
        query: keyword.query,
        rank: keyword.rank,
        rankChange: keyword.rankChange,
        ratio: keyword.ratio,
        score,
        cluster,
        existingTopics: related.length,
        publishedTopics,
        scheduledTopics,
        reason,
        suggestedAngles: suggestedAngles(keyword.query),
      };
    })
    .sort((a, b) => b.score - a.score || (a.rank ?? 999) - (b.rank ?? 999))
    .slice(0, limit);
}
