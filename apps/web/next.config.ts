import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ["@vinxa/shared"],
  agentRules: false,
  async headers() {
    return [
      {
        source: "/shared/:path*",
        headers: [
          { key: "Cache-Control", value: "no-store" },
          { key: "Referrer-Policy", value: "no-referrer" },
        ],
      },
    ];
  },
};

export default nextConfig;
