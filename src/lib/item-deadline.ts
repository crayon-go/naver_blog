import type { Page } from "playwright";

// 항목(이웃·글) 하나에 시간 제한을 건다. Promise.race만 쓰면 시간 초과 뒤에도 원래 작업이
// 계속 돌아, 기록은 '실패'인데 댓글·신청이 나중에 실제로 제출되는 일이 생긴다(10-03 점검).
// 시간이 다 되면 signal을 abort하고, 작업 쪽은 bindPageToDeadline으로 페이지를 닫아
// 남은 Playwright 동작을 전부 끊는다.
export async function withItemDeadline<T>(
  ms: number,
  makeError: () => Error,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const work = run(controller.signal);
  // 시간 초과 뒤 work가 늦게 reject해도 처리되지 않은 거부로 남지 않게 한다.
  work.catch(() => {});
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          const err = makeError();
          controller.abort(err);
          reject(err);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function bindPageToDeadline(page: Page, signal?: AbortSignal) {
  if (!signal) return;
  if (signal.aborted) {
    void page.close().catch(() => {});
    return;
  }
  signal.addEventListener("abort", () => void page.close().catch(() => {}), { once: true });
}

// 쓰기(댓글 등록·신청 제출) 직전에 부른다 — 시간 초과된 항목은 절대 제출하지 않는다.
export function throwIfDeadlinePassed(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("항목 처리 시간 초과");
  }
}
