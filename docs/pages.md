# Pages

把 `data/files` 下的一个目录挂到一个域名上，当静态站点服务。设计见 [ADR 0005](adr/0005-files-and-pages.md)。

## 1. 一条 Page 由什么组成

| 字段 | 含义 | 校验 |
| --- | --- | --- |
| `domain` | 主机名，不含协议、端口、路径 | 小写、唯一；`http://x`、`x:8080`、`x/y` 都 422 |
| `dir` | 相对 `data/files` 的目录；空 = 根目录 | 逐段校验（`..`/绝对路径/控制字符拒绝），且目录必须已存在 |
| `spa` | 找不到文件时是否回落到 `<dir>/index.html` | — |
| `enabled` | 停用后域名不再由 Pages 接手 | — |
| `siteId` | 归属站点；`null` = 全局 | 站点必须存在（不存在 → 422） |
| `ready`（只读） | 绑定目录存在且含 `index.html` | 计算字段，列表里显式返回 |

管理接口：`GET/POST /api/pages`、`GET/PUT/DELETE /api/pages/{id}`；控制台「Pages」页。
保存后整块替换快照，下一次请求即生效。

## 2. 数据面顺序

```
封禁闸门 → Under Attack → 站点/Pages 匹配 → 规则链 → Pages 静态文件
```

- Pages 命中时**不再匹配站点回源**：同一域名上既有站点又有 Page 时，Page 优先。
- 规则链照常先跑：Page 绑了站点（`siteId`）就按**该站点 + 全局**规则评估；没绑（全局）只评估全局规则。
- 封禁、Under Attack、协议升级都在 Pages 之前：Pages 不支持 Upgrade，返回 405。

## 3. 静态语义

- 只服务 `GET` / `HEAD`，其余方法 405（带 `Allow: GET, HEAD`）。
- **永远不列目录**：`/` 与 `/dir/` 只会解析成 `index.html`，没有 `index.html` 就是 404。
- `spa = true` 时，未知路径回落到 `<dir>/index.html`；`spa = false` 时未知路径直接 404。
- 路径先做一次百分号解码，再过 `files::safe_rel`：解码后的 `..`、绝对路径、空段、控制字符一律拒绝。
- 符号链接不跟随（`O_NOFOLLOW`），与托管文件同一套边界。
- 响应带 `Content-Type`（按扩展名）、`Content-Length` 与 `Cache-Control: public, max-age=0, must-revalidate`；
  边缘压缩照常按 `Accept-Encoding` 协商。
- 命中不到文件时统一返回 404，不向客户端暴露内部路径细节。
- 控制台列表每行带「打开」入口；目录不存在或没有 `index.html` 时标「未就绪」，避免看着正常其实永远 404。

## 4. 与证书的关系

Pages 不新增 TLS 逻辑：证书仍按域名存在 `certs` 表里，SNI 命中即用。为 Page 域名上传或自签一张证书即可。

## 5. 不做的事

- 不执行任何脚本（没有 Workers）；
- 不提供符号链接、不提供任意宿主路径挂载；
- 不做目录列举、在线编辑、重命名、移动。
