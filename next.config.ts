import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // autopilot.ts selfFetch가 undici Agent로 헤더 대기 한도를 늘린다 — Node 내장 fetch와 같은 패키지를 쓰게 번들하지 않는다.
  serverExternalPackages: ["undici"],
};

export default nextConfig;
