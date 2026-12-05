/**
 * Prismatic — Middleware
 * Protects /app and /admin routes — validates JWT.
 * Uses jose for Edge runtime compatibility.
 *
 * Security model:
 * - /app routes: require any valid JWT
 * - /admin routes: require JWT with role === 'ADMIN' (role is embedded in the
 *   token at login time so we can avoid a DB call from Edge runtime — pg
 *   cannot run on Edge and the Neon HTTP driver doesn't talk to local PG).
 *
 * Demo user bypass: when ALLOW_ADMIN_BYPASS='true', users with userId starting
 * with 'demo_' or email starting with 'demo' are granted ADMIN access without a
 * DB record lookup. This is for development/demo environments only.
 */
import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';

const AUTH_SECRET = (() => {
  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') {
      throw new Error('FATAL: AUTH_SECRET environment variable is not set. ' +
        'Requests will be rejected in production.');
    }
    console.warn('[middleware] AUTH_SECRET not set — using insecure default (dev only)');
    return 'prismatic-dev-secret-2024';
  }
  return secret;
})();

function getSecretKey() {
  return new TextEncoder().encode(AUTH_SECRET);
}

interface JWTPayload {
  userId: string;
  email?: string;
  name?: string;
  role?: string;
  iat?: number;
  exp?: number;
}

async function verifyToken(token: string): Promise<JWTPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getSecretKey());
    return payload as unknown as JWTPayload;
  } catch {
    return null;
  }
}

function isDemoUser(userId: string, email?: string): boolean {
  return userId.startsWith('demo_') || (email != null && email.startsWith('demo'));
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  // Build the public-facing base URL from Host / x-forwarded-proto headers.
  // Next.js sets req.url to the LOCAL origin (e.g. http://localhost:3030),
  // so we MUST derive the public host from request headers to make redirects
  // work behind Cloudflare Tunnel — otherwise mobile clients get redirected
  // to https://localhost:3030/... and fail with a mixed-content error.
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host') ?? req.nextUrl.host;
  const proto = req.headers.get('x-forwarded-proto') ?? (host.startsWith('localhost') ? 'http' : 'https');
  const publicUrl = `${proto}://${host}`;

  // ── Affiliate: parse ?ref=CODE and set httpOnly cookie ─────────────────────
  const ref = req.nextUrl.searchParams.get('ref');
  if (ref) {
    const existing = req.cookies.get('prismatic_ref');
    if (!existing) {
      const response = NextResponse.next();
      response.cookies.set('prismatic_ref', ref, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60,
        path: '/',
      });
      return response;
    }
  }

  // Auth guard for /app routes
  if (pathname.startsWith('/app')) {
    const token = req.cookies.get('prismatic_token')?.value;
    if (!token || !(await verifyToken(token))) {
      const signInUrl = new URL('/auth/signin', publicUrl);
      signInUrl.searchParams.set('callbackUrl', pathname + req.nextUrl.search);
      return NextResponse.redirect(signInUrl);
    }
    return NextResponse.next();
  }

  // Admin guard for /admin routes
  if (pathname.startsWith('/admin')) {
    const token = req.cookies.get('prismatic_token')?.value;
    if (!token) {
      const signInUrl = new URL('/auth/signin', publicUrl);
      signInUrl.searchParams.set('callbackUrl', pathname);
      return NextResponse.redirect(signInUrl);
    }

    const payload = await verifyToken(token);
    if (!payload?.userId) {
      const signInUrl = new URL('/auth/signin', publicUrl);
      signInUrl.searchParams.set('callbackUrl', pathname);
      return NextResponse.redirect(signInUrl);
    }

    // DEMO USER BYPASS: inline check, before role check.
    // CRITICAL: bypass is ONLY allowed when BOTH conditions are met:
    //   1. ALLOW_ADMIN_BYPASS is explicitly set to 'true'
    //   2. NOT in production (or Vercel preview/local dev only)
    const canBypass = process.env.ALLOW_ADMIN_BYPASS === 'true'
      && (process.env.NODE_ENV !== 'production' && process.env.VERCEL_ENV !== 'production');
    if (isDemoUser(payload.userId, payload.email) && canBypass) {
      return NextResponse.next();
    }

    // Role check — read from JWT to stay Edge-runtime compatible.
    if (payload.role !== 'ADMIN') {
      return NextResponse.redirect(new URL('/app', publicUrl));
    }

    return NextResponse.next();
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!api|_next/static|_next/image|favicon.ico).*)'],
};
