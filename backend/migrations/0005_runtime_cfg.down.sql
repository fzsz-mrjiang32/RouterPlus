-- 0005 的回滚：删除运行期配置表（设置会回到 rp.toml 默认值）。
DROP TABLE IF EXISTS runtime_cfg;
