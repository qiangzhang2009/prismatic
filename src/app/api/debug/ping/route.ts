/**
 * GET /api/debug/ping — Simple connectivity test for debugging WeChat WebView sync issues.
 * Returns basic info + echoes back the deviceId from query params.
 *
 * NOTE: the raw `cookie` header is deliberately NOT echoed back — this route
 * is reachable without authentication, and returning the session cookie would
 * hand out the caller's credentials.
 */
import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const deviceId = searchParams.get('deviceId') || 'unknown';
  const ts = Date.now();

  const cookieHeader = req.headers.get('cookie') || '';

  return NextResponse.json({
    pong: true,
    deviceId,
    serverTime: new Date().toISOString(),
    timestamp: ts,
    userAgent: req.headers.get('user-agent') || '',
    origin: req.headers.get('origin') || '',
    referer: req.headers.get('referer') || '',
    // Only the cookie names, never the values.
    cookieNames: cookieHeader
      .split(';')
      .map(c => c.split('=')[0].trim())
      .filter(Boolean),
    cookiePresent: cookieHeader.length > 0,
    accept: req.headers.get('accept') || '',
  });
}
