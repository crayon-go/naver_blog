import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { currentAccountKey } from "@/lib/account-context";
import { runManualNaverLogin } from "@/lib/naver-manual-login";
import {
  naverConflictLabel,
  runWithNaverOperation,
  tryAcquireNaverOperation,
} from "@/lib/naver-operation-lock";

// 대시보드에서 띄우는 수동 로그인(npm run naver:login과 같은 흐름, 2026-10-02).
//   POST — 이 컴퓨터에 Chrome 창을 띄우고 바로 돌아온다. 로그인은 사용자가 창에서 최대 10분 동안 한다.
//   GET  — 진행 상태(idle·running·ok·failed)와 마지막 안내 문구. 화면은 이걸 폴링하다 ok면 예약 등록을 이어 간다.
// 네이버 락을 쥔 채 진행한다 — 로그인 중에 자동화가 같은 세션 파일로 네이버를 건드리면 안 된다.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ManualLoginState = {
  status: "running" | "ok" | "failed";
  message: string;
  startedAt: number;
  finishedAt?: number;
};

declare global {
  var __naverManualLogin__: Map<string, ManualLoginState> | undefined;
}

const states = (globalThis.__naverManualLogin__ ??= new Map<string, ManualLoginState>());

async function handleGET() {
  const state = states.get(currentAccountKey());
  return NextResponse.json(state ?? { status: "idle", message: "" });
}

async function handlePOST() {
  const account = currentAccountKey();
  if (states.get(account)?.status === "running") {
    return NextResponse.json(states.get(account));
  }
  const lease = tryAcquireNaverOperation("naver-login", "네이버 수동 로그인");
  if (!lease) {
    return NextResponse.json(
      { status: "failed", message: `다른 네이버 작업(${naverConflictLabel()})이 진행 중입니다. 끝난 뒤 다시 눌러주세요.` },
      { status: 409 }
    );
  }
  const state: ManualLoginState = { status: "running", message: "Chrome 창을 띄우는 중…", startedAt: Date.now() };
  states.set(account, state);
  void runWithNaverOperation(lease, () => runManualNaverLogin((message) => { state.message = message; }))
    .then((result) => {
      state.status = result.ok ? "ok" : "failed";
      state.message = result.message;
    })
    .catch((error) => {
      state.status = "failed";
      state.message = `로그인 창 오류: ${error instanceof Error ? error.message : String(error)}`;
    })
    .finally(() => {
      state.finishedAt = Date.now();
    });
  return NextResponse.json(state, { status: 202 });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);
