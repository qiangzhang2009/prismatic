/**
 * Prismatic — Distill Version Status API
 * Returns the active distillation version (server-side env or per-request override)
 *
 * Used by the admin UI badge to show the current production version.
 */

import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';

export const runtime = 'nodejs';

const AUTH_SECRET = process.env.AUTH_SECRET ?? 'prismatic-dev-secret-2024';

async function verifyAdminAuth(req: NextRequest): Promise<boolean> {
  const token = req.cookies.get('prismatic_token')?.value
    || req.headers.get('authorization')?.replace('Bearer ', '');
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, new TextEncoder().encode(AUTH_SECRET));
    return Boolean((payload as any).userId);
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  if (!(await verifyAdminAuth(req))) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const envVersion = process.env.DISTILLATION_VERSION;
  const resolved: 'v4' | 'v5' = envVersion === 'v5' ? 'v5' : 'v4';

  return NextResponse.json({
    active: resolved,
    default: 'v4',
    env: envVersion ?? 'unset',
    source: 'DISTILLATION_VERSION env',
    description: resolved === 'v5'
      ? 'v5 = Reverse-KL focus prompt + on-policy critique loop'
      : 'v4 = legacy 6-layer pipeline (no focus, no critique)',
    lastUpdated: new Date().toISOString(),
  });
}
