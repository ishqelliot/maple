import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // postgres.js uses Node built-ins and should not be bundled by Turbopack.
  serverExternalPackages: ["postgres"],
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "upload.wikimedia.org" },
      { protocol: "https", hostname: "commons.wikimedia.org" },
    ],
  },
};

export default nextConfig;
