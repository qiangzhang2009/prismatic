#!/usr/bin/env bash
#
# Prismatic — 把 Cloudflare 源站从 Tunnel 切到 Vercel
#
# ── 最终方案（2026-12-05 实测验证）────────────────────────────────────────────
#   CNAME  prismatic.zxqconsulting.com → cname.vercel-dns.com
#   代理:  DNS only（灰云 proxied=false）
#
# ── 为什么不用「橙云 + A 记录 → 76.76.21.21」────────────────────────────────
#   Vercel 管理页会建议这样配，但橙云会让 Cloudflare 以 Full(strict) 校验源站证书，
#   而 Vercel 边缘上该域名的 Let's Encrypt 证书可能已过期（NS 指向第三方时
#   HTTP-01 验证走不通 → 自动续期失败）→ 站点返回 **526**。
#   改灰云后 DNS 直连 Vercel，浏览器直接看到 Vercel 签发的证书。
#   这与账号下其余 14 个 zxqconsulting.com 子域的配置一致，是已验证范式。
#
# ── 前置条件 ───────────────────────────────────────────────────────────────────
# 1. CLOUDFLARE_API_TOKEN 已设置（Zone → DNS → Edit 权限）
# 2. CLOUDFLARE_ZONE_ID 已设置（zxqconsulting.com 的 zone id）
# 3. 域名已绑定到 Vercel 项目 prismatic-app
#
# ── 用法 ───────────────────────────────────────────────────────────────────────
#   ./scripts/switch-cf-origin-to-vercel.sh              # dry-run，预览
#   ./scripts/switch-cf-origin-to-vercel.sh --commit     # 真正执行
#
# 执行后**必须**重新签发证书并验证：
#   vercel certs issue prismatic.zxqconsulting.com
#   echo | openssl s_client -connect 76.76.21.21:443 \
#     -servername prismatic.zxqconsulting.com 2>/dev/null | openssl x509 -noout -dates
#
set -euo pipefail

ZONE_ID="${CLOUDFLARE_ZONE_ID:-}"
TOKEN="${CLOUDFLARE_API_TOKEN:-}"
HOSTNAME="prismatic.zxqconsulting.com"
VERCEL_CNAME="cname.vercel-dns.com"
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
echo "  目标:   CNAME → $VERCEL_CNAME"
echo "  代理:   DNS only（灰云）— 避免 Cloudflare strict 校验过期源站证书"
echo "  模式:   $([ "$COMMIT" = "1" ] && echo '🔴 实际执行' || echo '🟢 dry-run')"
echo ""

# ── 1. 列出当前记录（按 id 精确删除，Cloudflare 的 name+type 删除不可靠）──────
echo "▸ 当前 DNS 记录："
CURRENT=$(curl -s -H "Authorization: Bearer $TOKEN" "$CF_API?name=$HOSTNAME")
RECORD_IDS=$(echo "$CURRENT" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if not d.get('success'):
    print('ERROR'); sys.exit(1)
ids=[]
for r in d.get('result') or []:
    print(f\"   id={r['id']} type={r['type']} content={r['content']} proxied={r['proxied']}\", file=sys.stderr)
    ids.append(r['id'])
print(' '.join(ids))
" 2>&1 >/dev/null || true)

RECORD_IDS=$(echo "$CURRENT" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if not d.get('success'):
    print(''); sys.exit(1)
for r in d.get('result') or []:
    print(f\"   id={r['id']} type={r['type']} content={r['content']} proxied={r['proxied']}\", file=sys.stderr)
print(' '.join(r['id'] for r in (d.get('result') or [])))
" 2>/tmp/cf-records.txt || true)
cat /tmp/cf-records.txt

if ! echo "$CURRENT" | python3 -c "import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get('success') else 1)"; then
  echo "   ❌ 查询失败，终止"
  exit 1
fi
echo ""

# ── 2. 写入目标记录 ───────────────────────────────────────────────────────────
if [ "$COMMIT" = "1" ]; then
  echo "▸ 按记录 id 精确删除旧记录…"
  for id in $RECORD_IDS; do
    RES=$(curl -s -X DELETE -H "Authorization: Bearer $TOKEN" "$CF_API/$id")
    OK=$(echo "$RES" | python3 -c "import json,sys; print(json.load(sys.stdin).get('success'))" 2>/dev/null)
    if [ "$OK" = "True" ]; then echo "   ✓ 已删除 $id"; else echo "   ❌ 删除 $id 失败"; exit 1; fi
  done

  echo "▸ 写入 CNAME → $VERCEL_CNAME （灰云）…"
  RESULT=$(curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d "{\"type\":\"CNAME\",\"name\":\"$HOSTNAME\",\"content\":\"$VERCEL_CNAME\",\"proxied\":false,\"ttl\":1}" \
    "$CF_API")
  echo "$RESULT" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if d.get('success'):
    r=d['result']
    print(f\"   ✓ 写入成功: {r['name']} → {r['content']} (proxied={r['proxied']}, id={r['id']})\")
else:
    print('   ❌ 写入失败:', d.get('errors')); sys.exit(1)
"
else
  echo "▸ [dry-run] 将按 id 删除该域名现有的记录"
  echo "▸ [dry-run] 将写入: CNAME $HOSTNAME → $VERCEL_CNAME (proxied=false)"
fi

echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
if [ "$COMMIT" = "1" ]; then
cat <<EOF
✅ DNS 已更新。下一步**必须**重新签发证书：

  vercel certs issue prismatic.zxqconsulting.com

然后验证证书已更新到所有边缘 IP：
  for ip in 66.33.60.129 76.76.21.21 76.76.21.93; do
    echo | openssl s_client -connect \$ip:443 -servername $HOSTNAME 2>/dev/null \\
      | openssl x509 -noout -enddate
  done

⚠️ Cloudflare Tunnel 的 ingress 规则优先级高于 DNS，但当前 DNS 已不指向隧道，
   所以隧道里的 prismatic 条目现在是**闲置的回滚保险** —— 请勿删除
   （删除需重启 cloudflared，会影响其余 18 个站点）。

🔄 回滚方法（30 秒内）：
  把 DNS 记录改回 CNAME → 5574b897-ceef-4965-8335-d959b0aaf04c.cfargotunnel.com
EOF
else
  echo "🟢 dry-run 完成。加 --commit 执行实际切换。"
fi
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
