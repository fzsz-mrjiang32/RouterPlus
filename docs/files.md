# 托管文件

- 根目录：`<data_dir>/files`（不存在时自动创建）。
- 界面：侧栏「文件」；面包屑导航，支持新建目录、上传、下载、删除。
- 上限：单文件 10 MiB；只允许普通文件，符号链接只展示不跟随、不可下载。
- 路径规则：相对路径，逐段校验；拒绝 `..`、`.`、绝对路径、反斜杠、控制字符与空段。
- 上传不覆盖同名文件（409/422），需要先删除。
- 删除目录要求目录为空。

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/files?path=` | 列目录 |
| POST | `/api/files` | 新建目录 `{path}` |
| PUT | `/api/files/content?path=dir&name=file` | 原始字节上传 |
| GET | `/api/files/content?path=` | 下载 |
| DELETE | `/api/files?path=` | 删除文件或空目录 |

## 安全边界

- `O_NOFOLLOW` 打开文件；列目录遇到 symlink 只标记、不跟随；
- 所有路径先经过 `files::safe_rel`，再从根目录逐段解析；
- 写操作需要 admin 角色（viewer 只读）。

Pages（按目录托管成站点）尚未实现，设计见 `docs/adr/0005-files-and-pages.md`。
