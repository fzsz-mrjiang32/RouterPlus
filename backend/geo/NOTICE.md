# 第三方地理数据声明（NOTICE）

本目录随 RouterPlus 分发的两个 MMDB 文件来自 **DB-IP.com**，未做任何修改。

| 文件 | 来源 | 版本 | 记录数 |
| --- | --- | --- | --- |
| `dbip-country-lite.mmdb` | IP to Country Lite（MMDB） | 2026-12 | 711,243 |
| `dbip-asn-lite.mmdb` | IP to ASN Lite（MMDB） | 2026-12 | 489,858 |

下载地址（需同意许可条款后获取）：

- <https://db-ip.com/db/download/ip-to-country-lite>
- <https://db-ip.com/db/download/ip-to-asn-lite>

## 许可

两个数据库均按 **Creative Commons Attribution 4.0 International（CC BY 4.0）** 授权，
许可全文见同目录 `LICENSE-CC-BY-4.0.txt`。

## 署名要求（必须保留）

DB-IP 要求在使用或展示这些数据结果的页面上给出回链：

```html
<a href='https://db-ip.com'>IP Geolocation by DB-IP</a>
```

RouterPlus 控制台的流量页（展示国家 / ASN 的地方）已内置该署名。

## 校验

分发时的校验值（与 DB-IP 官方下载页公布的一致）：

| 文件 | MD5 | SHA1 |
| --- | --- | --- |
| `dbip-country-lite.mmdb` | `7e1ded689363cdb717d68a6fa678accb` | `4b021e5c70e810a04ef3eee0eafe85b4b232dd9c` |
| `dbip-asn-lite.mmdb` | `983d8fd3a2f05b0fb691fd7a08c5426a` | `3676b2c5b9f79112809a7338ad95c38186782224` |

## 更新

Lite 库每月更新一次。更新时重新下载、校验、覆盖本目录的两个文件即可，无需改动代码。
不想要随包数据时，把 `rp.toml` 里的 `geoip_db` / `geoip_asn_db` 置空（或删掉本目录），
RouterPlus 会把地理信息一律当作 `unknown` 并放行。
