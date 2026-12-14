# rpplus {{VERSION}}

- 展示版本：`{{VERSION}}` · 整型版本号：`{{VERSION_CODE}}`（OTA 按此判断新旧）
- 产物：`project.b64` / `update.sh` / `manifest.json`
- 更新源：GitHub / gh-proxy 权威域名（运行端白名单校验，无需签名密钥）
- sha256：
  - update.sh  `{{SHA_UPDATE}}`
  - project.b64 `{{SHA_PROJECT}}`
- 自检（manifest 与落盘产物一致性）：{{SELF_CHECK}}

## 部署端配置

运行端只需在「设置 → 更新源」填入权威源地址（如 GitHub raw 或 gh-proxy 镜像），
无需配置任何签名公钥。更新端会校验来源域名，并用 manifest 的 sha256 校验文件完整性。

## 更新源目录结构

```
<OTA 源根地址>/
  manifest.json
  update.sh         # 运行端拉的就是这个文件名（GitHub Release 上的实际资产名）
  project.b64
```

> v1.0.1 起运行端同时兼容 `update.sh` 与 `update-script` 两个名字
> （后者是对象存储时代的别名，WAF 对 .sh 后缀不友好才这么叫）。
> **GitHub Release 直接上传本目录的三个文件即可，不需要改名。**
> 历史上 v1.0.0 的 release 只有 `update.sh`，而当时的 deploy.sh 写死 `update-script`，
> 导致所有镜像 404、日志却只写「下载失败」——这个坑已在 deploy.sh 里修掉。

## 本次更新（{{VERSION}}）

{{NOTES}}

### 升级方式

应用内「设置 → 网络与 HTTPS → 更新源」填本 Release 目录地址后「关于 → 检查更新」；
或 `bash deploy.sh` 选镜像重装。
