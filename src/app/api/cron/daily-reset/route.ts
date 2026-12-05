/**
 * Daily Points Reset Cron API
 * 
 * 定时重置所有用户的每日积分
 * 
 * 配置方式：
 * 1. Vercel Cron Jobs: vercel.json 添加
 * 2. 外部定时任务: curl 或 cron job 调用此 API
 * 
 * 安全：需要 CRON_SECRET 环境变量验证请求来源
 */

import { NextRequest, NextResponse } from 'next/server';
import { resetDailyCredits, DAILY_CREDITS } from '@/lib/points-service';
import { isCronAuthorized } from '@/lib/cron-auth';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  // Fail-closed auth: no secret configured ⇒ nobody is authorized.
  if (!isCronAuthorized(req)) {
    console.warn('[Daily Reset] Unauthorized request');
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const startTime = Date.now();
    console.log(`[Daily Reset] Starting daily credits reset at ${new Date().toISOString()}`);

    const result = await resetDailyCredits();

    const duration = Date.now() - startTime;
    console.log(`[Daily Reset] Completed in ${duration}ms, reset ${result.resetCount} users`);

    return NextResponse.json({
      success: true,
      resetCount: result.resetCount,
      dailyCredits: DAILY_CREDITS,
      duration,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    console.error(`[Daily Reset] Error: ${errMsg}`);
    return NextResponse.json({
      success: false,
      error: errMsg,
      timestamp: new Date().toISOString(),
    }, { status: 500 });
  }
}

// GET 请求返回状态信息（不执行重置）
export async function GET() {
  return NextResponse.json({
    endpoint: 'Daily Points Reset',
    method: 'POST',
    description: '重置所有用户的每日积分',
    dailyCredits: DAILY_CREDITS,
    requiredHeaders: { 'Authorization': 'Bearer <CRON_SECRET>' },
  });
}
