import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { checkSqlSafety, assertSqlSafe } from './sql-guard';

/**
 * SQL 安全护栏回归测试。
 *
 * 背景：`database-firewall.ts` 原本通过 Prisma `$use` 接入，但该中间件已因
 * Prisma 5.x + Vercel serverless 冲突被移除 —— 文件还在、防护已失效。
 * 本护栏被接在 `db-pool.ts` 的两个真实执行点上，覆盖应用 60 处裸 SQL 查询。
 *
 * 关键点：护栏**只在生产环境生效**，否则本地开发与测试会被误伤。
 */

const originalEnv = { ...process.env };

/**
 * 修改环境变量。
 *
 * `process.env.NODE_ENV` 在 Node 的类型定义里是只读的，所以需要先取出
 * 一个可变引用再赋值。
 */
function setEnv(key: string, value: string | undefined): void {
  const env = process.env as Record<string, string | undefined>;
  if (value === undefined) {
    delete env[key];
  } else {
    env[key] = value;
  }
}

describe('sql-guard', () => {
  beforeEach(() => {
    setEnv('NODE_ENV', 'production');
    setEnv('VERCEL', '1');
    setEnv('ALLOW_DANGEROUS_SQL', undefined);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('危险 DDL —— 必须拦截', () => {
    const dangerous = [
      'TRUNCATE TABLE comments',
      'truncate table comments',
      'DROP TABLE comments',
      'DROP SCHEMA public CASCADE',
      'DROP DATABASE neondb',
      'ALTER TABLE comments DROP COLUMN content',
      'GRANT ALL ON comments TO public',
      'REVOKE ALL ON comments FROM public',
    ];

    it.each(dangerous)('拦截: %s', (sql) => {
      expect(checkSqlSafety(sql)).not.toBeNull();
      expect(() => assertSqlSafe(sql)).toThrow();
    });
  });

  describe('无 WHERE 的 DELETE / UPDATE —— 必须拦截', () => {
    const dangerous = [
      'DELETE FROM comments',
      'delete from comments',
      'DELETE FROM comments;',
      'UPDATE comments SET content = $1',
      'UPDATE users SET credits = 0',
    ];

    it.each(dangerous)('拦截: %s', (sql) => {
      expect(checkSqlSafety(sql)).not.toBeNull();
    });
  });

  describe('正常 SQL —— 必须放行', () => {
    const safe = [
      'SELECT * FROM comments WHERE id = $1',
      'INSERT INTO comments (content) VALUES ($1)',
      'DELETE FROM comments WHERE id = $1',
      'UPDATE comments SET content = $1 WHERE id = $2',
      'DELETE FROM prismatic_forum_debate_turns WHERE debate_id = $1',
      'WITH t AS (SELECT 1) SELECT * FROM t',
      'SELECT count(*) FROM messages WHERE "createdAt" > now()',
      'INSERT INTO "user_sessions" ("userId") VALUES ($1) RETURNING id',
    ];

    it.each(safe)('放行: %s', (sql) => {
      expect(checkSqlSafety(sql)).toBeNull();
      expect(() => assertSqlSafe(sql)).not.toThrow();
    });
  });

  describe('绕过尝试 —— 必须被识别', () => {
    it('注释藏关键字', () => {
      expect(checkSqlSafety('TRUNCATE -- harmless\nTABLE comments')).not.toBeNull();
    });

    it('块注释分隔', () => {
      expect(checkSqlSafety('TRUNC/**/ATE TABLE comments')).not.toBeNull();
    });

    it('换行分隔', () => {
      expect(checkSqlSafety('TRUNCATE\nTABLE comments')).not.toBeNull();
    });

    it('混合大小写 + 多空格', () => {
      expect(checkSqlSafety('TrUnCaTe    TaBlE comments')).not.toBeNull();
    });

    it('先 SELECT 后 TRUNCATE', () => {
      expect(checkSqlSafety('SELECT 1; TRUNCATE TABLE comments')).not.toBeNull();
    });

    it('字符串里含 drop 不应误判', () => {
      expect(checkSqlSafety("SELECT * FROM logs WHERE msg = 'drop table'")).toBeNull();
    });

    it('表名含 truncate 不应误判', () => {
      expect(checkSqlSafety('SELECT * FROM truncate_log WHERE id = $1')).toBeNull();
    });
  });

  describe('环境开关', () => {
    it('非生产环境不拦截', () => {
      setEnv('NODE_ENV', 'development');
      setEnv('VERCEL', undefined);
      expect(checkSqlSafety('TRUNCATE TABLE comments')).toBeNull();
    });

    it('ALLOW_DANGEROUS_SQL=true 时放行（维护脚本逃生门）', () => {
      setEnv('ALLOW_DANGEROUS_SQL', 'true');
      expect(checkSqlSafety('TRUNCATE TABLE comments')).toBeNull();
    });

    it('VERCEL=1 即视为生产（即使 NODE_ENV 未设）', () => {
      setEnv('NODE_ENV', undefined);
      setEnv('VERCEL', '1');
      expect(checkSqlSafety('TRUNCATE TABLE comments')).not.toBeNull();
    });
  });
});
