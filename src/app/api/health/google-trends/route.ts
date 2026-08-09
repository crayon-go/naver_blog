import { NextResponse } from "next/server";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";

export const maxDuration = 30;

async function check(): Promise<ServiceHealth> {
  const result = await timed(async () => {
    // 주제 추천에서 실제로 쓰는 relatedQueries로 헬스체크.
    const lib = await import("google-trends-api");
    type RelatedQueriesFn = (opts: { keyword: string; geo: string }) => Promise<string>;
    const fn = (lib.default as unknown as { relatedQueries: RelatedQueriesFn }).relatedQueries;
    return await Promise.race([
      fn({ keyword: "건강", geo: "KR" }),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), HEALTH_TIMEOUT_MS)),
    ]);
  });
  if (result.ok) {
    return {
      id: "google-trends",
      label: "Google Trends",
      status: "ok",
      detail: `정상 (${result.ms}ms)`,
      latencyMs: result.ms,
    };
  }
  return {
    id: "google-trends",
    label: "Google Trends",
    status: "warn",
    detail: "비공식 API — 가끔 차단됨. 추천 시 다른 소스로 폴백",
    latencyMs: result.ms,
  };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
