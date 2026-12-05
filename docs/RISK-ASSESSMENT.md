# Prismatic 混合架构风险评估与预案

> **版本**: v1.0
> **评估日期**: 2026-12-05
> **架构版本**: Vercel（24/7 公网入口）+ Neon（唯一数据源）+ 本地 Mac（批处理 worker）
> **评估方式**: 实测验证（非推测）。所有结论均来自对生产环境的真实探测、Neon 实际查询与线上代码审计。

---

## 零、执行摘要

| 风险 | 等级 | 结论 |
|------|------|------|
| 数据溢出 / 存储 | 🟢 低 | 库逻辑大小 43.5 MB，占 1 GB 上限的 **4.4%**；日增约 2 条评论，触顶需数十年 |
| 未授权触发 LLM（成本 + 数据） | 🔴 **高（已修复）** | 2 个端点存在 undefined 短路鉴权，可被任意未认证 POST 触发真实 LLM |
| 辩论重复执行烧配额 | 🔴 **高（已修复）** | 无幂等守卫 + 无 maxDuration，实测单日产生 48 turns / 跨 4.3 小时 |
| 数据库写路径无防护 | 🔴 **高（已修复）** | `database-firewall.ts` 从未注册（`$use` 已移除），实际裸 SQL 路径完全裸奔 |
| 本地/线上数据分叉 | 🟠 中（已修复） | 本地连本地库且 cron 持续写入，数据永不合流 |
| 缺少监控告警 | 🟠 中 | 无 Sentry、无外部 uptime 监控，故障发现依赖用户投诉 |
| Cloudflare 防护缺失 | 🟠 中（已修复） | 灰云期间 WAF/DDoS 全失效；证书续期恢复后已切回橙云 |
| 安全响应头缺失 | 🟡 低（已修复） | 缺 X-Frame-Options / CSP / Referrer-Policy 等 |
| 限流覆盖不全 | 🟡 低 | 32 个变更类端点中仅 4 个有限流；但高危写路径已有鉴权兜底 |
| Neon 连接耗尽 | 🟢 低 | 使用 PgBouncer pooler + 共享池，0.25 CU 规格绰绰有余 |

**核心结论**：数据量完全不是瓶颈（4.4%）。真正的风险是 **LLM 成本失控**、**鉴权 fail-open** 和 **写路径无防护**——三者都在本次评估中被实测发现并修复。

---

## 一、已量化的基线数据

### 1.1 存储容量（实测 Neon）

| 项 | 数值 |
|----|------|
| 逻辑大小 | 43.5 MB (`logical_size: 45637632`) |
| 硬上限 | 1 GB (`branch_logical_size_limit_bytes: 1073741824`) |
| 占用率 | **4.4%** |
| 计划 | `free_v3` |
| 计算规格 | 0.25 CU（最小） |
| 自动暂停 | `suspend_timeout_seconds: 0`（永不暂停） |

### 1.2 各表规模与增速

| 表 | 行数 | 时间跨度 | 日均增速 |
|----|------|---------|---------|
| `messages` | 1,288 | 04-22 → 09-30 | 停滞 |
| `sync_logs` | 1,089 | 04-23 → 09-30 | 停滞 |
| `debate_turns` | 1,072 | 05-03 → 12-05 | ~6/天（正常） |
| `guardian_schedule` | 732 | 04-20 → 12-19 | ~2/天 |
| `comments` | 718 | 04-19 → 12-05 | **~2/天** |
| `forum_debates` | 216 | 05-03 → 12-05 | ~1/天 |
| `sync_conflicts` | 134 | 04-27 → 08-24 | 停滞 |
| `user_events` | 418 | 04-22 → 09-30 | 停滞 |

**外推**：按当前增速，1 GB 上限的触顶时间 > 50 年。**数据溢出不是现实风险**。

### 1.3 数据库膨胀（实测）

最高膨胀：`distilled_personas` 6.4%（浪费 608 kB）、`comments` 2.5%（416 kB）。
总体膨胀 < 1 MB，属正常 MVCC 抖动，无需处理。

---

## 二、🔴 P0 风险：未授权触发 LLM（已修复）

### 2.1 漏洞机制

与此前修复的 cron 漏洞**完全同源**——`undefined` 短路：

```typescript
const validCronSecret = process.env.VERCEL_CRON_SECRET;  // ← Vercel 上从未配置
if (validCronSecret && cronSecret !== validCronSecret) {
  return 403;   // ← secret 为 undefined 时，这整个分支被跳过
}
```

Vercel 上实际配置的是 `CRON_SECRET`，从未配置 `VERCEL_CRON_SECRET`。
于是 `validCronSecret === undefined` → `&&` 短路 → **403 检查被完全跳过**。

### 2.2 受影响端点（实测确认）

| 端点 | 修复前实测 | 危害 |
|------|-----------|------|
| `POST /api/forum/debate`（无 action） | `200` + 触发当日辩论 | LLM 推理 + 写库 |
| `POST /api/guardian/discussions` | `200` + 返回 `discussionId` | LLM 推理 + 写库 |

**实测响应**：
```
POST /api/forum/debate          → 200 {"success":true,"debateId":216,"topic":"..."}
POST /api/guardian/discussions  → 200 {"success":true,"discussionId":"gd_xteElXkHuiyv","topic":"..."}
```

### 2.3 实际危害（量化）

审计探测触发了 **8 次完整辩论重跑**：

| 指标 | 正常 | 事故（#216） |
|------|------|-------------|
| turn 数 | 6 | **48** |
| 耗时 | 13-19 秒 | **4.3 小时**（04:23 → 08:44） |
| LLM 调用 | ~7 次 | **~56 次** |

即单个未认证 HTTP 请求可造成 **数十次真实 LLM 调用**。在灰云（DNS-only）模式下 Cloudflare WAF 不生效，攻击面直接暴露在公网。

### 2.4 修复

- 两处均改用 `isCronAuthorized()`（fail-closed：无 secret ⇒ 无人被授权）
- 新增 `src/lib/api-auth-guard.test.ts`：静态扫描**全部 249 个 API 路由**，禁止再出现 undefined 短路模式
- 已验证测试有效性：还原漏洞 → 2 个测试失败 → 恢复修复 → 全部通过

**修复后实测**：
```
POST /api/forum/debate          → 403 {"error":"Admin or valid cron secret required"}
POST /api/guardian/discussions  → 401 {"error":"Unauthorized"}
```

---

## 三、🔴 P0 风险：辩论重复执行烧 LLM 配额（已修复）

### 3.1 根因链

```
① LLM 端点未声明 maxDuration
   → 函数在计划默认上限（约 10s）被平台 kill
② 辩论停在 status='running'，未推进到 'completed'
③ 下次触发看到 'running'（≠ 'completed'）→ 判定未完成 → 重跑
④ 每轮重跑追加 6 个 turn + 重复消耗约 7 次 LLM 调用
⑤ 循环放大
```

### 3.2 关键代码缺陷

`createDebate()` 在当日已有辩论时**复用同一行 id**（不新建），但 `runDailyDebate()` 仍从头重跑：

```typescript
// createDebate() —— 复用已有 id
const existing = await safeQuery(... WHERE date = ${today} LIMIT 1);
if (existing.length > 0) return existing[0].id;   // ← 复用同一行

// runDailyDebate() —— 缺幂等守卫，直接把新 turn 追加到这行上
```

### 3.3 修复（三层防护）

| 层 | 位置 | 作用 |
|----|------|------|
| L1 幂等守卫 | `runDailyDebate()` 入口 | 当日 completed/running → 直接返回，不重跑 |
| L2 僵尸自愈 | 幂等守卫内 | running 超过 10 分钟 ⇒ 判定为被中断的僵尸，重置为 scheduled 让流程接管 |
| L3 硬上限 | `recordDebateTurn()` | 单场辩论最多 12 turn（正常 6），即使守卫被绕过也不膨胀 |

同时 4 个 LLM 端点声明 `maxDuration = 60`（实测生成需 13-19 秒），消除「被杀 → 状态卡死」这一触发源。

### 3.4 数据修复

已删除 #216 的 42 个重复 turn（保留首次完整执行的 ID 1055-1060）。
现状：**6 turns / 8.4 秒**，与历史正常辩论一致。

---

## 四、🟠 风险：本地 / 线上数据分叉（已修复）

### 4.1 问题

架构迁移后本地 Mac 仍在运行 `next start -p 3030`，但连接的是**本地 PostgreSQL**（64 MB），与线上 Neon 完全分离：

| 表 | 本地 | 线上 |
|----|------|------|
| comments | 717 | 718 |
| guardian_schedule | 525 | 732 |
| forum_debates | 150 | 216 |

本地 cron 仍在每日 01:52 写入守望者讨论（`comment` + `reply` 配对），这些数据**永远不会流入线上**。

### 4.2 修复

将 launchd 任务 `com.mac.prismatic` 的 `DATABASE_URL` 切换为 Neon pooler 连接串，并加 `PRISMATIC_ROLE=worker` 标记。

**验证**：本地与线上 `total` 均为 **388**，完全一致。

---

## 五、🔴 风险：数据库写路径无防护（已修复）

### 5.1 虚假的安全感

项目里有 `src/lib/database-firewall.ts`，`CLAUDE.md` 也写着「生产环境的 Prisma 查询受到 `src/lib/database-firewall.ts` 保护」。但：

```typescript
// src/lib/prisma.ts 的注释（实际情况）
// NOTE: $use middleware was removed — it conflicts with Prisma 5.x's internal engine
```

**`$use` 中间件早已被移除**，防火墙文件从未被注册到任何地方。

更关键的是：本项目真正的查询路径**不是 Prisma**，而是裸 SQL：

| 路径 | 使用量 | 是否受防火墙保护 |
|------|-------|-----------------|
| `src/lib/db-pool.ts`（裸 SQL） | **60 处引用** | ❌ 完全没有 |
| `src/lib/prisma.ts`（Prisma） | 少数 admin 路由 | ❌ 中间件已移除 |

也就是说，**真实的写路径完全裸奔**，而文档给的是虚假的安全感。

### 5.2 修复：护栏接到真实执行点

新增 `src/lib/sql-guard.ts`，接在 `db-pool.ts` 的两个执行点（`runSql` / `runRawSql`）上，覆盖全部 60 处查询：

| 规则 | 行为 |
|------|------|
| `TRUNCATE` / `DROP TABLE\|SCHEMA\|DATABASE\|INDEX` | 拒绝 |
| `ALTER TABLE ... DROP COLUMN` | 拒绝 |
| `GRANT` / `REVOKE` | 拒绝 |
| `DELETE` / `UPDATE` 缺少 `WHERE` | 拒绝 |

**仅生产环境生效**（本地开发/测试不受影响）；`ALLOW_DANGEROUS_SQL=true` 为一次性维护脚本的逃生门。

### 5.3 抗绕过设计

匹配前先剥离注释与字符串。其中**块注释替换为空串**（而非空格）—— 因为 PostgreSQL 的词法分析器会把被块注释拆开的关键字当作一个整体，护栏必须与之一致，否则 `TRUNC<块注释>ATE` 就能绕过。

已用 31 个测试用例覆盖，其中 7 种绕过尝试：

| 尝试 | 结果 |
|------|------|
| `TRUNCATE -- 注释\nTABLE comments` | 拦截 ✓ |
| 关键字中间插块注释 | 拦截 ✓ |
| 换行分隔关键字 | 拦截 ✓ |
| 混合大小写 + 多空格 | 拦截 ✓ |
| `SELECT 1; TRUNCATE TABLE ...` | 拦截 ✓ |
| 字符串里含 `drop table` | 不误判 ✓ |
| 表名含 `truncate_log` | 不误判 ✓ |

### 5.4 附带修复：巡检脚本污染生产库

本次新增的 `security-healthcheck.sh` 在验证限流时发送合法 payload，每次巡检在生产 `comments` 表留下 **10 条真实评论**（实测已污染，已清理）。

改为发送**无效 payload**（缺 `content`）：限流检查发生在参数校验之前，因此无效请求同样计入配额并触发 429，但**不写入任何数据**。

验证：巡检前后 `total` 均为 378，零写入。

---

## 六、🟠 风险：Cloudflare 防护缺失（已修复）

### 6.1 问题

架构迁移初期因 Vercel 边缘证书过期（Let's Encrypt 续期失败——域名 NS 指向 Cloudflare 导致 HTTP-01 验证走不通），Cloudflare 以 **Full (strict)** 模式校验源站失败，报 525/526，只能退回**灰云**（DNS-only）。

灰云意味着流量**不经过 Cloudflare 边缘**：

```
DNS 解析结果 → 66.33.60.193 / 76.76.21.241（Vercel 直连 IP）
响应头       → server: Vercel（无 cf-ray）
```

后果：**WAF / DDoS 防护 / 缓存 / 边缘限速全部失效**。这正是此前 P0 漏洞（未授权触发 LLM）能被直接利用的原因之一——攻击流量直达源站，无任何中间层拦截。

### 6.2 修复

根因已解决：重新 `vercel certs issue` 后证书恢复有效，且 `vercel certs ls` 显示 `renew: yes`（自动续期已恢复——灰云状态下验证链路不通是续期失败的根因）。

切回橙云（`proxied=true`）后实测：

| 项 | 结果 |
|----|------|
| 响应头 | `server: cloudflare` / `cf-ray: ...-NRT` / `cf-cache-status: DYNAMIC` ✓ |
| HTTPS | `http=200`，`ssl_verify_result=0` ✓ |
| 525 / 526 | **无** ✓ |
| 功能 | 首页 / 评论 / guardian / health / auth 全部 200 ✓ |
| 安全修复 | `POST /api/forum/debate` → 403，`POST /api/guardian/discussions` → 401 ✓ |

> 💡 **维护要点**：必须保持 **CNAME** 形式，不要改成 A 记录。CNAME 下 Vercel 的证书签发与续期链路通畅，这是自动续期能恢复的前提。

---

## 七、🟡 风险与加固措施

### 7.1 缺少监控告警（建议项）

现状：**无 Sentry、无外部 uptime 监控**。cron 失败只有 `console.error`，无人收到通知。

**后果**：cron 静默失败 → 当天没有辩论/守望者讨论 → 用户看到"9周前"的陈旧内容，且无人知晓。

**预案**：
1. 接入 Sentry（`@sentry/nextjs`），重点覆盖 cron 路由与 LLM 调用
2. Uptime 监控 `GET /api/health`（5 分钟间隔）
3. cron 失败写 `admin_audit_logs` / 新建 `cron_failures` 表，后台面板可见

### 7.2 安全响应头（已修复）

线上实测原缺失 `X-Frame-Options` / `X-Content-Type-Options` / `Referrer-Policy` / `Permissions-Policy`。已在 `next.config.mjs` 统一补齐。

> 刻意**未**设置严格 CSP：应用渲染远程图片（Unsplash / GitHub avatar）并使用 Tailwind 内联样式，生硬 CSP 会破坏 UI。若后续审计要求，需配合 per-route nonce 单独设计。

### 7.3 限流覆盖不全（部分缓解）

32 个含 POST/PUT/DELETE 的端点中仅 4 个有限流。但高危写路径均有鉴权兜底：

| 端点 | 防护 |
|------|------|
| `/api/distill`, `/api/distill/full` | 401 ✓ |
| `/api/migrate` | 401（admin only）✓ |
| `/api/sync` | 401 ✓ |
| `/api/user/api-key` | 401 ✓ |
| `/api/tcm/chat` | 401 + 积分检查 ✓ |
| `/api/comments` | 限流 10/min ✓（实测第 11 次起 429） |
| `/api/export/text`, `/api/export/image` | 无鉴权，但为纯本地转换、无 LLM 调用 |

**待办**：为 `/api/export/*`、`/api/analytics/*` 补限流，防止刷量占用函数并发额度。

### 7.4 Debug 端点暴露（低风险，已缓解）

8 个 `/api/debug/*` 端点在生产暴露。实测敏感端点均有鉴权：

| 端点 | 实测 |
|------|------|
| `debug/db`、`debug/user-lookup`、`debug/guardian` | 403 ✓ |
| `debug/quota` | 401 ✓ |
| `debug/user-credits` | 401 ✓（fail-closed 写法正确） |
| `debug/ping`、`debug/sync-test`、`debug/cookie-test` | 200，仅回显调用者自身信息 |

**建议**：生产环境用 `NODE_ENV` 屏蔽公开 debug 端点。

---

## 八、🟢 已排除的风险（附实测依据）

| 风险 | 排除依据 |
|------|---------|
| 数据溢出 / 存储触顶 | 43.5 MB / 1 GB = 4.4%，日增 2 条 |
| BigInt / Serial ID 耗尽 | `integer` 类型约 21 亿上限，当前 max id ≈ 216 |
| JSON 列膨胀 | 最大表 `distilled_personas` 2.8 MB |
| Neon 连接耗尽 | PgBouncer pooler + 共享池，0.25 CU 规格充足 |
| Neon 写入速率限制 | 日增约 2 条，远低于限额 |
| 冷启动连接尖峰 | pooler 已做连接复用（`db-pool.ts` 单例池） |
| 表膨胀 / vacuum 债务 | 总体 < 1 MB |
| 分支爆炸 | 仅 1 个分支（`main`） |
| SSL 证书过期 | 实测有效期至 **2027-03-05** / 2027-01-29 |

---

## 九、持续监控清单（已工具化）

`scripts/security-healthcheck.sh` 覆盖 6 组检查，可随时执行：

```bash
./scripts/security-healthcheck.sh                        # 查生产
BASE_URL=http://127.0.0.1:3030 ./scripts/security-healthcheck.sh  # 查本地
```

| 组 | 检查项 | 期望 |
|----|--------|------|
| 1 | 13 个高危端点未授权访问 | 401/403/405 |
| 2 | 5 个 debug 端点 | 401/403 |
| 3 | 5 个公开只读端点 | 200 |
| 4 | TLS 证书有效期 | 未过期 |
| 5 | 安全响应头 | 全部存在 |
| 6 | 评论限流生效 | 第 11 次起 429 |

**建议**：接入 CI 或每日定时，作为发布前的强制关卡。

---

## 十、剩余风险与后续建议

| 优先级 | 事项 | 说明 |
|--------|------|------|
| 高 | 接入 Sentry + uptime 监控 | 目前故障发现完全依赖人工 |
| 高 | 主分支加 Neon 分支保护 | `protected: false`，误操作可直写生产库 |
| 中 | 生产屏蔽公开 debug 端点 | 减少信息泄露面 |
| 中 | 补 `/api/export/*`、`/api/analytics/*` 限流 | 防刷量占额度 |
| 中 | Neon 升级到付费版 | 免费版有 1 GB 硬上限 + 无消费 API，容量与可观测性受限 |
| 低 | 定期归档 `sync_logs` / `user_events` | 当前增速停滞，暂不急 |
| 低 | 本地 worker 增加写操作白名单 | 本机现已直连 Neon，需防止误写生产数据 |

---

## 十一、回滚预案

| 场景 | 操作 |
|------|------|
| 安全修复引发误伤 | `git revert 11856cc 14e63bb` → push → CI 自动部署（约 7 分钟） |
| 需要临时关闭某端点 | 在对应 `route.ts` 顶部加 `export const runtime = 'nodejs'` 旁插入 `if (process.env.DISABLE_X) return new Response('', {status:503})` |
| DNS 回滚到本地 tunnel | `scripts/switch-cf-origin-to-vercel.sh` 已支持反向切换；`~/.cloudflared/config.yml` 保留 `localhost:3030` 条目作为回退 |
| 数据库误删 | `npm run db:backup` 恢复；Neon 分支支持 point-in-time restore |
| Neon 容量触顶 | 创建新分支 → 扩容 → 迁移；1 GB 距触顶 > 50 年，暂不需要 |

---

## 十二、架构现状速览

```
                    ┌─────────────────────────┐
   用户 ──DNS(橙云)──▶  Cloudflare  ──CNAME──▶  Vercel Edge  ──▶ Next.js (24/7)
                    │  WAF/DDoS/缓存/限速        证书至 2027-03    ├─ /api/*  → Neon (pgbouncer)
                    └─────────────────────────┘                    └─ /api/cron/* → Vercel Cron (5 个/天)
                                                                          │
                    ┌─────────────────────────┐                          │
   本机 Mac ────────┼─ next start :3030                                ┌─────▼──────┐
   (worker/开发)     │  DATABASE_URL → Neon pooler  ◀── 单一数据源 ──▶│  Neon PG   │
                    │  launchd: com.mac.prismatic                       │ 43.5MB/1GB │
                    └─────────────────────────┘                          └────────────┘
```

**要点**：
- 本机不再是单点故障（公网流量全部走 Vercel + Cloudflare 边缘）
- 本机与线上共用同一个 Neon，不再有数据分叉（实测 total 均为 388）
- Cloudflare 橙云已恢复，WAF / DDoS 防护生效
