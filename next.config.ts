import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 계정별 인스턴스(scripts/with-account.ts)는 빌드 폴더를 따로 쓴다. 같은 폴더면 dev 락
  // (<distDir>/dev/lock) 때문에 두 번째 인스턴스가 뜨지 않는다. 기본 계정은 .next 그대로.
  distDir: process.env.NEXT_DIST_DIR || ".next",
};

export default nextConfig;
