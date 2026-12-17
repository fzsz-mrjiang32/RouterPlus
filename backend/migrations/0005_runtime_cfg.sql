-- 运行期配置快照（P1.1）：进程级参数（采集上限 / 缓存容量 / 环回放行 / 登录限速）
-- 从 rp.toml 迁到库里。`settings` 存的是界面偏好（都是 JSON 大对象），这里按字段存，
-- 每次只改动过的键，`updated_at` 能直接看出某个参数是什么时候被谁改的。
CREATE TABLE runtime_cfg (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,            -- JSON 标量（数字 / 布尔）
  updated_at INTEGER NOT NULL
);