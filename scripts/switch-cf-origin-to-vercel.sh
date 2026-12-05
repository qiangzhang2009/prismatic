#!/usr/bin/env bash
#
# Prismatic — 把 Cloudflare 源站从 Tunnel 切到 Vercel
#
# ── 前置条件 ───────────────────────────────────────────────────────────────────
# 1. 环境变量 CLOUDFLARE_API_TOKEN 已设置（Zone:DNS:Edit 权限）
# 2. 环境变量 CLOUDFLARE_ZONE_ID 已设置（zxqconsulting.com 的 zone id）
# 3. 域名 prismatic.zxqconsulting.com 已绑定到 Vercel 项目 prismatic-app ✓
#
# ── 安全设计 ───────────────────────────────────────────────────────────────────
# · 只改动 prismatic 这**一条** DNS 记录，隧道配置里的其余 15 个站点不动
# · 隧道 ingress 里的 prismatic 条目**默认不删**——Cloudflare 的 Tunnel 规则
#   优先级高于 DNS 记录，留着它可以随时一键回滚
# · 用 --commit 才真正写 DNS，默认 dry-run
#
# ── 用法 ───────────────────────────────────────────────────────────────────────
#   ./scripts/switch-cf-origin-to-vercel.sh              # dry-run，预览
#   ./scripts/switch-cf-origin-to-vercel.sh --commit     # 真正执行
#
set -euo pipefail

ZONE_ID="${CLOUDFLARE_ZONE_ID:-}"
TOKEN="${CLOUDFLARE_API_TOKEN:-}"
HOSTNAME="prismatic.zxqconsulting.com"
VERCEL_IP="76.76.21.21"
COMMIT=0
[ "${1:-}" = "--commit" ] && COMMIT=1

if [ -z "$TOKEN" ] || [ -z "$ZONE_ID" ]; then
  cat <<'EOF'
❌ 缺少凭据

需要两个环境变量：
  CLOUDFLARE_API_TOKEN   Cloudflare API Token（权限：Zone → DNS → Edit）
  CLOUDFLARE_ZONE_ID     zxqconsulting.com 的 Zone ID

获取 Zone ID：
  curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
    "https://api.cloudflare.com/client/v4/zones?name=zxqconsulting.com" | jq -r '.result[0].id'
EOF
  exit 1
fi

CF_API="https://api.cloudflare.com/client/v4/zones/${ZONE_ID}/dns_records"

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo " Cloudflare 源站切换：Tunnel → Vercel"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "  域名:   $HOSTNAME"
echo "  目标:   A → $VERCEL_IP (Vercel)"
echo "  代理:   橙云开启（保留 CDN / WAF / DDoS）"
echo "  模式:   $([ "$COMMIT" = "1" ] && echo '🔴 实际执行' || echo '🟢 dry-run')"
echo ""

# ── 1. 记录当前状态（用于回滚）───────────────────────────────────────────────
echo "▸ 当前 DNS 记录："
CURRENT=$(curl -s -H "Authorization: Bearer $TOKEN" "$CF_API?name=$HOSTNAME")
echo "$CURRENT" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if not d.get('success'):
    print('   ❌ 查询失败:', d.get('errors')); sys.exit(1)
for r in d.get('result') or []:
    print(f\"   id={r['id']} type={r['type']} content={r['content']} proxied={r['proxied']}\")
if not d.get('result'):
    print('   (无记录)')
"
echo ""

# ── 2. 写入目标记录 ───────────────────────────────────────────────────────────
if [ "$COMMIT" = "1" ]; then
  echo "▸ 删除旧记录…"
  curl -s -X DELETE -H "Authorization: Bearer $TOKEN" \
    "$CF_API?name=$HOSTNAME&type=A&type=CNAME" >/dev/null

  echo "▸ 写入 A → $VERCEL_IP …"
  RESULT=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d "{\"type\":\"A\",\"name\":\"$HOSTNAME\",\"content\":\"$VERCEL_IP\",\"proxied\":true,\"ttl\":1}" \
    "$CF_API")
  echo "$RESULT" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if d.get('success'):
    r=d['result']
    print(f\"   ✓ 写入成功: {r['name']} → {r['content']} (proxied={r['proxied']})\")
else:
    print('   ❌ 写入失败:', d.get('errors')); sys.exit(1)
"
else
  echo "▸ [dry-run] 将删除该域名现有的 A/CNAME 记录"
  echo "▸ [dry-run] 将写入: A $HOSTNAME → $VERCEL_IP (proxied=true)"
fi

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
if [ "$COMMIT" = "1" ]; then
cat <<EOF
✅ DNS 已更新。

⚠️ 重要：Cloudflare Tunnel 的 ingress 规则**优先级高于 DNS 记录**。
   若 prismatic 条目仍在 ~/.cloudflared/config.yml 中，流量仍会走本机。

   接下来二选一：
   A) 先验证 Vercel 直连是否正常，再决定是否移除 Tunnel 条目（推荐）
   B) 立即移除 Tunnel 条目（回滚方法见下）

🔄 回滚方法（30 秒内）：
   把 config.yml 中的 prismatic 条目改回原样并重启 cloudflared，
   或把 DNS 记录改回 Cloudflare Tunnel 所需的 CNAME。
EOF
else
  echo "🟢 dry-run 完成。加 --commit 执行实际切换。"
fi
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
