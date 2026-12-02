import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@vinxa/shared"],
  agentRules: false,
};

export default nextConfig;
