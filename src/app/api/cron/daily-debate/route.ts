/**
 * POST /api/cron/daily-debate — Vercel Cron entry point for Daily Debate
 * Triggered every day at 20:00 (Asia/Shanghai) via vercel.json cron config.
 *
 * Also supports GET for manual testing.
 */
import { NextRequest, NextResponse } from 'next/server';
import { runDailyDebate } from '@/lib/debate-arena-engine';
import { isCronAuthorized } from '@/lib/cron-auth';
import { acquireCronLock } from '@/lib/cron-lock';

// 辩论生成实测 13-19 秒。必须声明足够的执行上限，否则函数会在中途被杀，
// debate 停留在 status='running'，后续触发重复重跑（实测事故：48 turns / 4.3 小时）。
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

export async function POST(req: NextRequest) {
  // Fail-closed auth: no secret configured ⇒ nobody is authorized.
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    // 幂等锁：防止 Vercel Cron 重试或手动重复触发导致同一场辩论被跑两次
    // （既浪费 LLM token，又会让 debate turns 数据膨胀）
    const lock = await acquireCronLock('daily-debate');
    if (!lock) {
      return NextResponse.json({
        success: false,
        skipped: true,
        reason: '已有实例正在执行 daily-debate，本次跳过',
      }, { status: 200 });
    }

    try {
      const body = await req.json().catch(() => ({}));
      const { topic } = body as { topic?: string };

      const result = await withTimeout(
        runDailyDebate(topic),
        55_000,
        'runDailyDebate'
      );

      if (!result.success) {
        console.error('[Cron Daily Debate] Failed:', result.error);
        return NextResponse.json({ error: result.error }, { status: 400 });
      }

      console.log('[Cron Daily Debate] Success:', result.topic);
      return NextResponse.json({
        success: true,
        debateId: result.debateId,
        topic: result.topic,
        triggeredAt: new Date().toISOString(),
      });
    } finally {
      await lock.release();
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error('[Cron Daily Debate] Error:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

// GET for manual testing (browser / curl)
export async function GET(req: NextRequest) {
  // Same fail-closed auth as POST. The `?secret=` query form is also
  // accepted so it can be triggered from a browser address bar.
  const querySecret = new URL(req.url).searchParams.get('secret');
  if (querySecret) {
    req.headers.set('x-cron-secret', querySecret);
  }
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const result = await withTimeout(
      runDailyDebate(),
      55_000,
      'runDailyDebate'
    );

    return NextResponse.json({
      success: result.success,
      debateId: result.debateId,
      topic: result.topic,
      error: result.error,
      triggeredAt: new Date().toISOString(),
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
