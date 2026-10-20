import { NextResponse } from "next/server";
import { rejectCrossSite } from "@/lib/account-route";
import { imageGenerationEnabled, setImageGenerationEnabled } from "@/lib/image-mode";
import { logOperation } from "@/lib/operation-log";
import { listAccounts, runWithAccount } from "@/lib/account-context";

// 이미지 생성 포함/미포함 스위치. 모든 계정 공통이라 계정 컨텍스트(withAccount) 밖에서 돈다.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json({ enabled: imageGenerationEnabled() });
}

export async function PATCH(req: Request) {
  const crossSite = rejectCrossSite(req);
  if (crossSite) return crossSite;
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof body.enabled !== "boolean") {
    return NextResponse.json({ error: "enabled(boolean)가 필요합니다." }, { status: 400 });
  }
  const changed = imageGenerationEnabled() !== body.enabled;
  setImageGenerationEnabled(body.enabled);
  if (changed) {
    // 나중에 '왜 이 글엔 이미지가 없지?'를 추적할 수 있게 계정마다 작업 기록에 남긴다.
    const message = body.enabled ? "이미지 생성 포함으로 전환" : "이미지 생성 미포함으로 전환 — 새 글은 이미지 없이 스티커로 발행";
    for (const account of listAccounts()) {
      try {
        runWithAccount(account, () => logOperation({ kind: "images", status: "warn", message }));
      } catch {
        // 기록 실패가 전환을 막지 않게 한다.
      }
    }
  }
  return NextResponse.json({ enabled: imageGenerationEnabled() });
}
