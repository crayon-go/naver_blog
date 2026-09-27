import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { setCredentials, getCredentialStatus, clearCredentials } from "@/lib/naver-credentials";
import { clearAccountMismatchLock, clearLoginBackoff } from "@/lib/naver-auto-login";

// 네이버 자동 로그인용 자격증명(아이디/비밀번호) 관리.
//   GET    — 저장 여부 + 아이디만 조회. 비밀번호는 절대 응답에 싣지 않는다.
//   PUT    — 아이디/비밀번호 저장(암호화). 누락이면 400.
//   DELETE — 자격증명 삭제. 백오프도 함께 초기화한다(잘못된 자격증명으로 쌓인 실패 카운터를
//            새 자격증명 입력 전에 리셋해 곧바로 재시도할 수 있게).
// 보안: 비밀번호는 어떤 응답·로그·에러메시지에도 노출하지 않는다(getCredentialStatus만 사용).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleGET() {
  // saved + id만 — 비밀번호는 여기서 절대 나가지 않는다.
  return NextResponse.json(getCredentialStatus());
}

async function handlePUT(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; password?: unknown };
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!id || !password) {
    // 어느 쪽이 비었는지만 알리고 값 자체는 에러메시지에 넣지 않는다.
    return NextResponse.json({ error: "아이디와 비밀번호가 모두 필요합니다." }, { status: 400 });
  }
  setCredentials({ id, password });
  // "저장된 자격증명이 다른 계정" 잠금은 새 자격증명으로 풀린다(보호조치 잠금은 유지).
  clearAccountMismatchLock();
  // 응답에는 saved/id만 — 저장한 비밀번호는 되돌려주지 않는다.
  return NextResponse.json({ saved: true, id });
}

async function handleDELETE() {
  clearCredentials();
  clearLoginBackoff(); // 자격증명을 지우면 실패 백오프도 초기화.
  return NextResponse.json({ saved: false });
}

export const GET = withAccount(handleGET);
export const PUT = withAccount(handlePUT);
export const DELETE = withAccount(handleDELETE);
