import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { autoLoginLockReason, clearLoginBackoff, runAutoLogin, autoLoginCooldownMs } from "@/lib/naver-auto-login";
import { getCredentialStatus } from "@/lib/naver-credentials";
import {
  currentNaverBlocker,
  naverConflictLabel,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

// 네이버 자동 로그인 트리거.
//   POST — 저장된 자격증명으로 자동 로그인 실행(Playwright). 동시 1개만 — 같은 계정에 로그인이
//          겹치면 봇 판정·세션 충돌 위험이 커서 중복 실행을 막는다(이미 실행 중이면 409).
//   GET  — 버튼 활성/비활성 판단용 상태(자격증명 유무·쿨다운·실행 여부) 조회.
//   DELETE — 자동 로그인 잠금 해제. 사용자가 '보호조치가 해제됐다'고 확인했을 때만 부른다
//          (보호조치는 네이버 고객센터로 풀고, 여기선 우리 쪽 잠금 파일만 지운다 — 2026-10-02).
// 보안: 비밀번호는 어떤 응답에도 노출하지 않는다(runAutoLogin 결과는 ok/code/message만).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120; // 로그인 Playwright(타이핑 흔들림·네비게이션 대기) 여유.

async function handleGET() {
  // UI가 버튼 상태를 정하는 데 쓰는 값만. 비밀번호는 saved 여부로만 노출.
  // blockedBy: 로그인이 아닌 다른 네이버 작업이 락을 쥐고 있을 때 그 정체와 경과 시간.
  // 이게 없으면 재로그인이 409로 막힐 때 화면에는 이유가 안 보인다(2026-07-26).
  // 다른 계정이 네이버 작업 중이어도 여기 잡힌다 — 서버 전체에 락이 하나라 그 작업이 끝나야 로그인할 수 있다.
  const active = currentNaverBlocker();
  const isLogin = !active?.account && active?.owner === "naver-login";
  return NextResponse.json({
    hasCredentials: getCredentialStatus().saved,
    cooldownMs: autoLoginCooldownMs(Date.now()),
    running: isLogin,
    blockedBy:
      active && !isLogin
        ? {
            label: active.account ? `다른 계정 ${active.account}의 ${active.label}` : active.label,
            owner: active.owner,
            elapsedMs: Date.now() - active.startedAt,
          }
        : null,
  });
}

async function handlePOST() {
  const lease = tryAcquireNaverOperation("naver-login", "네이버 로그인");
  if (!lease) {
    return NextResponse.json(
      { ok: false, code: "running", message: `다른 네이버 작업(${naverConflictLabel()})이 진행 중입니다.` },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    const result = await runAutoLogin({ nowMs: Date.now(), headed: false });
    // code별 HTTP: 진짜 서버 오류(error)만 500, 나머지는 200 + ok=false로 UI가 code 분기.
    // no-credentials는 "선행 조건 미충족"이라 409로 구분(UI가 자격증명 입력을 유도).
    const status = result.code === "error" ? 500 : result.code === "no-credentials" ? 409 : 200;
    return NextResponse.json(result, { status });
  });
}

async function handleDELETE() {
  const reason = autoLoginLockReason();
  clearLoginBackoff();
  return NextResponse.json({ ok: true, cleared: reason });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);
export const DELETE = withAccount(handleDELETE);
