import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { getSettings, setSetting } from "@/lib/db";
import { homefeedRatio, setHomefeedRatio } from "@/lib/content-track-store";
import { affiliateEnabled, setAffiliateEnabled } from "@/lib/affiliate-setting";
import { overhaulEnabled, setOverhaulEnabled } from "@/lib/overhaul-setting";

// homefeed_ratio: 하루 발행 중 홈판 갈래로 만들 비율(%) — content-track.ts.
// affiliate_enabled: 이 계정 글에 쿠팡 상품을 붙이는지 — affiliate-setting.ts.
function settingsResponse() {
  return { ...getSettings(), homefeed_ratio: homefeedRatio(), affiliate_enabled: affiliateEnabled(), overhaul_enabled: overhaulEnabled() };
}

async function handleGET() {
  return NextResponse.json(settingsResponse());
}

async function handlePATCH(req: Request) {
  const body = (await req.json().catch(() => null)) as Partial<{
    daily_publish_count: number;
    publish_headed: boolean;
    homefeed_ratio: number;
    affiliate_enabled: boolean;
    overhaul_enabled: boolean;
  }> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "요청 본문이 올바른 JSON이 아닙니다." }, { status: 400 });
  }

  const count = body.daily_publish_count;

  if (count !== undefined) {
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      return NextResponse.json(
        { error: "daily_publish_count는 1~10 정수" },
        { status: 400 }
      );
    }
    setSetting("daily_publish_count", String(count));
  }

  if (body.publish_headed !== undefined) {
    setSetting("publish_headed", body.publish_headed ? "true" : "false");
  }

  const ratio = body.homefeed_ratio;
  if (ratio !== undefined) {
    if (!Number.isInteger(ratio) || ratio < 0 || ratio > 100) {
      return NextResponse.json({ error: "homefeed_ratio는 0~100 정수" }, { status: 400 });
    }
    setHomefeedRatio(ratio);
  }

  if (body.overhaul_enabled !== undefined) {
    if (typeof body.overhaul_enabled !== "boolean") {
      return NextResponse.json({ error: "overhaul_enabled는 true/false" }, { status: 400 });
    }
    setOverhaulEnabled(body.overhaul_enabled);
  }

  if (body.affiliate_enabled !== undefined) {
    if (typeof body.affiliate_enabled !== "boolean") {
      return NextResponse.json({ error: "affiliate_enabled는 true/false" }, { status: 400 });
    }
    setAffiliateEnabled(body.affiliate_enabled);
  }

  return NextResponse.json(settingsResponse());
}

export const GET = withAccount(handleGET);
export const PATCH = withAccount(handlePATCH);
