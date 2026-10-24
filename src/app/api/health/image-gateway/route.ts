import { NextResponse } from "next/server";
import { redactKey, resolveImageGatewayConfig } from "@/lib/image-gateway";
import { HEALTH_TIMEOUT_MS, ServiceHealth, timed } from "../_lib/types";

export const maxDuration = 30;

const ID = "image-gateway";
const LABEL = "이미지 게이트웨이";

// 게이트웨이에는 모델 목록(/models)이 없다(404). 대신 주 배포에 일부러 잘못된 크기(7x7)를 보내 생성 전에
// 거절되는지 본다 — 400(입력 오류)이면 키·배포 모두 정상이고 이미지는 만들어지지 않는다(비용 없음, 2026-10-24 실측).
async function check(): Promise<ServiceHealth> {
  const config = resolveImageGatewayConfig();
  if (!config) {
    return { id: ID, label: LABEL, status: "off", detail: "FTLLAB_APIM_KEY·FTLLAB_APIM_BASE_URL 미설정" };
  }
  const result = await timed(async () => {
    return await fetch(`${config.baseUrl}/images/generations`, {
      method: "POST",
      headers: { "Ocp-Apim-Subscription-Key": config.key, "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.primaryDeployment, prompt: "health check", size: "7x7", n: 1 }),
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
  });
  if (!result.ok) {
    return { id: ID, label: LABEL, status: "down", detail: redactKey(result.err, config.key).slice(0, 100), latencyMs: result.ms };
  }
  const res = result.value;
  const body = redactKey(await res.text().catch(() => ""), config.key);
  if (res.status === 401 || res.status === 403) {
    return { id: ID, label: LABEL, status: "down", detail: `인증 실패 (${res.status}) — FTLLAB_APIM_KEY 확인 필요`, latencyMs: result.ms };
  }
  if (res.status === 404) {
    const missing = body.includes("DEPLOYMENT_NOT_AVAILABLE");
    return {
      id: ID,
      label: LABEL,
      status: "down",
      detail: missing ? `배포 없음: ${config.primaryDeployment}` : "게이트웨이 경로 없음 (404) — FTLLAB_APIM_BASE_URL 확인 필요",
      latencyMs: result.ms,
    };
  }
  if (res.status === 400) {
    return {
      id: ID,
      label: LABEL,
      status: "ok",
      detail: `연결·인증·배포 OK (${result.ms}ms) - 주 배포: ${res.headers.get("x-ms-deployment-name") || config.primaryDeployment}`,
      latencyMs: result.ms,
    };
  }
  return { id: ID, label: LABEL, status: "warn", detail: `HTTP ${res.status}`, latencyMs: result.ms };
}

export async function GET() {
  return NextResponse.json(await check(), {
    headers: { "Cache-Control": "public, max-age=60" },
  });
}
