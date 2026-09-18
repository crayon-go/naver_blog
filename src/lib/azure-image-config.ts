export function resolveAzureImageConfig() {
  const endpointRaw = process.env.AZURE_OPENAI_ENDPOINT;
  const key = process.env.AZURE_OPENAI_API_KEY;
  if (!endpointRaw || !key) return null;

  const endpoint = endpointRaw.replace(/\/+$/, "").replace(/\/images\/generations$/, "");
  const isV1 = /\/openai\/v1$/.test(endpoint);
  const apiVersion = process.env.AZURE_OPENAI_API_VERSION ?? "2025-04-01-preview";

  return {
    key,
    isV1,
    primaryDeployment: process.env.AZURE_OPENAI_DEPLOYMENT_2 ?? "gpt-image-2.5-sunburst",
    fallbackDeployment:
      process.env.AZURE_OPENAI_DEPLOYMENT_15 ??
      process.env.AZURE_OPENAI_DEPLOYMENT ??
      "gpt-image-1.5",
    generationUrl: (deployment: string) => isV1
      ? `${endpoint}/images/generations`
      : `${endpoint}/openai/deployments/${deployment}/images/generations?api-version=${apiVersion}`,
    modelsUrl: isV1
      ? `${endpoint}/models`
      : `${endpoint}/openai/models?api-version=2024-10-21`,
  };
}
