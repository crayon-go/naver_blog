import OpenAI from "openai";

// 이미지 생성 게이트웨이 — FTL Lab APIM(OpenAI v1 호환, 2026-10-24 Azure OpenAI 직접 호출 대체).
//   POST {FTLLAB_APIM_BASE_URL}/images/generations
//   헤더 Ocp-Apim-Subscription-Key (api-key 헤더·api-version 쿼리 없음), 배포명은 경로가 아니라 본문 model
//   응답 data[0].b64_json(PNG) + usage, 실제 처리 배포는 응답 헤더 x-ms-deployment-name
//   틀린 배포명은 404 DEPLOYMENT_NOT_AVAILABLE, /models·/images/edits는 게이트웨이에 없다(404 Resource not found)
// 키는 환경 변수 FTLLAB_APIM_KEY에서만 읽는다. 로그·오류에 남길 때는 redactKey로 가린다.

export type ImageQuality = "low" | "medium" | "high";

export interface ImageGatewayConfig {
  key: string;
  baseUrl: string;
  primaryDeployment: string;
  // 주 배포가 실패·시간 초과일 때 한 번 더 시도할 배포. 비우면 대체 없이 실패로 돌려준다.
  fallbackDeployment: string | null;
  // 비우면 게이트웨이 기본값.
  quality: ImageQuality | null;
}

export const DEFAULT_IMAGE_DEPLOYMENT = "gpt-image-2.5-sunburst";

export function resolveImageGatewayConfig(): ImageGatewayConfig | null {
  const key = process.env.FTLLAB_APIM_KEY?.trim();
  const baseUrl = process.env.FTLLAB_APIM_BASE_URL?.trim().replace(/\/+$/, "");
  if (!key || !baseUrl) return null;
  const quality = process.env.FTLLAB_IMAGE_QUALITY?.trim();
  return {
    key,
    baseUrl,
    primaryDeployment: process.env.FTLLAB_IMAGE_DEPLOYMENT?.trim() || DEFAULT_IMAGE_DEPLOYMENT,
    fallbackDeployment: process.env.FTLLAB_IMAGE_FALLBACK_DEPLOYMENT?.trim() || null,
    quality: quality === "low" || quality === "medium" || quality === "high" ? quality : null,
  };
}

// 공식 SDK를 게이트웨이에 붙인다(2026-10-24 실측: 생성·n>1·1536x1024·스트리밍 동작). SDK가 보내는
// Authorization: Bearer unused는 게이트웨이가 무시한다. 재시도는 호출부가 정한다(maxRetries 0).
// fetch는 호출 시점의 전역을 쓴다 — 테스트가 네트워크를 가로챌 수 있게.
export function imageGatewayClient(config: ImageGatewayConfig): OpenAI {
  return new OpenAI({
    baseURL: config.baseUrl,
    apiKey: "unused",
    defaultHeaders: { "Ocp-Apim-Subscription-Key": config.key },
    maxRetries: 0,
    fetch: (url, init) => globalThis.fetch(url, init),
  });
}

export function redactKey(text: string, key: string): string {
  return key ? text.split(key).join("[REDACTED]") : text;
}
