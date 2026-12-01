import type { NextConfig } from "next";

const sharedConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

const nextConfig: NextConfig = process.env.VERCEL
  ? sharedConfig
  : {
      ...sharedConfig,
      output: "standalone",
    };

export default nextConfig;
