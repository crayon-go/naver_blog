import { NextResponse } from "next/server";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";

export const maxDuration = 30;

async function check(): Promise<ServiceHealth> {
  const endpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const key = process.env.AZURE_OPENAI_API_KEY;
  const deployment = process.env.AZURE_OPENAI_DEPLOYMENT;
  if (!endpoint || !key || !deployment) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "off",
      detail: "환경변수 미설정",
    };
  }
  const ep = endpoint.replace(/\/$/, "");
  const isV1 = /\/openai\/v1$/.test(ep);
  const url = isV1
    ? `${ep}/models`
    : `${ep}/openai/models?api-version=2024-10-21`;
  const result = await timed(async () => {
    return await fetch(url, {
      headers: { "api-key": key },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  });
  if (!result.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: result.err.slice(0, 100),
      latencyMs: result.ms,
    };
  }
  if (result.value.status === 401 || result.value.status === 403) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: `인증 실패 (${result.value.status}) — API 키 확인 필요`,
      latencyMs: result.ms,
    };
  }
  if (!result.value.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "warn",
      detail: `HTTP ${result.value.status}`,
      latencyMs: result.ms,
    };
  }
  try {
    const data = (await result.value.json()) as { data?: { id?: string }[] };
    const ids = (data.data ?? []).map((m) => m.id ?? "");
    const has = ids.some((id) => id.includes(deployment.replace(/[-_]/g, "")) || id === deployment);
    if (!has && ids.length > 0) {
      return {
        id: "azure-openai",
        label: "Azure OpenAI",
        status: "warn",
        detail: `연결 OK이지만 '${deployment}' 모델을 못 찾음. 배포명 확인 필요`,
        latencyMs: result.ms,
      };
    }
  } catch {
    // JSON 파싱 실패 무시
  }
  return {
    id: "azure-openai",
    label: "Azure OpenAI",
    status: "ok",
    detail: `정상 (${result.ms}ms) — ${deployment}`,
    latencyMs: result.ms,
  };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
