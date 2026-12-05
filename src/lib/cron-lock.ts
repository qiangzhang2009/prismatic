/**
 * Cron 幂等锁 —— 基于 PostgreSQL advisory lock
 *
 * 背景（2026-12-05 风险修复）：
 * Vercel Cron 会自动重试失败的任务；运维/监控也可能手动触发同一路径。
 * 若不加锁，同一任务会并发执行多次 —— 对「每日辩论」而言意味着：
 *   - 重复调用 LLM（成本放大）
 *   - 重复写入 debate turns（数据膨胀，实测曾出现 48 turns / 跨 4.3 小时）
 *
 * 实现要点：
 *   - 使用 **transaction-level** advisory lock（pg_try_advisory_xact_lock），
 *     而不是 session-level。原因是本项目的 DB 适配层（src/lib/db-pool.ts）
 *     使用连接池：session-level 锁绑定在特定连接上，池化环境下无法保证
 *     「加锁」与「解锁」落在同一条连接上，会导致锁提前失效。
 *     transaction-level 锁随事务结束自动释放，语义更贴合实际需求。
 *   - 锁在一个独立事务中持有，事务覆盖整个 cron 任务执行期。
 *   - 不需要额外表或迁移；进程崩溃时连接断开，锁自动释放（不会死锁）。
 *
 * 用法：
 *   const lock = await acquireCronLock('daily-debate');
 *   if (!lock) return NextResponse.json({ skipped: true }, { status: 200 });
 *   try { ... } finally { await lock.release(); }
 */
import { getPool } from '@/lib/db-pool';

/**
 * 从 cron 名称派生一个稳定的 64 位 advisory lock key。
 * 用两个 32 位哈希拼接，避免长字符串。
 */
function hashToLockId(name: string): number {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c * (i + 1)) >>> 0;
  }
  // 取两个 32 位各 16 位，拼成 64 位有符号整数
  return ((h1 & 0xffff) << 32) | (h2 & 0xffff);
}

export interface CronLock {
  release: () => Promise<void>;
}

/**
 * 尝试获取 cron 互斥锁。
 * 返回 null 表示已有另一个实例正在执行同名任务。
 */
export async function acquireCronLock(name: string): Promise<CronLock | null> {
  const lockId = hashToLockId(name);
  const pool = getPool();

  let client: any;
  try {
    client = await pool.connect();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 连接池拿不到连接时采取 fail-safe：放行执行（宁可多跑一次，
    // 也不要因为锁服务故障导致每日辩论/讨论完全不生成）。
    console.error(`[cron-lock] 获取连接失败 "${name}"，本次不阻断执行: ${msg}`);
    return { release: async () => { /* 无锁可释放 */ } };
  }

  try {
    await client.query('BEGIN');

    // pg_try_advisory_xact_lock：非阻塞，失败立即返回 false。
    // 事务级锁在 COMMIT/ROLLBACK 时自动释放。
    const res = await client.query('SELECT pg_try_advisory_xact_lock($1) AS acquired', [lockId]);
    const acquired = res.rows[0]?.acquired === true || res.rows[0]?.acquired === 't';

    if (!acquired) {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
      console.warn(`[cron-lock] 已有实例持有锁 "${name}"（lockId=${lockId}），跳过本次执行`);
      return null;
    }

    console.log(`[cron-lock] 获取锁 "${name}"（lockId=${lockId}）`);

    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try {
          await client.query('COMMIT');
          console.log(`[cron-lock] 释放锁 "${name}"`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[cron-lock] 释放锁 "${name}" 失败（连接可能已断开，锁将自动释放）: ${msg}`);
        } finally {
          try { client.release(); } catch { /* ignore */ }
        }
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[cron-lock] 获取锁 "${name}" 失败，本次不阻断执行: ${msg}`);
    try { await client.query('ROLLBACK').catch(() => {}); } catch { /* ignore */ }
    try { client.release(); } catch { /* ignore */ }
    return { release: async () => { /* 无锁可释放 */ } };
  }
}
