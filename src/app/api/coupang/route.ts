import { NextResponse } from "next/server";
import { rejectCrossSite } from "@/lib/account-route";
import { clearCoupangCredentials, getCoupangCredentialStatus, setCoupangCredentials } from "@/lib/coupang-credentials";
import { checkCoupangLogin, clearCoupangLoginBackoff, coupangBusy, coupangLoginBlockReason, coupangSessionSaved } from "@/lib/coupang-session";

// 쿠팡파트너스 로그인 — 세 블로그 공용 계정이라 계정 컨텍스트(withAccount) 밖에서 돈다.
//   GET    — 저장 여부·아이디·세션 파일 유무·자동 로그인 대기 사유. 비밀번호는 절대 싣지 않는다.
//   PUT    — 아이디/비밀번호 저장(암호화). 실패 대기도 풀어 곧바로 다시 시도할 수 있게 한다.
//   DELETE — 로그인 정보 삭제.
//   POST   — 로그인 확인 { headed?: true } — headed면 이 Mac에 창을 띄워 사용자가 캡차·인증을 마무리한다(최대 3분).
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 240;

export async function GET() {
  const status = getCoupangCredentialStatus();
  return NextResponse.json({
    saved: status.saved,
    id: status.id,
    sessionSaved: coupangSessionSaved(),
    blockedReason: coupangLoginBlockReason(),
    running: coupangBusy(),
  });
}

export async function PUT(req: Request) {
  const crossSite = rejectCrossSite(req);
  if (crossSite) return crossSite;
  const body = (await req.json().catch(() => ({}))) as { id?: unknown; password?: unknown };
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!id || !password) return NextResponse.json({ error: "아이디와 비밀번호가 모두 필요합니다." }, { status: 400 });
  setCoupangCredentials({ id, password });
  clearCoupangLoginBackoff();
  return NextResponse.json({ saved: true, id });
}

export async function DELETE(req: Request) {
  const crossSite = rejectCrossSite(req);
  if (crossSite) return crossSite;
  clearCoupangCredentials();
  return NextResponse.json({ saved: false });
}

export async function POST(req: Request) {
  const crossSite = rejectCrossSite(req);
  if (crossSite) return crossSite;
  const body = (await req.json().catch(() => ({}))) as { headed?: unknown };
  if (coupangBusy()) return NextResponse.json({ ok: false, code: "running", message: "쿠팡 작업이 진행 중입니다. 잠시 뒤 다시 시도하세요." }, { status: 409 });
  const result = await checkCoupangLogin({ headed: body.headed === true });
  return NextResponse.json(result, { status: result.code === "error" ? 500 : 200 });
}
