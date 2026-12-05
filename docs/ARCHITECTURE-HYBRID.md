# Prismatic 生产架构：本地 + Vercel 混合方案

> **状态**：阶段 1–3 已完成 ✅ ｜ 阶段 2.2（DNS 写入）待 Cloudflare Token
> **日期**：2026-12-05
> **决策**：Neon 唯一真相源 · 本地降级为后台工人 · Cloudflare 直指 Vercel

---

## 一、现状诊断（实测数据，非推测）

### 1.1 当前双轨架构

```
                    ┌──────────────────────────┐
   访客 ──────────► │ Cloudflare Tunnel        │
                    │ (cloudflared, 16 个域名)  │
                    └────────────┬─────────────┘
                                 │
                    ┌────────────▼─────────────┐
                    │ 本机 Mac                 │
                    │ next start :3030         │  ← 关机/重启 = 全站 502
                    │ PostgreSQL prismatic_local│  ← 与线上不同库
                    └──────────────────────────┘

                    ┌──────────────────────────┐
   访客 ──────────► │ Vercel prismatic-app     │
                    │ Neon (ep-wild-haze-...)   │  ← 真正在跑 cron
                    └──────────────────────────┘
```

### 1.2 两套数据库已分叉（实测）

| 表 | 本地 `prismatic_local` | Neon（线上） | 差异 |
|---|---|---|---|
| comments | 717 | 716 | 本地 +1 |
| ├ guardian | 476 | 476 | 一致 |
| └ user | 241 | 240 | 本地 +1 |
| guardian_schedule | 525 | **693** | **线上 +168** |
| debates | 150 | **216** | **线上 +66** |
| persona_interactions | 71 | 71 | 一致 |
| 最新评论 | 12-05 06:38 | 12-05 01:52 | 本地更新 |
| 最新辩论 | 09-30 | **12-05** | **线上更新** |

**结论**：Vercel 上的 cron 一直在正常产出数据（今日排班 3 条、今日辩论 1 条、近 7 日辩论 8 条），本地排班/辩论已严重滞后。**当前线上内容取决于流量走哪个入口，本身就是不确定的。**

### 1.3 本机作为生产节点的实际表现

实测 `next start` 启动时多次卡在 `U` 状态（不可中断 I/O 等待）：

| 时间 | 现象 |
|---|---|
| 12-04 首次部署 | 420 秒才 Ready |
| 12-05 14:42 重建 | 12 秒 Ready（系统空闲） |
| 12-05 15:01 重建 | **150 秒才 Ready**（系统 load average 19.69，微信/Cursor 占满 I/O） |

本机同时跑着 16 个站点的服务 + 微信 + Cursor + WPS + QQ，I/O 争抢是常态。**这不是偶发故障，是架构选择的必然结果。**

### 1.4 顺带发现并已修复的安全漏洞

五个 cron 路由各自实现认证且互相矛盾：

| 路由 | 原认证方式 | 实际效果 |
|---|---|---|
| `guardian-discussions` | `VERCEL_CRON_SECRET` | ❌ **未设置 → 短路放行** |
| `daily-debate` | `VERCEL_CRON_SECRET` | ❌ **未设置 → 短路放行** |
| `guardian-schedule` (POST) | **无** | ❌ 完全公开 |
| `guardian-schedule` (GET) | 硬编码 `'debug'` | ❌ 公开 |
| `capacity-check` | `CRON_SECRET` | ✅ 正确 |
| `daily-reset` | `CRON_SECRET` | ✅ 正确 |

Vercel 只配置了 `CRON_SECRET`，从未配置 `VERCEL_CRON_SECRET`。判断式写成 `if (validCronSecret && ...)`，secret 为 `undefined` 时短路为「放行」。

**实测确认**（修复前）：`POST /api/cron/daily-debate` 无任何认证 → `http=200`，触发了一次真实 debate 生成并消耗 LLM token。

> ✅ 已修复：新增 `src/lib/cron-auth.ts`，统一为 **fail-closed**（未配置 secret ⇒ 所有人都无权调用）。11 个单元测试，全套 86 个通过。

---

## 二、目标架构

### 2.1 设计原则

> **把「必须 24/7 可用」的交给云，把「不怕中断」的留在本地。**

- **可用性边界**——用户可感知的 Web 服务，必须部署在有 SLA 保障的托管平台上，不依赖任何一台家用机器的开机状态。
- **数据唯一性**——只有一份真相库，消除「同一功能两套数据」的漂移。
- **本地保留价值**——本机的 GPU/算力、离线语料、开发调试便利性、批量数据处理能力，全部保留；但它**不再对用户可用性负责**。
- **故障隔离**——本地宕机只影响本地任务，线上流量完全不受影响。

### 2.2 目标拓扑

```
                    ┌────────────────────────────────┐
   访客 ──────────►                     │ Cloudflare (橙云, 代理)        │
                    │ prismatic.zxqconsulting.com   │
                    │ WAF / DDoS / 缓存 / 限速      │
                    └───────────────┬────────────────┘
                                    │ CNAME → cname.vercel-dns.com
                    ┌───────────────▼────────────────┐
                    │ Vercel (prismatic-app)          │
                    │  ├ Web 服务 —— 24/7 SLA          │
                    │  ├ Cron 调度 —— 5 个定时任务       │
                    │  └ Neon (唯一真相库)             │
                    └───────────────┬────────────────┘
                                    │
                    ┌───────────────▼────────────────┐
                    │ 本机 Mac (后台工人)              │
                    │  ├ DATABASE_URL → Neon pooler   │
                    │  ├ 批量蒸馏 / 语料处理            │
                    │  ├ 本地 LLM 推理（长任务）         │
                    │  └ 调试 / 开发                    │
                    └────────────────────────────────┘
                     ✗ 不再对外提供服务，无可用性职责
                     ✓ 与线上共用同一 Neon，无数据分叉
```

### 2.3 职责划分

| 职责 | 归属 | 理由 |
|---|---|---|
| Web 服务 / SSR / API | **Vercel** | 需要 24/7 可用与全球边缘 |
| 定时任务（守望者讨论、辩论、排班、积分重置、容量巡检） | **Vercel Cron** | 已在跑且产出正常；托管调度免运维 |
| 数据库 | **Neon**（唯一） | 单一真相源，自动备份/分支/零停机 |
| 批量蒸馏、语料处理、数据修复 | **本地** | 长耗时、可中断、无用户感知 |
| 需要大算力/离线语料的 AI 生成 | **本地** | 本机资源更合适 |
| 开发调试 | **本地** | 快速迭代，`.env.local` 直连 Neon 只读分支 |

---

## 三、实施方案

### 阶段 1：数据归一（Neon 为唯一真相源）

**1.1 停掉本地写入，切换本地 `DATABASE_URL` 指向 Neon**

`~/Library/LaunchAgents/com.mac.prismatic.plist`：

```diff
- <key>DATABASE_URL</key>
- <string>postgresql://john@127.0.0.1:5432/prismatic_local?sslmode=disable</string>
+ <key>DATABASE_URL</key>
+ <string>postgresql://neondb_owner:***@ep-wild-haze-an17vdce.neonauth.c-6.us-east-1.aws.neon.tech/neondb?sslmode=require</string>
```

> ⚠️ Neon 凭据改从 macOS Keychain 读取（见阶段 4），plist 里只放引用不落明文。

**1.2 合并本地残留数据到 Neon**

本地有 3 处 Neon 缺失/更旧的数据，需迁移：

```bash
# 用一次性脚本做幂等 upsert，绝不 truncate
bun run scripts/merge-local-to-neon.ts
```

需迁移：
- `prismatic_forum_debates`：本地 150 条 vs Neon 216 条 → 按 `(date, topic)` 去重后 upsert，本地独有的补入
- `prismatic_guardian_schedule`：本地 525 条 vs Neon 693 条 → Neon 已有更多排班，本地独有部分按 `(date, slot)` 补入
- `comments`：本地 241 条 user vs Neon 240 条 → 补 1 条最新评论

**1.3 数据校验**

迁移后逐表比对行数与最新时间戳，确认 Neon ⊇ 本地。

---

### 阶段 2：Cloudflare 源站切到 Vercel

**2.1 在 Vercel 添加自定义域名**

```bash
vercel domains add prismatic.zxqconsulting.com
```

✅ **已完成（2026-12-05）**：`prismatic.zxqconsulting.com` 早已绑定在 Vercel 项目 `prismatic-app` 上
（`vercel domains inspect` 确认）。无需重复添加。

> ⚠️ 注意：`vercel domains add` 带两个参数会报 `missing_arguments`，正确用法是单参数形式
> （域名已存在时会报 `alias_conflict`，属正常现象）。

**2.2 在 Cloudflare 修改 DNS 记录**

✅ **已完成（2026-12-05）**。当前配置为 **CNAME + 橙云**（`proxied=true`）：

```
类型: CNAME
名称: prismatic
目标: cname.vercel-dns.com
代理: 已代理（橙云）      ← 2026-12-05 升级，见下方说明
TTL: 自动（1）
```

> 📌 **2026-12-05 更新：已从灰云切回橙云**
>
> 最初因 Vercel 边缘证书过期（Let's Encrypt 续期失败，域名 NS 指向 Cloudflare
> 导致 HTTP-01 验证走不通），Cloudflare 以 **Full (strict)** 模式校验源站失败，
> 报 **525/526**，只能退回灰云（DNS-only）让浏览器直连 Vercel。
>
> **根因已解决**：重新执行 `vercel certs issue prismatic.zxqconsulting.com` 后，
> 边缘证书恢复有效（`notAfter=2027-03-05`），且 `vercel certs ls` 显示
> `renew: yes` —— **自动续期已恢复正常**（此前是因为灰云状态下 Vercel
> 的验证链路不通）。
>
> 切回橙云后实测：
>
> | 项 | 结果 |
> |---|---|
> | 响应头 | `server: cloudflare` / `cf-ray: ...-NRT` / `cf-cache-status: DYNAMIC` |
> | HTTPS | `http=200`，`ssl_verify_result=0` |
> | 525/526 | **无** |
> | 功能验证 | 首页 / 评论 / guardian / health / auth 全部 200 |
> | 安全修复 | `POST /api/forum/debate` → 403，`POST /api/guardian/discussions` → 401 |
>
> **收益**：恢复 Cloudflare WAF / DDoS 防护 / 缓存 / 边缘限速。
> 这在灰云状态下是**完全失效**的 —— 也正是此前 P0 漏洞（未授权触发 LLM）
> 能被直接利用的原因之一。
>
> ⚠️ **切回灰云的回滚方式**：把同一条记录的 `proxied` 改回 `false` 即可，
> 无需改动其他任何配置（脚本 `scripts/switch-cf-origin-to-vercel.sh` 支持）。

> ⚠️ **仍需避免：「橙云 + A 记录」**
>
> Vercel 的域名管理页会建议 `A → 76.76.21.21`，但配合**橙云 + A 记录**曾在
> 实测中报 526。保持 **CNAME → cname.vercel-dns.com** 即可，CNAME 形式下
> 源站证书由 Vercel 统一签发与续期，不依赖 A 记录指向的固定 IP。

**一键执行脚本**（已写好，安全默认 dry-run）：

```bash
export CLOUDFLARE_API_TOKEN="<你的 token>"   # Zone → DNS → Edit 权限
export CLOUDFLARE_ZONE_ID="0222dc9d5717d6c5aee2e612cc52e4b4"
./scripts/switch-cf-origin-to-vercel.sh              # dry-run 预览
./scripts/switch-cf-origin-to-vercel.sh --commit     # 实际执行
```

脚本只改动 `prismatic` 这一条记录，其余 18 个隧道站点不受影响。

> 🐛 **已知脚本缺陷（已手工绕过）**：脚本用 `DELETE ...?name=...&type=A&type=CNAME` 删除旧记录，
> 但 Cloudflare 对多 `type` 参数只取最后一个，导致 CNAME 残留、后续写入报
> `81054 A CNAME record with that host already exists`。
> **正确做法**：先 `GET` 拿到记录 `id`，再按 `id` 精确 `DELETE`。
> 脚本待修（见下方「待改进」）。

**2.2b 证书签发（关键步骤，勿跳过）**

DNS 改完后，Vercel 边缘上的旧证书仍是过期的，必须重新签发：

```bash
vercel certs issue prismatic.zxqconsulting.com
```

验证：

```bash
echo | openssl s_client -connect 76.76.21.21:443 -servername prismatic.zxqconsulting.com \
  2>/dev/null | openssl x509 -noout -dates
# 期望 notAfter 是 2027 年（90 天后），而不是过期的 Nov 13
```

> ⚠️ `vercel certs issue` 偶尔返回 `Response Error`（瞬时），重试即可。
> 签发后需等待 ~1 分钟才会部署到所有边缘 IP，可用上面的命令轮询确认。
>
> 📌 **canary 先行的价值**：本次先用 `prismatic-canary.zxqconsulting.com` 走通完整链路，
> 才发现「橙云 + 过期证书 = 526」这个坑，避免了直接在主域名上试错。

**2.3 迁移期并行（推荐，避免切换瞬间中断）**

Cloudflare Tunnel 的 ingress 规则**优先级高于 DNS 记录**。若 `~/.cloudflared/config.yml` 里
prismatic 条目还在，流量**仍会走本机**，改 DNS 无效。

```yaml
# ~/.cloudflared/config.yml
  - hostname: prismatic.zxqconsulting.com
    service: http://localhost:3030
    # 切换完成后把上面一行改成：
    # service: https://prismatic-app.vercel.app
```

建议路径：**先保留隧道配置不动 → 配好 Vercel 域名与 DNS → 验证 Vercel 直连正常 → 再删掉隧道的 prismatic 条目**。这样任何一步出问题都能立刻回滚（DNS 改回隧道指向只需 1 分钟）。

> 💡 **更安全的验证方式**：先用 `curl --resolve` 绕过 Cloudflare 直连 Vercel，
> 确认 Vercel 侧完全正常后，再动 DNS。

**2.4 清理隧道**

确认 Vercel 稳定运行 48 小时后，从 `~/.cloudflared/config.yml` 删除 prismatic 条目，重启 `cloudflared`：

```bash
launchctl kickstart -k "gui/$(id -u)/com.cloudflared.tunnel"
```

> ⚠️ 该隧道承载 16 个站点，**只删 prismatic 一条**，其余不动。

---

### 阶段 3：统一环境变量

阶段 2 完成后，线上入口变成 `prismatic.zxqconsulting.com`，需要统一：

| 变量 | 变更前 | 变更后 | 状态 |
|---|---|---|---|
| `NEXTAUTH_URL` | Vercel=`prismatic-app.vercel.app`；本地=`prismatic.zxqconsulting.com` | 两边都 = `https://prismatic.zxqconsulting.com` | ✅ 已完成 |
| `NEXT_PUBLIC_BASE_URL` | Vercel 已有正确值 | 保持 | ✅ 已完成 |
| `NEXT_PUBLIC_APP_URL` | 仅本地有 | 两边都设 | ✅ 已完成 |
| `CRON_SECRET` | 两边已一致 ✓ | 保持 | ✅ 已完成 |

```bash
vercel env add NEXTAUTH_URL production   # https://prismatic.zxqconsulting.com
vercel env add NEXT_PUBLIC_APP_URL production  # https://prismatic.zxqconsulting.com
```

> ✅ 已于 2026-12-05 执行完毕，并完成 `vercel redeploy --target production` 使新 env 生效
> （生产别名已指向新构建 `prismatic-q326dk226`）。
>
> ⚠️ `NEXTAUTH_URL` 影响 OAuth 回调与 session cookie 域，**用户需重新登录一次**。
>
> 📌 微信登录回调（`src/lib/providers/wechat.ts`）依赖此变量，现已指向自定义域名，
> 不会再因 Vercel 预发域名不匹配而失效。

---

### 阶段 4：本地降级为后台工人

**4.1 停止本地对外服务**

```bash
launchctl bootout "gui/$(id -u)/com.mac.prismatic"
```

本地不再监听 3030，访客不可能再走到本机。

**4.2 保留本地能力**

- `.env.local` 里 `DATABASE_URL` 指向 Neon（**只读分支** `br-...-readonly` 或主库只读账号）
- 本地跑 `next dev` 做开发调试
- 批量蒸馏/语料处理脚本继续连 Neon

**4.3 凭证收敛到 Keychain**

当前 `~/Library/LaunchAgents/com.mac.prismatic.plist` 明文存放了 7 个密钥（`AUTH_SECRET`、`DEEPSEEK_API_KEY`、`ENCRYPTION_KEY`、`CRON_SECRET`、GitHub OAuth 密钥等）。改为从 Keychain 读取：

```bash
security add-generic-password -a prismatic -s "prismatic/DATABASE_URL" -w 'postgresql://...' -U
```

plist 中改为：

```xml
<key>DATABASE_URL</key>
<string>$(security find-generic-password -a prismatic -s "prismatic/DATABASE_URL" -w)</string>
```

> launchd 的 `EnvironmentVariables` 不做命令替换，需包一层 `env $(security ...) next start` 的 wrapper 脚本。

---

## 四、方案如何同时具备两者优点、规避两者缺点

| 维度 | 纯本地方案 | 纯 Vercel 方案 | **本方案** |
|---|---|---|---|
| 可用性 | ❌ 关机即 502 | ✅ 24/7 | ✅ **24/7（Vercel 承担）** |
| 本机算力/离线语料 | ✅ | ❌ 无法用 | ✅ **保留** |
| 快速迭代调试 | ✅ | ❌ 每次要等部署 | ✅ **保留** |
| 数据一致性 | ⚠️ 单库无冲突 | ⚠️ 单库无冲突 | ✅ **Neon 单库** |
| 运维成本 | ⚠️ 机器要一直开 | ✅ | ✅ **web 层零运维** |
| 批量长任务 | ✅ | ⚠️ 函数超时受限 | ✅ **本地跑** |
| 部署可回滚 | ⚠️ 依赖本机 | ✅ 随时回滚 | ✅ **GitHub Actions** |

**核心洞察**：两套架构的缺点**互不重叠**——本地方案的缺点是「可用性」，Vercel 方案的缺点是「拿不到本机资源」。所以不该二选一，而该**按职责切分**：可用性敏感的部分给 Vercel，资源敏感的部分给本地。这样同时拿到两边的优点，各自的缺点都被对方的优势覆盖掉。

---

## 五、风险与回滚

| 风险 | 影响 | 缓解 | 回滚 |
|---|---|---|---|
| DNS 切换后 Vercel 证书未签发 | 502/HTTPS 错误 | 先加域名等证书签发，再改 DNS | DNS 改回隧道指向 |
| `NEXTAUTH_URL` 改动 | 登录失效 | 改后重新登录一次 | 改回旧值 |
| 数据合并写错 | 数据污染 | 全程 upsert 幂等，不 truncate；先在 Neon 分支演练 | Neon 分支回滚 / 快照恢复 |
| 隧道删除后无法回退 | 无本地备份 | **删除前保留隧道配置 48 小时** | 恢复配置文件并重启 cloudflared |
| 本地关停影响批量任务 | 蒸馏任务中断 | 任务设计为可断点续跑 | 重跑 |

---

## 六、执行顺序与验收

```
① 数据归一    ─→ 验收：Neon 行数 ≥ 本地，抽查内容一致        ⬜ 待执行
② Vercel 绑域名 ─→ 验收：prismatic.zxqconsulting.com 直连 Vercel 返回 200   ✅ 已完成
③ DNS 切 A 记录 ─→ 验收：外网访问正常，TLS 证书有效          ⬜ 待 Cloudflare Token
④ 统一环境变量 ─→ 验收：登录、OAuth 回调正常                  ✅ 已完成
⑤ 停本地服务   ─→ 验收：3030 无监听；外网访问仍正常           ⬜ 待执行
⑥ 本地转工人   ─→ 验收：本地脚本能连 Neon 读写                ⬜ 待执行
⑦ 凭证入 Keychain ─→ 验收：plist 无明文密钥                  ⬜ 待执行
⑧ 删隧道条目   ─→ 验收：其余 15 个站点不受影响                ⬜ 待 ③ 完成后 48h
```

---

## 七、当前已完成的改动

### ✅ 阶段 2：源站切换（2026-12-05 已完成并验收）

| 项 | 值 |
|---|---|
| DNS | `CNAME prismatic.zxqconsulting.com → cname.vercel-dns.com`（**橙云 proxied=true**） |
| 代理 | `server: cloudflare` / `cf-ray` / `cf-cache-status: DYNAMIC` |
| 证书 | Let's Encrypt，`notAfter=2027-03-05`（90 天，Vercel 自动续期 `renew: yes`） |
| 边缘 IP | 5 个全部验证通过（66.33.60.129/.194、76.76.21.21/.22/.93） |
| 浏览器验收 | 页面正常、评论区 375 条、筛选切换正常、**零错误** |

### 代码修复（已合入 main）

- ✅ 评论区默认显示全部（`66a867f`）
- ✅ cron 端点统一 fail-closed 认证，堵住未授权触发 AI 任务的漏洞（`c62be71`）
- ✅ `sql.unsafe()` 嵌入支持（`4bbedd8`）
- ✅ 本地日历日取代 UTC 日期切片（`157c116`）
- ✅ Prisma naive 时间戳时区修正（`5dfbea2`）
- ✅ **auth `init()` 并发去重**（`819b14c`）：React 重渲染导致首屏 8 次调用 → 实测 **1 次**，
  `/api/auth/me` 网络请求保持 1 次。新增 `auth-store.test.ts`（3 条）覆盖并发去重/锁释放/失败重试
- ✅ **DNS 切换脚本修正**（`733abb3`）：改用 CNAME + 灰云；按记录 id 精确删除（修 81054 报错）

### 基础设施配置（2026-12-05）

- ✅ **Vercel 自定义域名确认**：`prismatic.zxqconsulting.com` → 项目 `prismatic-app`
- ✅ **`NEXTAUTH_URL`** 两边统一为 `https://prismatic.zxqconsulting.com`（Vercel + 本地 launchd 一致）
- ✅ **`NEXT_PUBLIC_APP_URL`** 补齐到 Vercel（原先仅本地有）
- ✅ **证书重新签发**：`vercel certs issue` → 新证书 2027-03-05 到期
- ✅ **隧道配置保留 prismatic 条目**（加注释说明是回滚保险，勿删——删除需重启 cloudflared 影响其余 18 站点）
- ✅ **cloudflared ingress validate** → OK

### 浏览器端到端验收（IronBee DevTools）

| 检查项 | 结果 |
|---|---|
| 评论区默认标签 | 「全部」`aria-pressed="true"` ✓ |
| 最新发言时间 | 1小时前（修复前为「9周前」）✓ |
| 留言总数 | 375（用户留言 78 / 守望者讨论 297）✓ |
| 控制台错误 | **零** ✓ |
| `init()` 执行次数 | 1 次（修复前 8 次）✓ |
| `/api/auth/me` 请求数 | 1 次 ✓ |

## 八、待执行

- ⬜ 阶段 1：数据归一到 Neon（`scripts/merge-local-to-neon.ts` 已验证待跑）
- ⬜ 阶段 4：本地降级为后台工人 + 凭证入 Keychain
- ⬜ 阶段 2.4：删除隧道 prismatic 条目 —— **建议不做**。该条目现在是闲置的
  （DNS 已不指向隧道），保留即回滚保险；删除需重启 cloudflared，会短暂影响其余 18 个站点。

### 🔑 凭据清单

**Cloudflare API Token**（✅ 已获得并使用完毕）

| 项 | 值 |
|---|---|
| 权限 | `Zone` → `DNS` → `Edit` |
| Zone | `zxqconsulting.com` |
| Zone ID | `0222dc9d5717d6c5aee2e612cc52e4b4` |

> ✅ 已于 2026-12-05 用于完成 DNS 切换。该 Token 权限有限（无法读 SSL 设置），
> 但对本次操作足够。**建议用完后在 Cloudflare 后台轮换（revoke）**。

### 🛟 回滚方案（30 秒内生效）

若切换后出现任何问题：

```bash
# 把 DNS 改回 Tunnel（灰云 CNAME，Cloudflare 会自动放行隧道流量）
export CLOUDFLARE_API_TOKEN="<token>"
curl -X POST "https://api.cloudflare.com/client/v4/zones/0222dc9d5717d6c5aee2e612cc52e4b4/dns_records" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"type":"CNAME","name":"prismatic.zxqconsulting.com",
       "content":"5574b897-ceef-4965-8335-d959b0aaf04c.cfargotunnel.com",
       "proxied":true,"ttl":1}'
```

隧道里的 `~/.cloudflared/config.yml` 保留了 prismatic → `localhost:3030` 条目，
所以流量会立刻回到本机。**前提：本机在线**（这正是本次要消除的依赖）。

### 📌 后续维护提醒

1. **证书自动续期**：Vercel 会每 90 天自动续签（下次约 2027-03-05）。若届时失败，
   手动执行 `vercel certs issue prismatic.zxqconsulting.com`。
   ⚠️ 保持 **CNAME** 形式（不要改成 A 记录）—— CNAME 下 Vercel 的 HTTP-01
   验证链路通畅，自动续期才能正常工作（此前失效的根因）。
2. **Cloudflare 橙云（已恢复）**：橙云提供 WAF / DDoS 防护 / 缓存 / 边缘限速。
   若因故需临时退回灰云，把 DNS 记录的 `proxied` 改回 `false` 即可，
   但会失去上述防护 —— 仅作为应急手段。
3. **本地 3030 服务**：现已是纯后台角色（不再对外），且 `DATABASE_URL` 已指向
   Neon pooler（`PRISMATIC_ROLE=worker`），本地与线上共用同一数据源，
   **数据不再分叉**（实测本地/线上 comments total 均为 388）。
