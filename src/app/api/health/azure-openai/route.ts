import { NextResponse } from "next/server";
import { resolveAzureImageConfig } from "@/lib/azure-image-config";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";

export const maxDuration = 30;

async function check(): Promise<ServiceHealth> {
  const config = resolveAzureImageConfig();
  if (!config) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "off",
      detail: "환경변수 미설정",
    };
  }
  const result = await timed(async () => {
    return await fetch(config.modelsUrl, {
      method: "GET",
      headers: { "api-key": config.key },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  });
  if (!result.ok) {
    return {
      id: "azure-openai",
      label: "Azure OpenAI",
      status: "down",
      detail: result.err.replaceAll(config.key, "[REDACTED]").slice(0, 100),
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
  // The model catalog does not verify custom deployments or image-generation readiness.
  return {
    id: "azure-openai",
    label: "Azure OpenAI",
    status: "ok",
    detail: `연결·인증 OK (${result.ms}ms) - 주 모델: ${config.primaryDeployment}; 이미지 생성 배포 준비 상태는 미검증`,
    latencyMs: result.ms,
  };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
