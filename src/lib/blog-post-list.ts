// 내 블로그 전체 글 목록을 모바일 목록 API로 한 번에 읽는 공용 모듈.
//
//   GET /api/blogs/{blogId}/post-list?categoryNo=0&itemCount=30&page=N
//   응답 items[]에 제목·공감·댓글·조회수·카테고리가 함께 온다. 30글당 호출 1회.
//
// 이 모듈이 생긴 이유(2026-08-11):
//   성과 수집(post-metrics)은 글마다 PostView를 열어 위젯을 긁었고, URL 백필(post-url-backfill)은
//   PostList를 최대 40번 스크롤해 링크를 모았다. 둘 다 글 수에 선형으로 늘어나 락을 오래 잡았다.
//   목록 API 하나로 두 작업이 필요한 데이터를 모두 얻으므로, 페이징 로직을 여기 한 곳에 둔다.
//
// 인증 불필요: 공개글 전용 API라 비로그인 컨텍스트에서도 같은 결과가 나온다(실측 218 = 218).
//   덕분에 이 API를 쓰는 작업은 세션 만료와 무관하게 성공한다.
//
// 상한: itemCount는 30이 최대다(50 이상은 HTTP 400 — 2026-08-11 probe로 확정).

// 목록 1페이지 크기. 50 이상은 400이라 30이 상한이다.
const PAGE_SIZE = 30;
// 페이징 안전 상한 — 30 × 200 = 6,000글. 무한 루프 방지용 backstop.
const MAX_PAGES = 200;

export interface BlogPostListItem {
  logNo: string;
  // 목록 API의 제목 필드는 titleWithInspectMessage다(제재 문구가 붙을 수 있어 이 이름).
  title: string;
  sympathy: number | null;
  comment: number | null;
  readCount: number | null;
  categoryName: string | null;
  // 발행 시각(epoch ms). 없으면 null.
  addDate: number | null;
}

// 전체 글을 logNo 기준 Map으로 반환한다. 최신 글이 먼저 오므로 같은 logNo는 첫 값을 유지한다.
export async function fetchAllBlogPosts(
  page: import("playwright").Page,
  blogId: string,
  onProgress: (msg: string) => void = () => {}
): Promise<Map<string, BlogPostListItem>> {
  const all = new Map<string, BlogPostListItem>();
  for (let pageNo = 1; pageNo <= MAX_PAGES; pageNo++) {
    const items = (await page.evaluate(
      // tsx __name 회피: 화살표 함수 본문만 사용(명명 함수 금지 — 참조 시 ReferenceError).
      async (url) => {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) throw new Error(`post-list HTTP ${res.status}`);
        const json = (await res.json()) as {
          result?: {
            items?: {
              logNo: number | string;
              titleWithInspectMessage?: string;
              commentCnt?: number;
              sympathyCnt?: number;
              readCount?: number;
              categoryName?: string;
              addDate?: number;
            }[];
          };
        };
        return (json.result?.items ?? []).map((item) => ({
          logNo: String(item.logNo),
          title: typeof item.titleWithInspectMessage === "string" ? item.titleWithInspectMessage : "",
          sympathy: typeof item.sympathyCnt === "number" ? item.sympathyCnt : null,
          comment: typeof item.commentCnt === "number" ? item.commentCnt : null,
          readCount: typeof item.readCount === "number" ? item.readCount : null,
          categoryName: typeof item.categoryName === "string" ? item.categoryName : null,
          addDate: typeof item.addDate === "number" ? item.addDate : null,
        }));
      },
      `/api/blogs/${blogId}/post-list?categoryNo=0&itemCount=${PAGE_SIZE}&page=${pageNo}`
    )) as BlogPostListItem[];

    if (items.length === 0) break;
    for (const item of items) if (!all.has(item.logNo)) all.set(item.logNo, item);
    onProgress(`목록 ${pageNo}페이지: 누적 ${all.size}글`);
    // 마지막 페이지면 다음 호출은 빈 배열 — 미리 끊어 호출 1회를 아낀다.
    if (items.length < PAGE_SIZE) break;
  }
  return all;
}

// 목록 API를 호출할 수 있는 페이지로 이동시킨다(같은 오리진이어야 fetch가 통한다).
export async function gotoBlogHome(page: import("playwright").Page, blogId: string): Promise<void> {
  await page.goto(`https://m.blog.naver.com/${blogId}`, {
    waitUntil: "domcontentloaded",
    timeout: 30_000,
  });
}

// naver_post_url에서 logNo만 뽑는다(목록 API 결과와 맞추는 키).
// 발행 직후 URL은 PostList.naver?...&logNo=... 형태이고, 정규 URL은 /{blogId}/{logNo} 형태다.
export function extractLogNo(raw: string): string | null {
  return (
    raw.match(/blog\.naver\.com\/[A-Za-z0-9_-]+\/(\d+)/)?.[1] ??
    raw.match(/[?&]logNo=(\d+)/)?.[1] ??
    null
  );
}
