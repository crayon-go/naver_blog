// 관련글 선택 — 같은 카테고리에서 이미 발행된 글(naver_post_url 보유)의 링크 주소를 고른다.
// 본문 끝에 "URL 주소만" 넣으면 네이버가 썸네일 카드로 변환한다(마크다운 제목·하이퍼링크 ❌).
// 실제 본문 삽입은 naver-publisher의 typeRelatedUrls가 담당. 여기서는 URL 목록만 고른다.
//
// 규칙:
//   - 관련글은 반드시 "같은 카테고리"의 글만. (건강 리뷰 글 → 건강 리뷰 글만)
//   - 모든 카테고리에 적용.
//   - 한 글에 중복 없는 최대 3개. 후보가 부족하면 있는 만큼만(1~2개), 0개면 안 붙임.
//   - 내용이 가까운 글 먼저(2026-11-19): 키워드·제목 낱말이 겹치는 글에 가점. 허리복대 글 아래에 비타민D·구내염·들깨가
//     붙어 독자가 이어 읽을 이유가 없었다. 겹치는 글이 없으면 예전처럼 덜 노출된 글부터.
//   - 소외되는 글 없이 골고루: 관련글로 적게 노출된 글을 우선 선택(related_link_usage 추적).
//
// 예약 발행 글은 게시 전까지 url이 비어 있으므로, 호출 전에 backfillPostUrls()로 채워야 한다.
// 사용 횟수 기록(recordRelatedLinkUsage)은 실제 발행 성공 후 호출자가 부른다 — 미리보기/CLI는
// selectRelatedPosts만 호출하므로 카운트가 오염되지 않는다.

import { db } from "./db";
import { requireBlogId } from "./blog-identity";

// 최대 3개까지 붙인다. 후보가 부족하면 있는 만큼만(1~2개) 붙인다.
const PICK_COUNT = 3;

interface PublishedPost {
  draftId: number;
  title: string;
  keyword: string | null;
  url: string;
  usedCount: number; // 관련글로 노출된 횟수(분배용)
  topicCluster: string | null;
}

interface CurrentPostContext {
  topicCluster: string | null;
  title: string;
  keyword: string | null;
}

function fetchCurrentContext(draftId: number): CurrentPostContext {
  return db()
    .prepare(
      `SELECT t.topic_cluster AS topicCluster, COALESCE(d.title, t.title) AS title, t.keyword AS keyword
       FROM drafts d JOIN topics t ON t.id = d.topic_id
       WHERE d.id = ?`
    )
    .get(draftId) as CurrentPostContext | undefined ?? { topicCluster: null, title: "", keyword: null };
}

// 같은 카테고리의 발행 완료 글(현재 draft 제외)을 노출 횟수와 함께 조회.
function fetchPublishedInCategory(
  category: string,
  excludeDraftId: number
): PublishedPost[] {
  return db()
    .prepare(
      `SELECT d.id AS draftId,
              d.title AS title,
              t.keyword AS keyword,
              ps.naver_post_url AS url,
              COALESCE(u.used_count, 0) AS usedCount,
              t.topic_cluster AS topicCluster
       FROM publish_schedules ps
       JOIN drafts d ON d.id = ps.draft_id
       JOIN topics t ON t.id = d.topic_id
       LEFT JOIN related_link_usage u ON u.draft_id = d.id
        WHERE ps.status IN ('submitted', 'submitted_unverified')
          AND ps.naver_post_url IS NOT NULL
         AND ps.naver_post_url <> ''
         AND t.category = ?
         AND d.id <> ?`
    )
    .all(category, excludeDraftId) as PublishedPost[];
}


// naver_post_url은 발행 경로에 따라 두 형태로 저장된다:
//   - 깔끔형: https://blog.naver.com/{id}/{logNo}
//   - PostList형: https://blog.naver.com/PostList.naver?blogId=..&Redirect=List&logNo=..&...
// 관련글로 본문에 타이핑할 때는 반드시 깔끔형이어야 썸네일 카드로 자동 변환된다.
function normalizePostUrl(raw: string): string {
  const logNo =
    raw.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ??
    raw.match(/[?&]logNo=(\d+)/)?.[1];
  if (logNo) return `https://blog.naver.com/${requireBlogId()}/${logNo}`;
  return raw; // logNo를 못 찾으면 원본 그대로(드묾).
}

// 점수 = 같은 클러스터 가점 − 노출 횟수 감점. 공감·댓글·조회수 가점은 2026-09-06 제거 —
// 성과 수집을 걷어냈고, 그 가점은 오래된 글(누적치 큼)에만 유리해 분배 취지와도 어긋났다.
// 내용 가까움 가점은 노출 감점(최대 24)보다 크게 둔다 — 겹치는 글이 있으면 여러 번 쓰였어도 그 글이 먼저다.
export function scoreRelatedPost(input: { sameCluster: boolean; usedCount: number; keywordOverlap?: number; titleOverlap?: number }): number {
  let score = 50;
  if (input.sameCluster) score += 28;
  score += Math.min(40, (input.keywordOverlap ?? 0) * 20);
  score += Math.min(16, (input.titleOverlap ?? 0) * 8);
  score -= Math.min(24, input.usedCount * 6);
  return Math.round(score);
}

// 어느 글에나 나오는 낱말 — 겹쳐도 내용이 가깝다는 뜻이 아니다.
const RELATED_STOPWORDS = new Set([
  "방법", "하는", "하는법", "이유", "기준", "확인", "확인할", "차이", "주의", "주의점", "순서", "요령", "정리", "효능", "부작용",
  "증상", "원인", "먼저", "전에", "때문", "어떻게", "무엇", "어느", "경우", "부모님", "어르신", "노인", "우리", "집에서",
  "있을까", "될까", "할까", "까요", "하면", "보면", "때는", "이럴", "그리고", "종류", "관리", "관리법", "비교", "가지",
  "오래", "자주", "매일", "처음", "다시", "시간", "사기", "점검", "불편", "생기", "착용",
]);

const RELATED_PREDICATE_RE = /(까요|을까|일까|될까|할까|날까|올까|나요|세요|어요|아요|해요|예요|에요|니다|하면|으면|라면|다면|는데|지만|해서|하고|하기|해도|하는|되는|있는|없는|였어요|었어요|았어요|[가-힣]면|기는|리는)$/;
const RELATED_PARTICLE_RE = /(에서|으로|부터|까지|보다|처럼|에게|은|는|이|가|을|를|의|에|도|만|로|와|과)$/;

/** 제목·키워드에서 내용 낱말(2자 이상 한글·영숫자, 흔한 말 제외)을 뽑는다. */
export function relatedTokens(text: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const raw of (text ?? "").toLowerCase().split(/[^가-힣a-z0-9]+/)) {
    // 서술어("맞을까요", "나올까", "달랐어요")는 내용 낱말이 아니다 — "…어느 쪽이 맞을까요"끼리 묶이지 않게 뺀다.
    if (RELATED_PREDICATE_RE.test(raw)) continue;
    // 조사를 떼어 낸다("앞코에는" → "앞코"). 떼고 나면 한 글자만 남는 짧은 말("쪽이", "먹는")은 버린다.
    let token = raw;
    while ([...token].length > 2 && RELATED_PARTICLE_RE.test(token)) token = token.replace(RELATED_PARTICLE_RE, "");
    if ([...token].length <= 2 && RELATED_PARTICLE_RE.test(token)) continue;
    if ([...token].length < 2 || RELATED_STOPWORDS.has(token)) continue;
    out.add(token);
  }
  return out;
}

// 같은 낱말이거나, 한쪽이 다른 쪽을 포함하거나(허리 ⊂ 허리복대), 앞 세 글자가 같으면(대상포진·대상포진증상) 겹친 것으로 본다.
function sameTopicWord(x: string, y: string): boolean {
  if (x === y || x.includes(y) || y.includes(x)) return true;
  const a = [...x];
  const b = [...y];
  return a.length >= 3 && b.length >= 3 && a.slice(0, 3).join("") === b.slice(0, 3).join("");
}

function sharedCount(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const x of a) if ([...b].some((y) => sameTopicWord(x, y))) n++;
  return n;
}

function pickBalanced(posts: PublishedPost[], n: number, current: CurrentPostContext): PublishedPost[] {
  const currentKeyword = relatedTokens(current.keyword);
  const currentTitle = relatedTokens(current.title);
  return [...posts]
    .map((post) => {
      const postKeyword = relatedTokens(post.keyword);
      const keywordOverlap = sharedCount(currentKeyword, new Set([...postKeyword, ...relatedTokens(post.title)]));
      // 제목끼리 겹침은 키워드로 이미 센 낱말을 빼고 센다.
      const titleOnly = new Set([...currentTitle].filter((token) => !currentKeyword.has(token)));
      return {
        post,
        score: scoreRelatedPost({
          sameCluster: Boolean(current.topicCluster && post.topicCluster && current.topicCluster === post.topicCluster),
          usedCount: post.usedCount,
          keywordOverlap,
          titleOverlap: sharedCount(titleOnly, relatedTokens(post.title)),
        }),
      };
    })
    .sort((a, b) => b.score - a.score || a.post.usedCount - b.post.usedCount || a.post.draftId - b.post.draftId)
    .slice(0, n)
    .map((item) => item.post);
}

// 관련글로 선택된 글 목록(draftId 포함). 분배·카운팅을 위해 빌드와 분리해 노출.
export interface RelatedPick {
  draftId: number;
  title: string;
  url: string;
}

// 같은 카테고리에서 골고루 분배로 최대 PICK_COUNT개를 고른다. 부수효과 없음.
export function selectRelatedPosts(
  category: string,
  draftId: number
): RelatedPick[] {
  const published = fetchPublishedInCategory(category, draftId);
  if (published.length === 0) return [];
  const current = fetchCurrentContext(draftId);
  return pickBalanced(published, Math.min(PICK_COUNT, published.length), current).map((p) => ({
    draftId: p.draftId,
    title: p.title,
    url: normalizePostUrl(p.url),
  }));
}

// 선택된 글들의 노출 횟수를 +1 한다. 실제 발행 성공 후 호출자가 부른다.
export function recordRelatedLinkUsage(draftIds: number[]): void {
  if (draftIds.length === 0) return;
  const stmt = db().prepare(
    `INSERT INTO related_link_usage (draft_id, used_count, last_used_at)
     VALUES (?, 1, datetime('now'))
     ON CONFLICT(draft_id) DO UPDATE SET
       used_count = used_count + 1,
       last_used_at = datetime('now')`
  );
  const tx = db().transaction((ids: number[]) => {
    for (const id of ids) stmt.run(id);
  });
  tx(draftIds);
}
