import { NextResponse } from "next/server";
import { anthropic, COMMENT_MODEL_ID, MIN_THINKING } from "@/lib/anthropic";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";

export const maxDuration = 30;

async function check(): Promise<ServiceHealth> {
  const region = process.env.BEDROCK_REGION ?? process.env.AWS_REGION;
  if (!region) {
    return { id: "bedrock", label: "AWS Bedrock", status: "off", detail: "AWS_REGION 미설정" };
  }
  if (!process.env.AWS_BEARER_TOKEN_BEDROCK) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "off",
      detail: "AWS_BEARER_TOKEN_BEDROCK 미설정",
    };
  }
  // Bearer token이 유효한지 최소 메시지 호출로 확인.
  // thinking은 끈다 — 켜져 있으면(Sonnet 5 이후 기본값) 1~2토큰짜리 헬스체크가
  // thinking에 다 쓰여 응답이 비고, 불필요한 토큰도 태운다.
  const result = await timed(async () => {
    return await anthropic().messages.create(
      {
        model: COMMENT_MODEL_ID,
        max_tokens: 4,
        thinking: MIN_THINKING,
        messages: [{ role: "user", content: "hi" }],
      },
      { timeout: HEALTH_TIMEOUT_MS },
    );
  });
  if (result.ok) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "ok",
      detail: `정상 (${result.ms}ms)`,
      latencyMs: result.ms,
    };
  }
  const err = result.err.toLowerCase();
  if (
    err.includes("expired") ||
    err.includes("unauthorized") ||
    err.includes("forbidden") ||
    err.includes("invalid") ||
    err.includes("token") ||
    err.includes("credential") ||
    err.includes("403") ||
    err.includes("401")
  ) {
    return {
      id: "bedrock",
      label: "AWS Bedrock (API 키)",
      status: "down",
      detail: "API 키 인증 실패 — .env.local의 AWS_BEARER_TOKEN_BEDROCK 확인 후 dev 서버 재시작",
      latencyMs: result.ms,
    };
  }
  return {
    id: "bedrock",
    label: "AWS Bedrock (API 키)",
    status: "down",
    detail: result.err.slice(0, 120),
    latencyMs: result.ms,
  };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
