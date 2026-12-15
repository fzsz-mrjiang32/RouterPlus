#!/usr/bin/env bash
# 五进程端到端冒烟：模拟上游 + bootstrap 拉起全部进程，验证
# 登录鉴权 / 反向代理 / 规则拦截 / WAF / 一键封禁 / 段封禁 / 解封 / 统计 / 静态资源
#
# 用法：rust/scripts/e2e.sh [debug|release]
set -euo pipefail

# 冒烟只访问本机/本机网卡地址：显式绕过环境里可能存在的 HTTP 代理
# （否则 curl 会把请求交给代理，封禁断言看到的就不是引擎的真实行为）。
export no_proxy='*' NO_PROXY='*'

PROFILE="${1:-debug}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
RUST_DIR="$ROOT/rust"
BIN_DIR="$RUST_DIR/target/$PROFILE"
[ -x "$BIN_DIR/rp-bootstrap" ] || { echo "找不到 $BIN_DIR/rp-bootstrap，先 cargo build"; exit 1; }

WORK="$(mktemp -d /tmp/rp-e2e.XXXXXX)"
ENGINE_PORT=28080
TLS_PORT=28443
ADMIN_PORT=29090
PANEL_PORT=28081
STATIC_PORT=28083
UPSTREAM_PORT=28090
ETH_IP="$(ip -4 addr show scope global | awk '/inet /{split($2,a,"/"); print a[1]; exit}')"

cleanup() {
  if [ -f "$WORK/run/bootstrap.pid" ]; then
    kill -TERM "$(cat "$WORK/run/bootstrap.pid")" 2>/dev/null || true
  fi
  [ -n "${UPSTREAM_PID:-}" ] && kill "$UPSTREAM_PID" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

cat > "$WORK/rp.json" <<JSON
{
  "data_dir": "$WORK/data",
  "run_dir": "$WORK/run",
  "log_level": "info",
  "engine": { "listen": "0.0.0.0:$ENGINE_PORT", "https_listen": "0.0.0.0:$TLS_PORT", "admin_listen": "127.0.0.1:$ADMIN_PORT", "traffic_log_sample_rate": 1, "max_connections": 1024, "max_connections_per_ip": 64 },
  "panel": { "listen": "127.0.0.1:$PANEL_PORT", "admin_password": "e2e-pass", "static_upstream": "http://127.0.0.1:$STATIC_PORT" },
  "static_service": { "listen": "127.0.0.1:$STATIC_PORT", "root": "$ROOT/packages/web/dist" },
  "ban": { "kernel_enabled": false }
}
JSON

cat > "$WORK/upstream.py" <<'PY'
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import sys
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith('/ok'):
            b = b'hello-upstream'
            self.send_response(200); self.send_header('content-type','text/plain')
            self.send_header('content-length', str(len(b))); self.end_headers(); self.wfile.write(b)
        else:
            self.send_response(404); self.end_headers(); self.wfile.write(b'not found')
    def log_message(self, *a): pass
ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
PY
python3 "$WORK/upstream.py" "$UPSTREAM_PORT" >/dev/null 2>&1 &
UPSTREAM_PID=$!

cd "$RUST_DIR"
RP_CONFIG="$WORK/rp.json" "$BIN_DIR/rp-bootstrap" run > "$WORK/bootstrap.log" 2>&1 &
BOOTSTRAP_PID=$!

ENG="http://127.0.0.1:$ENGINE_PORT"
P="http://127.0.0.1:$ENGINE_PORT/_console"
for _ in $(seq 1 60); do
  curl -sf "$P/api/health" >/dev/null 2>&1 && break
  sleep 0.25
done
curl -sf "$P/api/health" >/dev/null || { echo "面板未就绪"; tail -30 "$WORK/bootstrap.log"; exit 1; }
for _ in $(seq 1 40); do
  curl -sf "$P/" >/dev/null 2>&1 && break
  sleep 0.25
done
curl -sf "$P/" >/dev/null || { echo "静态服务未就绪"; tail -30 "$WORK/bootstrap.log"; exit 1; }
echo "✓ 五进程已就绪"

fail() { echo "✗ $1"; tail -30 "$WORK/bootstrap.log"; exit 1; }
expect_code() { # url expected_code [curl args...]
  local url="$1" want="$2"; shift 2
  local got
  got="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$@" "$url" || true)"
  [ "$got" = "$want" ] || fail "$url 期望 $want 实得 $got"
}
jget() { python3 -c "import json,sys; d=json.load(sys.stdin); print(eval(sys.argv[1], {'d': d}))" "$1"; }

# 架构断言：控制台（面板 API/登录/GraphQL）与静态资源统一经引擎 /_console 前缀代理
expect_code "$ENG/_console" 302
expect_code "$ENG/health" 200
expect_code "$ENG/api/health" 200
expect_code "$P/" 200
expect_code "$ENG/_console/assets/__missing.js" 404
echo "✓ 引擎统一入口（/_console 反代面板与静态、健康检查）"


# 鉴权
expect_code "$P/api/bans" 401
TOKEN="$(curl -s -X POST "$P/api/auth/login" -H 'content-type: application/json' \
  -d '{"username":"admin","password":"e2e-pass"}' | jget "d['token']")"
[ -n "$TOKEN" ] || fail "登录失败"
AUTH="Authorization: Bearer $TOKEN"
J='content-type: application/json'
# 控制台兼容登录：cookie + signKey（前端不改代码即可切换）
curl -s -c "$WORK/cookies" -X POST "$P/auth/login" -H "$J" \
  -d '{"username":"admin","password":"e2e-pass"}' > "$WORK/login.json"
sign_key="$(jget "d.get('signKey','')" < "$WORK/login.json")"
[ -n "$sign_key" ] || fail "控制台兼容登录失败：$(cat "$WORK/login.json")"
expect_code "$P/auth/me" 200 -b "$WORK/cookies"
echo "✓ 登录与鉴权（含控制台 cookie 兼容）"

# 站点 + 代理
curl -s -X POST "$P/api/sites" -H "$AUTH" -H "$J" \
  -d "{\"name\":\"demo\",\"targetScheme\":\"http\",\"targetHost\":\"127.0.0.1\",\"targetPort\":$UPSTREAM_PORT,\"serverNames\":\"test.local\"}" >/dev/null
sleep 0.4
body="$(curl -s --max-time 5 -H 'Host: test.local' "http://127.0.0.1:$ENGINE_PORT/ok")"
[ "$body" = "hello-upstream" ] || fail "代理返回异常：$body"
expect_code "http://127.0.0.1:$ENGINE_PORT/nope" 404 -H 'Host: test.local'
expect_code "http://127.0.0.1:$ENGINE_PORT/ok" 404 -H 'Host: unknown.local'
echo "✓ 反向代理与站点匹配"

# TLS 终止：面板签发自签证书 → 事件热加载到引擎（不重启）→ HTTPS 代理
curl -s -X POST "$P/api/certs" -H "$AUTH" -H "$J" \
  -d '{"domain":"test.local","altNames":["www.test.local"],"days":7}' >/dev/null
sleep 0.5
certs="$(curl -s "$P/api/certs" -H "$AUTH" | jget "len(d['items'])")"
[ "$certs" = "1" ] || fail "证书未落库（items=$certs）"
tls_body="$(curl -sk --max-time 5 --resolve "test.local:$TLS_PORT:127.0.0.1" "https://test.local:$TLS_PORT/ok")"
[ "$tls_body" = "hello-upstream" ] || fail "HTTPS 代理返回异常：$tls_body"
expect_code "https://test.local:$TLS_PORT/ok" 404 -k --resolve "test.local:$TLS_PORT:127.0.0.1" -H 'Host: unknown.local'
echo "✓ TLS 终止（自签证书热加载 + HTTPS 反代）"

# 规则拦截 + WAF
curl -s -X POST "$P/api/rules" -H "$AUTH" -H "$J" -d '{"name":"block-admin","matchPath":"/admin","action":"block"}' >/dev/null
curl -s -X POST "$P/api/waf" -H "$AUTH" -H "$J" -d '{"name":"dotenv","kind":"path","pattern":".env","action":"block"}' >/dev/null
sleep 0.4
expect_code "http://127.0.0.1:$ENGINE_PORT/admin/x" 403 -H 'Host: test.local'
expect_code "http://127.0.0.1:$ENGINE_PORT/.env" 403 -H 'Host: test.local'
echo "✓ 规则拦截与 WAF"

# 一键封禁（status403 便于断言）→ 命中后连接层直接 403
curl -s -X POST "$P/api/bans" -H "$AUTH" -H "$J" \
  -d "{\"target\":\"$ETH_IP\",\"reason\":\"e2e\",\"ttl_secs\":120,\"method\":\"status403\"}" >/dev/null
sleep 0.4
expect_code "http://$ETH_IP:$ENGINE_PORT/ok" 403 -H 'Host: test.local'
# 环回永远放行
expect_code "http://127.0.0.1:$ENGINE_PORT/ok" 200 -H 'Host: test.local'
# drop 方式：连接被直接关闭（不回复任何字节）。
# 断言以引擎侧 dropCount 增长为准，并额外确认客户端拿不到 200——
# 沙箱/CI 里到本机网卡的连接可能被透明代理接管，此时 curl 会收到 502 而不是空响应。
drops0="$(curl -s "http://127.0.0.1:$ADMIN_PORT/bans" | jget "d['dropCount']")"
curl -s -X POST "$P/api/bans" -H "$AUTH" -H "$J" \
  -d "{\"target\":\"$ETH_IP\",\"reason\":\"e2e drop\",\"ttl_secs\":120}" >/dev/null
sleep 0.4
drop_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 -H 'Host: test.local' "http://$ETH_IP:$ENGINE_PORT/ok" || true)"
drops1="$(curl -s "http://127.0.0.1:$ADMIN_PORT/bans" | jget "d['dropCount']")"
[ "$drops1" -gt "$drops0" ] || fail "drop 封禁未生效（引擎 dropCount 未增长：$drops0 → $drops1）"
[ "$drop_code" != "200" ] || fail "drop 封禁未生效（仍返回 200）"
echo "✓ 一键封禁（status403 / drop）"

# 段封禁 + 查询 + 解封（先清掉单 IP 的 drop 封禁，避免盖住段封禁的 403 断言）
curl -s -X DELETE "$P/api/bans?target=$ETH_IP" -H "$AUTH" >/dev/null
curl -s -X POST "$P/api/bans" -H "$AUTH" -H "$J" \
  -d "{\"target\":\"$ETH_IP\",\"prefix\":24,\"reason\":\"e2e 段封禁\",\"method\":\"status403\"}" >/dev/null
sleep 0.4
seg="$(echo "$ETH_IP" | awk -F. '{print $1"."$2"."$3".99"}')"
banned="$(curl -s "$P/api/bans/check?ip=$seg" -H "$AUTH" | jget "d['result']['banned']")"
[ "$banned" = "True" ] || fail "段封禁未覆盖 $seg"
expect_code "http://$ETH_IP:$ENGINE_PORT/ok" 403 -H 'Host: test.local'
curl -s -X DELETE "$P/api/bans?target=$(python3 -c "import urllib.parse,sys; print(urllib.parse.quote(sys.argv[1]))" "$(echo "$ETH_IP" | awk -F. '{print $1"."$2"."$3".0"}')/24")" -H "$AUTH" >/dev/null || true
curl -s -X DELETE "$P/api/bans?target=$ETH_IP" -H "$AUTH" >/dev/null
sleep 0.4
expect_code "http://$ETH_IP:$ENGINE_PORT/ok" 200 -H 'Host: test.local'
echo "✓ 段封禁 / 查询 / 解封"

# 统计与指标（engine 每 5 秒把分钟聚合 flush 给 sqlite）
sleep 5.5
stats="$(curl -s "$P/api/stats/overview?minutes=10" -H "$AUTH")"
reqs="$(echo "$stats" | jget "d['traffic']['totals']['requests']")"
p95="$(echo "$stats" | jget "d['engine']['metrics']['latency']['p95Ms']")"
[ "$reqs" -ge 5 ] || fail "流量统计未落库（requests=$reqs）"
[ "$p95" -ge 0 ] || fail "延迟指标缺失"
echo "✓ 流量统计（requests=$reqs, p95=${p95}ms）"

# 逐请求明细：引擎全量采样 → 定期写 sqlite → 面板按 IP/关键字筛选
logs="$(curl -s "$P/api/stats/logs?minutes=10&limit=10" -H "$AUTH")"
log_total="$(echo "$logs" | jget "d['total']")"
[ "$log_total" -ge 1 ] || fail "流量明细未落库（total=$log_total）"
log_ip="$(echo "$logs" | jget "d['items'][0]['ip']")"
[ -n "$log_ip" ] || fail "明细缺少客户端 IP"
by_ip="$(curl -s "$P/api/stats/logs?minutes=10&ip=$log_ip" -H "$AUTH" | jget "d['total']")"
[ "$by_ip" -ge 1 ] || fail "按 IP 筛选明细失败（total=$by_ip）"
echo "✓ 流量明细落库与筛选（total=$log_total）"

# GraphQL 兼容层：现有控制台协议直接打到 Rust 面板
gql="$(curl -s "$P/graphql" -b "$WORK/cookies" -H "$J" -d '{"query":"query ConsoleSmoke { sites { id name targetHost } rules { id name action } bannedIps { ip target hits } }"}')"
gql_sites="$(echo "$gql" | jget "len(d['data']['sites'])")"
[ "$gql_sites" -ge 1 ] || fail "GraphQL 站点查询失败：$gql"
gql_bans="$(echo "$gql" | jget "len(d['data']['bannedIps'])")"
[ "$gql_bans" -ge 0 ] || fail "GraphQL 封禁查询失败：$gql"
echo "✓ GraphQL 兼容层（sites / rules / bannedIps=$gql_bans）"

# b2：外部集成真实化 —— 版本/系统信息/数据库占用/WAF 预设
sysinfo="$(curl -s "$P/graphql" -b "$WORK/cookies" -H "$J" -d '{"query":"query SysInfo { versionInfo { current currentCode } resourceUsage { cpuPercent memTotalMb platform } databaseSizes { totalBytes rows { name rows } } wafPresets { key name ruleCount } }"}')"
sys_ver="$(echo "$sysinfo" | jget "d['data']['versionInfo']['current']")"
[ -n "$sys_ver" ] || fail "versionInfo 未返回版本号：$sysinfo"
sys_presets="$(echo "$sysinfo" | jget "len(d['data']['wafPresets'])")"
[ "$sys_presets" -ge 3 ] || fail "WAF 预设为空：$sysinfo"
echo "✓ 系统信息真实化（version=$sys_ver / presets=$sys_presets）"

# b2：配置导出信封（exportConfig 返回可解密的 base64 信封）
envelope="$(curl -s "$P/graphql" -b "$WORK/cookies" -H "$J" -d '{"query":"query Exp($p: String!) { exportConfig(passphrase: $p) }","variables":{"p":"e2e-pass"}}' | jget "d['data']['exportConfig']")"
[ ${#envelope} -gt 100 ] || fail "配置导出信封为空：$envelope"
# 信封是可解析的 base64 JSON（开头为 eyJ = {"）
env_head="$(printf '%s' "$envelope" | head -c 4)"
[ "$env_head" = "eyJm" ] || [ "$env_head" = "eyJ2" ] || fail "导出信封格式异常：$env_head"
echo "✓ 配置导出信封（${#envelope} 字节，可解密）"

# CDN 响应缓存：站点开启 cacheEnabled → 首次回源、第二次命中；GraphQL 统计/规则/清除走真实引擎
curl -s -X POST "$P/api/sites" -H "$AUTH" -H "$J" \
  -d "{\"name\":\"cdn\",\"serverNames\":\"cdn.local\",\"targetScheme\":\"http\",\"targetHost\":\"127.0.0.1\",\"targetPort\":$UPSTREAM_PORT,\"cacheEnabled\":true,\"cacheTtl\":60}" >/dev/null
sleep 0.4
xcache() {
  curl -s -D - -o /dev/null --max-time 5 "$@" | tr -d '\r' | awk 'tolower($1)=="x-cache:"{print $2}'
}
h1="$(xcache -H 'Host: cdn.local' "http://127.0.0.1:$ENGINE_PORT/ok")"
[ -z "$h1" ] || fail "首次请求不应命中缓存（x-cache=$h1）"
h2="$(xcache -H 'Host: cdn.local' "http://127.0.0.1:$ENGINE_PORT/ok")"
[ "$h2" = "HIT" ] || fail "第二次请求应命中缓存（x-cache=$h2）"
h3="$(xcache -H 'Host: cdn.local' -H 'Authorization: Bearer e2e' "http://127.0.0.1:$ENGINE_PORT/ok")"
[ -z "$h3" ] || fail "带凭证请求不应命中缓存（x-cache=$h3）"
cdn="$(curl -s "$P/graphql" -b "$WORK/cookies" -H "$J" -d '{"query":"query Cdn { cdnStats { hits misses currentEntries currentBytes } cacheRules { id } }"}')"
cdn_hits="$(echo "$cdn" | jget "d['data']['cdnStats']['hits']")"
[ "$cdn_hits" -ge 1 ] || fail "cdnStats 未反映引擎命中：$cdn"
rule="$(curl -s "$P/graphql" -b "$WORK/cookies" -H "$J" -d '{"query":"mutation($input: CacheRuleInput!) { saveCacheRule(input: $input) { id pathPrefix ttlSeconds enabled } }","variables":{"input":{"siteId":"","pathPrefix":"/api","ttlSeconds":30,"queryMode":"ignore","enabled":true,"priority":1}}}')"
rule_id="$(echo "$rule" | jget "d['data']['saveCacheRule'][0]['id']")"
[ -n "$rule_id" ] || fail "保存缓存规则失败：$rule"
rule_ttl="$(echo "$rule" | jget "d['data']['saveCacheRule'][0]['ttlSeconds']")"
[ "$rule_ttl" = "30" ] || fail "缓存规则字段未正确保存：$rule"
purged="$(curl -s "$P/graphql" -b "$WORK/cookies" -H "$J" -d '{"query":"mutation { purgeCache(url: \"/ok\") }"}' | jget "d['data']['purgeCache']")"
[ "$purged" -ge 1 ] || fail "清除缓存失败（removed=$purged）"
h4="$(xcache -H 'Host: cdn.local' "http://127.0.0.1:$ENGINE_PORT/ok")"
[ -z "$h4" ] || fail "清除后应重新回源（x-cache=$h4）"
echo "✓ CDN 响应缓存（命中 / 凭证绕过 / GraphQL 统计与清除）"

# 静态资源（经引擎反代静态服务 + ETag 304）
expect_code "$P/" 200
ET="$(curl -s -D - -o /dev/null "$P/" | grep -i '^etag:' | tr -d '\r' | cut -d' ' -f2)"
expect_code "$P/" 304 -H "If-None-Match: $ET"
echo "✓ 静态资源服务与 ETag 304"

# 进程守护：杀掉 engine 应被 bootstrap 拉起
kill -9 "$(cat "$WORK/run/engine.pid")"
sleep 2
curl -sf "http://127.0.0.1:$ADMIN_PORT/health" >/dev/null || fail "engine 未被自动拉起"
echo "✓ 子进程崩溃自动重启"

echo "全部通过"
