/**
 * Prismatic — SQL 安全护栏
 *
 * ── 为什么需要这个模块 ────────────────────────────────────────────────────────
 *
 * 项目里原本有一个 `src/lib/database-firewall.ts`，但它是通过 Prisma 的
 * `$use` 中间件接入的。而 Prisma 5.x 在 Vercel serverless 下与内部引擎冲突，
 * 该中间件**已被移除**（见 `src/lib/prisma.ts` 的注释）。
 *
 * 结果是：防火墙文件还在、文档里还写着"生产查询受防火墙保护"，
 * 但实际上**没有任何东西在拦截**。而本项目真正的查询路径是裸 SQL ——
 * `src/lib/db-pool.ts` 被 60 处代码引用，Prisma 只在少数 admin 路由使用。
 *
 * 也就是说：真实的写路径完全没有危险操作防护。
 *
 * 这个模块把护栏放回**实际生效的位置** —— 在 SQL 真正发往数据库之前检查。
 *
 * ── 防护范围 ────────────────────────────────────────────────────────────────
 *
 *   🔴 TRUNCATE / DROP TABLE / DROP SCHEMA / DROP DATABASE  —— 一律拒绝
 *   🔴 DELETE / UPDATE 不带 WHERE                            —— 一律拒绝
 *   🟡 权限变更语句（GRANT / REVOKE）                          —— 拒绝
 *
 * 授权逃生门：`ALLOW_DANGEROUS_SQL=true` 时放行（仅供一次性维护脚本使用，
 * 绝不应配置在 Vercel 生产环境）。
 */

/** 生产环境判定：与项目其他地方保持一致。 */
function isProduction(): boolean {
  return process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
}

/** 一次性维护脚本的逃生门。 */
function isDangerousSqlAllowed(): boolean {
  return process.env.ALLOW_DANGEROUS_SQL === 'true';
}

/**
 * 危险操作模式。
 *
 * 全部按「去掉注释与空白后的小写文本」匹配，避免靠换行或注释绕过。
 */
const DANGEROUS_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\btruncate\b/i,
    reason: 'TRUNCATE 会清空整表',
  },
  {
    re: /\bdrop\s+(table|schema|database|index)\b/i,
    reason: 'DROP 会删除表/模式/索引',
  },
  {
    re: /\balter\s+table\b[^;]*\bdrop\b/i,
    reason: 'ALTER TABLE ... DROP 会丢列',
  },
  {
    re: /\bgrant\b|\brevoke\b/i,
    reason: '权限变更语句',
  },
];

/**
 * 判断一条 DELETE / UPDATE 是否缺少 WHERE 子句。
 *
 * 做法：找到首个 `delete from` / `update`，看它后面（到语句结束或下一个
 * 顶层关键字之前）是否出现 `where`。`UPDATE x SET a=1` 这种没有 where 的
 * 会被识别；`UPDATE x SET a=1 WHERE ...` 不会。
 */
function isUnboundedMutation(sql: string): boolean {
  const stripped = stripCommentsAndStrings(sql);

  // DELETE FROM <table> ... — 表名后的剩余部分必须含 WHERE
  const deleteMatch = /\bdelete\s+from\s+[a-z_."`][\w."`]*\b([\s\S]*)$/i.exec(stripped);
  if (deleteMatch) {
    if (!/\bwhere\b/i.test(deleteMatch[1])) return true;
  }

  // UPDATE <table> SET ... — SET 之后的剩余部分必须含 WHERE
  const updateMatch = /\bupdate\s+[a-z_."`][\w."`]*\s+set\b([\s\S]*)$/i.exec(stripped);
  if (updateMatch) {
    if (!/\bwhere\b/i.test(updateMatch[1])) return true;
  }

  return false;
}

/**
 * 去掉注释与字符串字面量，避免 `-- TRUNCATE` 之类的注释触发误报，
 * 也避免 `DELETE FROM "drop table" 这种字符串造成漏判。
 *
 * 注意：块注释被替换成**空字符串**而不是空格 —— 否则被人为拆开的关键字
 * （例如在 TRUNCATE 中间插入块注释）会被还原成两个词，从而绕过匹配。
 * PostgreSQL 的词法分析器同样会把被块注释拆开的关键字当作一个整体，
 * 所以这里必须与之一致。
 */
function stripCommentsAndStrings(sql: string): string {
  return sql
    // 块注释 → 空串（保持关键字连续）
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // 行注释 → 空格
    .replace(/--[^\n]*/g, ' ')
    // 单引号字符串
    .replace(/'(?:''|[^'])*'/g, "''")
    // 双引号标识符（去掉引号，保留内容）
    .replace(/"/g, '');
}

/**
 * 检查一条 SQL 是否被护栏拒绝。
 *
 * @param sql 待执行的 SQL 文本
 * @returns `null` 表示放行；否则返回拒绝原因。
 */
export function checkSqlSafety(sql: string): string | null {
  if (!sql || !sql.trim()) return null;

  // 开发/本地环境不做拦截，避免打断日常开发与测试。
  if (!isProduction()) return null;

  if (isDangerousSqlAllowed()) {
    console.warn(
      '[sql-guard] ALLOW_DANGEROUS_SQL=true — 危险语句被放行（仅限一次性维护脚本）。',
    );
    return null;
  }

  const stripped = stripCommentsAndStrings(sql);

  for (const { re, reason } of DANGEROUS_PATTERNS) {
    if (re.test(stripped)) {
      return `危险 SQL 被拦截：${reason}`;
    }
  }

  if (isUnboundedMutation(stripped)) {
    return '危险 SQL 被拦截：DELETE / UPDATE 缺少 WHERE 子句（可能影响全表）';
  }

  return null;
}

/**
 * 若 SQL 危险则抛错；否则静默放行。
 */
export function assertSqlSafe(sql: string): void {
  const reason = checkSqlSafety(sql);
  if (reason) {
    console.error(`[sql-guard] ${reason}\n  SQL: ${sql.slice(0, 300)}`);
    throw new Error(reason);
  }
}
