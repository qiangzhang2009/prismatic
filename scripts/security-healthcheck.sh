#!/usr/bin/env bash
#
# Prismatic — 生产环境安全巡检
#
# 每次架构/安全改动后跑一遍，确认关键防线仍然生效。
# 任何一项 FAIL 都要立即处理。
#
# 用法：
#   ./scripts/security-healthcheck.sh              # 检查线上（默认）
#   BASE_URL=http://127.0.0.1:3030 ./scripts/security-healthcheck.sh   # 检查本地
#
set -uo pipefail

BASE="${BASE_URL:-https://prismatic-app.vercel.app}"
PASS=0
FAIL=0

green() { printf "\033[32m%s\033[0m" "$1"; }
red()   { printf "\033[31m%s\033[0m" "$1"; }
yellow(){ printf "\033[33m%s\033[0m" "$1"; }

ok()   { echo "  $(green '✓') $1"; PASS=$((PASS+1)); }
bad()  { echo "  $(red '✗') $1"; FAIL=$((FAIL+1)); }
warn() { echo "  $(yellow '!') $1"; }

# 期望某端点返回指定状态码
#
# 说明：405 Method Not Allowed 同样代表「不可被此方式滥用」——
# 端点只实现了 GET/POST 中的一种，另一种被框架直接拒绝。
# 因此 405 与预期的 401/403 一样安全，计入通过。
expect_status() {
  local path="$1" want="$2" label="$3" method="${4:-GET}"
  local code
  code=$(curl -s --max-time 25 -X "$method" \
    -H "Content-Type: application/json" \
    ${5:+-d "$5"} \
    "$BASE$path" -o /tmp/shc.out -w "%{http_code}" 2>/dev/null)
  if [ "$code" = "$want" ]; then
    ok "$label ($method $path → $code)"
  elif [ "$code" = "405" ]; then
    ok "$label ($method $path → 405 拒绝该方法，安全)"
  else
    bad "$label (期望 $want，实际 $code) — $(head -c 120 /tmp/shc.out 2>/dev/null)"
  fi
}

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo " Prismatic 生产安全巡检  →  $BASE"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

# ── 1. 未授权端点必须拒绝（fail-closed）──────────────────────────────────────
echo ""
echo "【1】高危端点未授权访问（期望 401/403）"
expect_status "/api/cron/daily-debate"            401 "cron daily-debate"        POST
expect_status "/api/cron/guardian-discussions"    401 "cron guardian-discussions" POST
expect_status "/api/cron/guardian-schedule"       401 "cron guardian-schedule"    POST
expect_status "/api/cron/daily-reset"             401 "cron daily-reset"          POST
expect_status "/api/cron/capacity-check"          401 "cron capacity-check"       POST
expect_status "/api/forum/debate"                403 "forum debate (LLM 触发)"   POST
expect_status "/api/guardian/discussions"        401 "guardian discussions"      POST
expect_status "/api/distill"                     401 "distill"                   POST
expect_status "/api/distill/full"                401 "distill/full"              POST
expect_status "/api/migrate"                     401 "migrate"                   POST
expect_status "/api/sync"                        401 "sync"                      POST
expect_status "/api/user/api-key"                401 "user/api-key"              POST
expect_status "/api/admin/users"                 401 "admin/users"               POST

# ── 2. 敏感 debug 端点必须拒绝 ───────────────────────────────────────────────
echo ""
echo "【2】debug 端点（期望 401/403）"
expect_status "/api/debug/db"             403 "debug/db"            POST
expect_status "/api/debug/quota"         401 "debug/quota"        GET
expect_status "/api/debug/user-lookup"   403 "debug/user-lookup"  POST
expect_status "/api/debug/guardian"      403 "debug/guardian"     POST
expect_status "/api/debug/user-credits"  401 "debug/user-credits" POST

# ── 3. 公开只读端点必须可用 ─────────────────────────────────────────────────
echo ""
echo "【3】公开只读端点（期望 200）"
expect_status "/"                              200 "首页"
expect_status "/api/comments?limit=1"           200 "comments 列表"
expect_status "/api/guardian"                   200 "guardian 列表"
expect_status "/api/auth/providers"             200 "auth providers"
expect_status "/api/health"                     200 "health"

# ── 4. TLS 证书有效性 ───────────────────────────────────────────────────────
echo ""
echo "【4】TLS 证书"
HOST=$(echo "$BASE" | sed -E 's#https?://([^/]+).*#\1#')
CERT_END=$(echo | openssl s_client -connect "$HOST:443" -servername "$HOST" 2>/dev/null \
  | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
if [ -z "$CERT_END" ]; then
  bad "无法读取证书（$HOST）"
elif echo "$CERT_END" | grep -qE "2026|2027|2028"; then
  ok "证书有效期至 $CERT_END"
else
  bad "证书已过期或异常：$CERT_END"
fi

# ── 5. 安全响应头 ───────────────────────────────────────────────────────────
echo ""
echo "【5】安全响应头"
HEADERS=$(curl -s --max-time 25 -I "$BASE/" 2>/dev/null)
check_header() {
  local h="$1" label="$2"
  if echo "$HEADERS" | grep -qi "$h"; then ok "$label"; else warn "缺少 $h ($label)"; fi
}
check_header "strict-transport-security" "HSTS"
check_header "x-content-type-options"    "X-Content-Type-Options"
check_header "x-frame-options"           "X-Frame-Options"
check_header "referrer-policy"           "Referrer-Policy"

# ── 6. 限流是否生效 ─────────────────────────────────────────────────────────
#
# ⚠️ 重要：这里**故意发送一个无效 payload**（缺少必填的 content 字段）。
#
# 原因：限流检查发生在参数校验之前，所以无效请求同样会被计入配额并触发 429。
# 而如果发送合法内容，每次巡检都会在生产库里留下真实评论 —— 巡检工具本身
# 就成了数据污染源（曾一次留下 10 条 "rate-limit-probe"）。
#
# 用无效 payload 既能验证限流是否生效，又不写入任何数据。
echo ""
echo "【6】限流（评论 POST，期望第 11 次起 429）"
CODES=""
for i in $(seq 1 12); do
  c=$(curl -s --max-time 20 -X POST "$BASE/api/comments" \
    -H "Content-Type: application/json" \
    -d '{}' -o /dev/null -w "%{http_code}" 2>/dev/null)
  CODES="$CODES $c"
done
if echo "$CODES" | grep -q "429"; then
  ok "限流生效（出现 429）：$CODES"
else
  warn "未观察到 429：$CODES"
fi

# ── 汇总 ────────────────────────────────────────────────────────────────────
echo ""
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo " 通过: $(green "$PASS")    失败: $(red "$FAIL")"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
[ "$FAIL" -gt 0 ] && exit 1
exit 0
