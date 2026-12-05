import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 回归防护：防止再出现「secret 未定义 → 鉴权短路跳过」这类漏洞。
 *
 * 背景：项目里已经两次踩过同一个坑——
 *   `const s = process.env.VERCEL_CRON_SECRET;`
 *   `if (s && header !== s) return 403;`
 * 当该环境变量在 Vercel 上**没有配置**时，`s` 是 `undefined`，
 * 整个 403 分支被短路跳过，未认证请求直接进入业务逻辑。
 *
 *   - `/api/cron/*`        → 已修复，改为 `isCronAuthorized()`（fail-closed）
 *   - `/api/forum/debate`  → 已修复
 *   - `/api/guardian/discussions` → 已修复
 *
 * 这些端点都会触发真实 LLM 调用并写库，因此未授权访问 = 直接的金钱与数据损失。
 *
 * 本测试做静态检查：任何新增的 API 路由都不得再出现这种短路模式。
 */

const API_DIR = join(process.cwd(), 'src', 'app', 'api');

/** 递归收集所有 route.ts 文件 */
function collectRouteFiles(dir: string): string[] {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectRouteFiles(full));
    else if (entry.name === 'route.ts' || entry.name === 'route.tsx') out.push(full);
  }
  return out;
}

describe('API 路由鉴权：禁止 undefined 短路模式', () => {
  const files = collectRouteFiles(API_DIR);

  it('至少扫到若干路由（防止路径写错导致测试空转）', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(files)('%s 不得用 `secret && ...` 短路鉴权', (file) => {
    const src = readFileSync(file, 'utf8');

    // 匹配形如：const x = process.env.XXX_SECRET;  ...  if (x && ...)
    // 只针对「同一个变量名既被赋值给 env secret、又出现在 && 条件里」的模式。
    const pattern =
      /const\s+(\w+)\s*=\s*process\.env\.(?:[A-Z0-9_]*)?SECRET\b[\s\S]{0,400}?if\s*\(\s*\1\s*&&/g;

    const matches = src.match(pattern);
    expect(
      matches,
      `检测到 undefined 短路鉴权模式 —— secret 未配置时会放行所有请求。` +
        `请改用 isCronAuthorized()（fail-closed）。`,
    ).toBeNull();
  });

  it.each(files)('%s 若引用 VERCEL_CRON_SECRET，必须同时有 fail-closed 兜底', (file) => {
    const src = readFileSync(file, 'utf8');
    if (!src.includes('VERCEL_CRON_SECRET')) return;

    // 引用了 VERCEL_CRON_SECRET 的文件，必须使用 isCronAuthorized（该函数
    // 内部已兼容 legacy 别名并 fail-closed），否则说明是自己手写的判断。
    expect(
      src.includes('isCronAuthorized'),
      `引用了 VERCEL_CRON_SECRET 但未使用 isCronAuthorized() —— ` +
        `请改用 isCronAuthorized() 以获得 fail-closed 行为。`,
    ).toBe(true);
  });
});

describe('已修复的高危端点', () => {
  const targets = [
    'src/app/api/forum/debate/route.ts',
    'src/app/api/guardian/discussions/route.ts',
  ];

  it.each(targets)('%s 必须使用 isCronAuthorized', (rel) => {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    expect(src).toContain('isCronAuthorized');
  });

  it.each(targets)('%s 不得再出现 x-vercel-signature 手工校验', (rel) => {
    const src = readFileSync(join(process.cwd(), rel), 'utf8');
    expect(src).not.toContain('x-vercel-signature');
  });
});
