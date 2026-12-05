/**
 * GET /api/guardian/discussions — List recent guardian discussions (public)
 * POST /api/guardian/discussions — Trigger guardian discussion generation (admin/cron)
 */
import { NextRequest, NextResponse } from 'next/server';
import { runGuardianAutonomousDiscussion } from '@/lib/guardian-discussion-engine';

// 守望者自动讨论实测需要 ~10-15 秒（多轮真实 LLM 调用）。
// 不声明 maxDuration 时，函数可能在计划默认上限（约 10s）被杀掉，
// 讨论记录停留在未完成状态，重复触发会反复重跑并烧掉 LLM 配额。
export const maxDuration = 60;

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timeoutId!);
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const limit = Math.min(parseInt(searchParams.get('limit') ?? '5'), 20);

  try {
    const { getRecentDiscussions } = await import('@/lib/guardian-discussion-engine');
    const discussions = await withTimeout(getRecentDiscussions(limit), 8000, 'getRecentDiscussions');
    return NextResponse.json({ discussions });
  } catch (error) {
    console.error('[Guardian Discussions API] GET error:', error);
    return NextResponse.json({ discussions: [], note: 'Discussions temporarily unavailable' });
  }
}

export async function POST(req: NextRequest) {
  // 🔒 SECURITY: this triggers a real LLM run and writes rows.
  //
  // Previously the guard read `VERCEL_CRON_SECRET` (never configured on Vercel)
  // as `if (validCronSecret && cronSecret !== validCronSecret)`, so an
  // `undefined` secret short-circuited the whole check and let any
  // unauthenticated visitor trigger a guardian discussion.
  //
  // `isCronAuthorized` is fail-closed: no configured secret ⇒ nobody authorized.
  const { authenticateAdminRequest } = await import('@/lib/user-management');
  const { isCronAuthorized } = await import('@/lib/cron-auth');

  const adminId = await authenticateAdminRequest(req);
  if (!adminId && !isCronAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const { topic } = body as { topic?: string };

    const result = await withTimeout(
      runGuardianAutonomousDiscussion(topic),
      55_000,
      'runGuardianAutonomousDiscussion'
    );

    if (!result.success) {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    return NextResponse.json({ success: true, discussionId: result.discussionId, topic: result.topic });
  } catch (error) {
    console.error('[Guardian Discussions API] POST error:', error);
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
