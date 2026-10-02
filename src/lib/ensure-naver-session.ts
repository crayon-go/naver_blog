// 네이버 작업(발행·이웃·autopilot) 시작 직전에 호출하는 공용 세션 보증 헬퍼.
//
// 왜 필요한가:
//   네이버 세션(storageState)은 시간이 지나면 만료된다. 만료된 채로 Playwright 작업을 시작하면
//   글쓰기 페이지가 nidlogin으로 튕겨 작업이 통째로 실패한다. 그 직전에 한 번만 검사해,
//   만료됐으면 저장된 자격증명으로 1회 자동 재로그인을 시도하고 결과를 알려준다.
//
// 설계 원칙:
//   - 빠른 경로: 세션이 살아 있으면 즉시 통과(재로그인 시도 안 함).
//   - 자격증명이 없으면 재로그인 불가 → 수동 로그인 안내(작업은 호출부에서 중단).
//   - 자동 재로그인은 runAutoLogin이 내부에 백오프/캡차 가드를 이미 갖고 있으므로 1회만 위임.
//   - verifyNaverLogin은 헤드리스 브라우저를 띄우는 무거운 호출이라, 짧은 캐시(60초)로
//     연속 작업이 매번 브라우저를 띄우지 않게 한다. 단, 만료(ok:false)는 캐시하지 않는다
//     — 재로그인 직후 다시 살아났는데 캐시 때문에 만료로 오판하면 안 되기 때문.
//   - 보안: 비밀번호는 어디에도 싣지 않는다. getCredentialStatus(아이디/저장여부)만 참조.
//   - (2026-09-27) 계정 확인: 세션이 살아 있어도 이 블로그(NAVER_BLOG_ID)가 아닌 계정이면 그대로
//     진행하지 않는다. 같은 기기의 다른 프로젝트가 다른 계정을 쓰기 때문에, 한 세션이 엉뚱한 계정으로
//     활동하면 두 계정 모두 "한 기기에서 뒤섞인 활동"이 된다. 그 세션 파일에서 인증 쿠키만 지우고
//     저장된 우리 자격증명으로 1회 로그인해 우리 계정 세션으로 바꾼다(네이버 로그아웃은 안 부른다 —
//     서버 세션을 끊으면 그 계정을 쓰는 다른 프로젝트가 흔들린다).

import { clearSessionAuthCookies, verifyNaverLogin } from "./naver-session";
import { getCredentialStatus } from "./naver-credentials";
import { autoLoginLockReason, lockAutoLoginForProtection, runAutoLogin } from "./naver-auto-login";
import { currentAccountKey } from "./account-context";

export interface EnsureSessionResult {
  ok: boolean;
  message: string;
  reloggedIn: boolean; // 이번 호출에서 자동 재로그인을 수행해 성공했는지
}

export interface EnsureSessionOptions {
  // 진행 메시지 콜백(SSE 로그·operation-log에 흘려보낼 용도). 부수효과 전용 — 반환 무시.
  onStep?: (msg: string) => void;
}

// 세션이 "살아 있음" 확인 결과만 짧게 캐시한다(만료는 캐시하지 않음 — 위 설계 참고).
// 캐시·공유는 계정별이다 — 한 계정 세션이 살아 있다고 다른 계정 확인을 건너뛰면 안 된다.
const VERIFY_OK_TTL_MS = 60_000;
const lastVerifyOkAt = new Map<string, number>();

// 이웃 자동화가 겹쳐 돌 수 있게 되면서(2026-08-30) 세션 확인·재로그인이 동시에 두 번
// 시작될 수 있다. 재로그인 이중 실행은 캡차·백오프를 부르므로 진행 중이면 그 결과를 공유한다.
const inFlight = new Map<string, Promise<EnsureSessionResult>>();

// 확인+재로그인은 정상이면 2분 안쪽이다. 브라우저가 멈추면 공유 promise에 붙은 작업이 전부 같이
// 멈추고 네이버 락도 그만큼 잡혀 있으므로, 호출부는 이 시간이 지나면 실패로 받고 넘어간다.
// 안쪽 작업은 계속 돌다 끝나면 inFlight에서 빠진다 — 그 사이 새 호출은 같은 promise에 붙는다(이중 로그인 방지).
const ENSURE_SESSION_TIMEOUT_MS = 5 * 60_000;

export async function ensureNaverSession(
  opts?: EnsureSessionOptions
): Promise<EnsureSessionResult> {
  const account = currentAccountKey();
  const shared = inFlight.get(account);
  if (shared) {
    try {
      opts?.onStep?.("세션 확인 중(동시 작업과 공유)…");
    } catch {
      // 로그 콜백 실패 무시
    }
    return withEnsureTimeout(shared);
  }
  const promise = ensureNaverSessionInner(account, opts).finally(() => {
    inFlight.delete(account);
  });
  inFlight.set(account, promise);
  return withEnsureTimeout(promise);
}

async function withEnsureTimeout(promise: Promise<EnsureSessionResult>): Promise<EnsureSessionResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<EnsureSessionResult>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, reloggedIn: false, message: `세션 확인이 ${ENSURE_SESSION_TIMEOUT_MS / 60_000}분 안에 끝나지 않았습니다 — 잠시 뒤 다시 시도해주세요.` }),
          ENSURE_SESSION_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function ensureNaverSessionInner(
  account: string,
  opts?: EnsureSessionOptions
): Promise<EnsureSessionResult> {
  const step = (msg: string) => {
    try {
      opts?.onStep?.(msg);
    } catch {
      // 로그 콜백 실패가 본 작업을 막아선 안 된다.
    }
  };

  // 0) 최근에 "살아 있음"을 확인했으면 브라우저를 띄우지 않고 통과(빠른 경로).
  const now = Date.now();
  if (now - (lastVerifyOkAt.get(account) ?? 0) < VERIFY_OK_TTL_MS) {
    step("세션 확인 생략(최근 확인됨)");
    return { ok: true, message: "세션 유효(캐시).", reloggedIn: false };
  }

  // 0.5) 자동 로그인이 잠겨 있으면(보호조치·캡차·비번 불일치) 세션도 이미 끊긴 상태다.
  // 죽은 쿠키로 MyBlog를 10분마다 두드리는 것(성과 수집 재시도) 자체가 불필요한 신호라 브라우저를
  // 띄우지 않고 바로 실패를 돌려준다. 수동 로그인(npm run naver:login)이 잠금을 풀면 다시 확인한다.
  const lockReason = autoLoginLockReason();
  if (lockReason) {
    const message = `자동 로그인 잠김 — ${lockReason}`;
    step(message);
    return { ok: false, reloggedIn: false, message };
  }

  // 1) 현재 세션 확인.
  step("세션 확인 중…");
  const verify = await verifyNaverLogin();
  if (verify.ok) {
    lastVerifyOkAt.set(account, Date.now());
    step("세션 유효 — 작업을 시작합니다.");
    return { ok: true, message: "세션 유효.", reloggedIn: false };
  }

  // 1.2) 보호조치 화면 — 로그인을 넣으면 잠긴 계정에 신호만 더한다. 바로 잠그고 사유를 돌려준다.
  // 대시보드는 이 잠금을 보고 '보호조치 해제됨' 확인을 띄운다.
  if (verify.protected) {
    lockAutoLoginForProtection(verify.detail);
    const message = `자동 로그인 잠김 — ${verify.detail}`;
    step(message);
    return { ok: false, reloggedIn: false, message };
  }

  // 1.5) 다른 계정 세션 — 이 파일로 작업하지 않도록 인증 쿠키부터 지운다(기기 쿠키는 유지).
  // 이후 흐름은 만료와 같다: 자격증명이 있으면 우리 계정으로 1회 로그인, 없으면 수동 로그인 안내.
  const mismatch = verify.account === "mismatch";
  if (mismatch) {
    step(`${verify.detail} 이 세션은 쓰지 않습니다 — 로그인 쿠키를 지우고 이 블로그 계정으로 바꿉니다.`);
    clearSessionAuthCookies();
  } else {
    step("세션 만료 감지.");
  }

  // 2) 만료(또는 다른 계정) — 자격증명이 없으면 자동 재로그인 불가. 수동 로그인 안내.
  const cred = getCredentialStatus();
  if (!cred.saved) {
    return {
      ok: false,
      reloggedIn: false,
      message: mismatch
        ? `${verify.detail} 자격증명이 없어 계정을 바꿀 수 없습니다 — npm run naver:login으로 이 블로그 계정에 로그인하세요.`
        : "세션 만료 + 자격증명 없음 — 수동 로그인이 필요합니다(npm run naver:login 또는 대시보드에서 자격증명 저장).",
    };
  }

  // 3) 자격증명 있음 → 1회 자동 재로그인 시도(백오프·캡차·계정 확인 가드는 runAutoLogin 내부).
  step(mismatch ? "저장된 이 블로그 계정 자격증명으로 로그인 시도…" : "만료 감지 — 저장된 자격증명으로 자동 재로그인 시도…");
  const login = await runAutoLogin({ nowMs: Date.now() });
  if (login.ok) {
    lastVerifyOkAt.set(account, Date.now()); // 방금 로그인했으니 살아 있다고 본다.
    step(mismatch ? "이 블로그 계정으로 전환 완료 — 작업을 시작합니다." : "자동 재로그인 성공 — 작업을 시작합니다.");
    return { ok: true, message: "자동 재로그인 성공.", reloggedIn: true };
  }

  // 실패 — code별로 호출부/사용자가 다음 행동을 정할 수 있게 안내 메시지를 다듬는다.
  let message: string;
  switch (login.code) {
    case "captcha":
      // 캡차/2FA/신규기기 — 봇이 못 푼다. 수동 로그인으로 한 번 풀어야 함.
      message = `자동 재로그인 불가(캡차/추가 인증): ${login.message}`;
      break;
    case "protected":
      // 네이버 보호조치 — 사람이 nid.naver.com에서 해제해야 한다. 자동 로그인은 잠겼다.
      message = `자동 재로그인 중단(네이버 보호조치): ${login.message}`;
      break;
    case "bad-credentials":
      message = `자동 재로그인 실패(자격증명 확인 필요): ${login.message}`;
      break;
    case "account-mismatch":
      // 저장된 자격증명 자체가 다른 계정 — 몇 번을 다시 해도 우리 계정이 되지 않는다.
      message = `자동 재로그인 중단(다른 계정): ${login.message}`;
      break;
    case "backoff":
      // 연속 실패 누적으로 잠김/대기 — 지금은 재시도하지 말 것.
      message = `자동 재로그인 대기 중: ${login.message}`;
      break;
    case "no-credentials":
      // getCredentialStatus.saved와 어긋나는 드문 경우(키 손상 등).
      message = `자격증명을 읽지 못했습니다: ${login.message}`;
      break;
    default:
      message = `자동 재로그인 오류: ${login.message}`;
  }
  step(message);
  return { ok: false, message, reloggedIn: false };
}
