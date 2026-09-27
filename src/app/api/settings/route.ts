import { withAccount } from "@/lib/account-route";
import { NextResponse } from "next/server";
import { getSettings, setSetting } from "@/lib/db";

async function handleGET() {
  return NextResponse.json(getSettings());
}

async function handlePATCH(req: Request) {
  const body = (await req.json()) as Partial<{
    daily_publish_count: number;
    publish_headed: boolean;
  }>;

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

  return NextResponse.json(getSettings());
}

export const GET = withAccount(handleGET);
export const PATCH = withAccount(handlePATCH);
