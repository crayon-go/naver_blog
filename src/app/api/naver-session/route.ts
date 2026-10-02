import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import fs from "node:fs";
import { naverSessionPath, verifyNaverLogin } from "@/lib/naver-session";
import { autoLoginLockReason, stripUnlockHint } from "@/lib/naver-auto-login";
import { naverConflictLabel, runWithNaverOperation, tryAcquireNaverOperation } from "@/lib/naver-operation-lock";

// 저장된 네이버 세션(storageState) 상태.
//   GET  — 파일 메타만(브라우저 ❌): 저장 시각, NID_AUT 만기, 자동 로그인 잠금 사유.
//          쿠키 값은 절대 싣지 않는다 — 이름·만기만.
//   POST — verifyNaverLogin 1회: 저장된 세션을 자동화와 같은 브라우저로 재생해 MyBlog.naver에
//          들어가 보는 접촉 1회. 재로그인은 하지 않는다(그건 /api/naver-login POST). 사용자가
//          "지금 세션이 살아 있나"만 보고 싶을 때 쓴다 — 2026-09-09까지는 예약 등록의 사전 점검
//          안에만 있어 확인만 하려 해도 발행까지 가야 했다.
// 대시보드는 자체 해제 버튼을 띄우므로 사유에 붙은 옛 해제 안내는 뗀다.
function lockReasonForUi() {
  const reason = autoLoginLockReason();
  return reason ? stripUnlockHint(reason) : null;
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export interface SessionFileStatus {
  exists: boolean;
  savedAt: string | null; // ISO
  // NID_AUT 만기(ISO). null이면 쿠키 없음, "session"이면 만기 없는 세션 쿠키('로그인 상태 유지' 꺼짐).
  nidAutExpires: string | "session" | null;
  lockReason: string | null;
}

function readSessionFileStatus(): SessionFileStatus {
  if (!fs.existsSync(naverSessionPath())) {
    return { exists: false, savedAt: null, nidAutExpires: null, lockReason: lockReasonForUi() };
  }
  const savedAt = fs.statSync(naverSessionPath()).mtime.toISOString();
  let nidAutExpires: SessionFileStatus["nidAutExpires"] = null;
  try {
    const state = JSON.parse(fs.readFileSync(naverSessionPath(), "utf8")) as {
      cookies?: { name: string; expires: number }[];
    };
    const c = state.cookies?.find((x) => x.name === "NID_AUT");
    if (c) nidAutExpires = c.expires === -1 ? "session" : new Date(c.expires * 1000).toISOString();
  } catch {
    // 손상된 파일 — 만기 미상으로 둔다.
  }
  return { exists: true, savedAt, nidAutExpires, lockReason: lockReasonForUi() };
}

async function handleGET() {
  return NextResponse.json(readSessionFileStatus());
}

async function handlePOST() {
  const lease = tryAcquireNaverOperation("naver-session-verify", "세션 확인");
  if (!lease) {
    return NextResponse.json(
      { ok: false, detail: `다른 네이버 작업(${naverConflictLabel()})이 진행 중입니다.` },
      { status: 409 }
    );
  }
  return runWithNaverOperation(lease, async () => {
    const result = await verifyNaverLogin();
    return NextResponse.json({ ...result, checkedAt: new Date().toISOString(), file: readSessionFileStatus() });
  });
}

export const GET = withAccount(handleGET);
export const POST = withAccount(handlePOST);
