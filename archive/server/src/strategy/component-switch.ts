/**
 * 兼容转发（v0.11.1）。
 *
 * 微信 / QQ / 钉钉 的二级功能开关码表是**客户端专属知识**
 * （来自 com.boeyu.launcher.manage.control.ComSwitch 逆向），
 * 已迁到 plugins/boeyu/component-switch.ts。
 *
 * 这里保留同名导出，避免策略模块大面积改 import；新代码请直接从插件目录引入。
 */
export * from '../plugins/boeyu/component-switch';
