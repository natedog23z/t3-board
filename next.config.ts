import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // @vercel/board reads its inspector bundle (dist/inspect/app.js) from disk relative to
  // import.meta.url and lazily loads node:sqlite for local(); keep it external so neither breaks.
  serverExternalPackages: ["@vercel/board"],
  outputFileTracingIncludes: {
    "/inspect/[[...path]]": ["./node_modules/@vercel/board/dist/inspect/**/*"],
  },
  poweredByHeader: false,
  reactStrictMode: true,
};

export default nextConfig;
