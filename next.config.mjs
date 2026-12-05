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

  // ── Security headers ───────────────────────────────────────────────────────
  // Applied to every response. These are cheap, standard hardening headers that
  // cost nothing but close several classes of attack:
  //   - X-Content-Type-Options: stop MIME sniffing (e.g. text/plain → HTML)
  //   - X-Frame-Options: stop clickjacking (embedding the app in an iframe)
  //   - Referrer-Policy: don't leak full URLs (may contain tokens) to third parties
  //   - Permissions-Policy: lock down browser features the app never uses
  //   - X-DNS-Prefetch-Control: avoid resolving external hosts prematurely
  //
  // Note: a strict Content-Security-Policy is deliberately NOT set here — the
  // app renders remote images (Unsplash, GitHub avatars) and inline styles from
  // Tailwind, so a naive CSP would break the UI. Add one deliberately, with
  // per-route nonce support, if/when an audit calls for it.
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
          },
          { key: 'X-DNS-Prefetch-Control', value: 'off' },
        ],
      },
    ];
  },
};

// Bundle analysis (enable when needed)
// const withBundleAnalyzer = require('@next/bundle-analyzer')({
//   enabled: process.env.ANALYZE === 'true',
// });
// module.exports = withBundleAnalyzer(nextConfig);

export default nextConfig;
