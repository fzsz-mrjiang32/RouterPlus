# API 密钥与 `/api/v1`

给**外部系统**（例如 ygk-query 后台）用的机器接口：不用控制台的 JWT + HMAC，改用长期密钥 + 权限位。

## 1. 密钥形态

```
npk_3f9a1c0b7d5e2a4c8b6d0f1e2a3b4c5d6e7f8091
└┬┘ └────────────── 40 位 hex ──────────────┘
 └ 固定前缀
```

- 完整密钥**只在创建时返回一次**，库里只存 `sha256` 哈希和 `prefix`（`npk_` + 8 位）。
- 失效/泄露时直接吊销，不要复用。
- 可设有效期（天数），到期自动失效（`expired: true`）。

## 2. 权限位

| scope | 覆盖的接口 |
| --- | --- |
| `sessions:read` | 会话列表 / 详情 / 按令牌反查 |
| `sessions:write` | 封禁 / 解封 / 注销会话 |
| `traffic:read` | 最近流量记录（不含原文下载） |
| `policy:read` | 按用户名读策略 |
| `policy:write` | 新增 / 覆盖 / 删除策略 |

一个密钥可以同时具备多个 scope；调用时只要缺少所需 scope 就返回 `403 insufficient_scope`。

## 3. 认证方式

两种都可以，任选其一：

```http
Authorization: Bearer npk_xxx
X-API-Key: npk_xxx
```

> 注意 `/api/v1` **不走**控制台的 HMAC 签名（那是浏览器用的），也不需要 JWT。密钥本身就是凭据。

## 4. 统一响应

成功：

```json
{ "ok": true, "data": { } }
```

失败：

```json
{ "status": 401, "msg": "missing_api_key", "data": null }
```

| HTTP | msg | 含义 |
| --- | --- | --- |
| 401 | `missing_api_key` | 没带密钥 |
| 401 | `invalid_api_key` | 密钥不存在 / 已禁用 / 已过期 |
| 403 | `insufficient_scope: <scope>` | 权限不足，`data` 里有 `required` / `granted` |
| 404 | — | 会话不存在 |
| 400 | 中文提示 | 参数不合法（如策略不是 JSON 对象） |

## 5. 接口

前缀：`{控制台前缀}/api/v1`，默认 `/_console/api/v1`。

### `GET /me`

自检用。返回密钥名、前缀、权限、到期时间。

```bash
curl -H "Authorization: Bearer npk_xxx" http://127.0.0.1:8080/_console/api/v1/me
```

```json
{"ok":true,"data":{"name":"ygk-query","prefix":"npk_60c22b55","scopes":["sessions:read","policy:read","policy:write"],"expiresAt":"2027-01-08T05:17:56.370Z"}}
```

### `GET /sessions?limit=50&offset=0`

`limit` 上限 200。返回 `{ items, total }`。

`sessionView` 里**不含令牌原文**，只有 `hasAuthToken`：

```json
{
  "id": "cmx...", "userName": "zhangsan（张三）", "accountKey": "u-1001",
  "deviceKey": "AA:BB:…", "deviceId": "…", "active": true, "banned": false,
  "hasAuthToken": true, "tokenSeenAt": "2026-12-09T05:21:03.066Z",
  "lastSeenAt": "…", "createdAt": "…"
}
```

### `GET /sessions/:id` / `GET /sessions/by-token/:token`

按 ID 或按 `Authorization` 令牌反查。后者用于外部系统核对「这个 token 现在归谁」，找不到返回 `data: null`。

### `POST /sessions/:id/ban`、`/unban`、`/revoke`

```bash
curl -X POST -H "Authorization: Bearer npk_xxx" -H 'Content-Type: application/json' \
  -d '{"reason":"欠费"}' http://127.0.0.1:8080/_console/api/v1/sessions/<id>/ban
```

`ban` 会写入 IP 封禁（按站点配置的封禁范围），`revoke` 只清会话令牌、不动 IP。

### `GET /traffic?limit=50&offset=0&path=getUserStatus`

按路径关键字过滤最近的流量记录。返回字段是精简视图（`deviceIds`、`userName`、`accountKey` 等），不返回请求/响应体。

### `GET /users/:user/policy`

按用户名读策略，没有则 `data: null`。

```json
{"ok":true,"data":{"userName":"zhangsan","policy":{"switch_off":["wechat"]},"policyJson":"{\"switch_off\":[\"wechat\"]}","note":"from ygk","updatedBy":"api","updatedAt":"…"}}
```

### `PUT /users/:user/policy`

```bash
curl -X PUT -H "Authorization: Bearer npk_xxx" -H 'Content-Type: application/json' \
  -d '{"policy":{"switch_off":["1004"],"ui_off":["settings"]},"note":"from ygk"}' \
  http://127.0.0.1:8080/_console/api/v1/users/zhangsan/policy
```

- `policy` 收**对象**或 **JSON 文本**；也可以改用 `policyJson`（只收文本），方便只会拼字符串的调用方。
- 结构只校验「必须是 JSON 对象」+「≤ 64KB」，不锁字段——厂商随时会加新键。
- 覆盖写，不合并。要合并请先 GET 再 PUT。

### `DELETE /users/:user/policy`

删除该用户策略，返回 `{ userName, deleted: true }`。

## 6. 与控制台的关系

- 密钥在**设置 → API 密钥**里创建、启停、删除；创建后弹窗里那串明文关掉就再也看不到了。
- 用密钥做的策略修改，`updatedBy` 记为 `api`（控制台改是 `console`，ygk-query 联动是 `api`，因为走的就是这套接口）。
- 所有 `/api/v1` 请求都会进流量日志，`kind=api`，可在控制台按路径 `api/v1` 过滤排查。

## 7. ygk-query 联动

ygk-query 后台的「NPM 联动」就是这套接口的封装：

| 配置项 | 填什么 |
| --- | --- |
| API 地址 | `http://<你的网关>:8080/_console/api/v1`（**要带控制台前缀和 `/api/v1`**） |
| API 密钥 | 上面创建的 `npk_…`，需要 `sessions:read` + `policy:read` + `policy:write` |

保存时 ygk-query 会先调一次 `GET /me` 验证，通过才落库；验证失败会把具体原因（401/403/404）显示在弹窗里。
