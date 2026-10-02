// API 라우트를 계정 컨텍스트 안에서 돌린다(2026-09-27).
//
// 계정은 요청의 ?account=<key>(또는 x-naver-account 헤더)로 받는다. 대시보드 클라이언트는
// apiFetch(account-client.ts)가 URL 첫 세그먼트의 계정을 자동으로 붙인다.
// 계정이 하나뿐이면 생략해도 그 계정이다. 둘 이상인데 생략하면 400 — 어느 블로그인지 모르는 채로
// 기본 계정에 떨어지면 다른 블로그 DB·세션으로 작업하는 사고가 난다.
//
// 핸들러가 반환한 SSE 스트림의 start()와 그 안에서 시작한 백그라운드 작업은 컨텍스트를 물려받는다.
// 라우트에서 시작한 작업은 실행 주체가 '수동'이다(run-trigger.ts) — ticker는 forEachAccount가 '자동'으로 덮고,
// 자동 운전이 부르는 내부 라우트는 x-naver-run-trigger 헤더로 주체를 이어받는다.

import { AccountContextError, findAccount, listAccounts, runWithAccount } from "./account-context";
import { RUN_TRIGGER_HEADER, parseRunTrigger, runWithTrigger } from "./run-trigger";

export const ACCOUNT_HEADER = "x-naver-account";

export function requestAccountKey(req: Request): string | null {
  try {
    const fromQuery = new URL(req.url).searchParams.get("account")?.trim();
    if (fromQuery) return fromQuery;
  } catch {
    // req.url이 상대 경로인 테스트 요청 — 헤더만 본다.
  }
  return req.headers.get(ACCOUNT_HEADER)?.trim() || null;
}

export function rejectCrossSite(req: Request): Response | null {
  if (req.headers.get("sec-fetch-site") !== "cross-site") return null;
  return Response.json({ error: "다른 사이트에서 보낸 요청은 받지 않습니다." }, { status: 403 });
}

export function withAccount<R extends Request, A extends unknown[], O extends Response>(
  handler: (req: R, ...args: A) => O | Promise<O>
): (req: R, ...args: A) => Promise<O | Response> {
  return async (req: R, ...args: A) => {
    // 서버는 인증 없이 3200에 떠 있다 — 다른 사이트의 페이지가 브라우저를 시켜 발행·이웃 작업을
    // 부르지 못하게, 브라우저가 붙이는 Sec-Fetch-Site가 cross-site면 거절한다(GET도 부수효과가 있다).
    // 헤더가 없는 요청(curl·스크립트·테스트)은 그대로 둔다.
    const crossSite = rejectCrossSite(req);
    if (crossSite) return crossSite;
    const key = requestAccountKey(req);
    let account;
    if (key) {
      account = findAccount(key);
      if (!account) return Response.json({ error: `등록되지 않은 계정입니다: ${key}` }, { status: 404 });
    } else {
      const accounts = listAccounts();
      if (accounts.length !== 1) {
        return Response.json({ error: "계정이 여러 개라 account 파라미터가 필요합니다." }, { status: 400 });
      }
      account = accounts[0];
    }
    try {
      // 서버 내부 호출(자동 운전)은 실행 주체를 헤더로 넘긴다 — 없으면 대시보드 버튼, 즉 수동.
      const trigger = parseRunTrigger(req.headers.get(RUN_TRIGGER_HEADER)) ?? "manual";
      return await runWithAccount(account, () => runWithTrigger(trigger, () => handler(req, ...args)));
    } catch (error) {
      if (error instanceof AccountContextError) {
        return Response.json({ error: error.message }, { status: 400 });
      }
      throw error;
    }
  };
}
