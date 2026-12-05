/** @type {import('next').NextConfig} */
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const nextConfig = {
  // Pin the tracing root to this project. Without it Next.js walks up the
  // filesystem looking for a lockfile and may pick a parent directory as the
  // workspace root (e.g. /Users/john/package-lock.json), which inflates the
  // deployment bundle and triggers a build warning.
  outputFileTracingRoot: __dirname,

  // The CI "Quality Check" job runs `npm run type-check` and `npm run lint`
  // separately, so the build itself must not swallow type or lint errors —
  // otherwise a regression can reach production with a green build.
  eslint: {
    ignoreDuringBuilds: false,
  },
  typescript: {
    ignoreBuildErrors: false,
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '2mb',
    },
  },
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'images.unsplash.com' },
      { protocol: 'https', hostname: 'avatars.githubusercontent.com' },
    ],
  },
};

// Bundle analysis (enable when needed)
// const withBundleAnalyzer = require('@next/bundle-analyzer')({
//   enabled: process.env.ANALYZE === 'true',
// });
// module.exports = withBundleAnalyzer(nextConfig);

export default nextConfig;
