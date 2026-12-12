/**
 * 前端展示版本号。
 *
 * v0.10.3 修复「前后端版本不一致」：此前这里是手写常量，
 * 每次发版要人肉同步 `version.json` / 两个 `package.json` / 这个文件，
 * 漏改就出现「侧栏 v0.10.0、关于页 0.10.2」。
 *
 * 现在构建期由 vite.config.ts 从仓库根 `version.json` 注入 __APP_VERSION__，
 * 运行期再由 useAppVersion() 向后端 versionInfo 校准（OTA 后前端产物可能滞后）。
 * 这里的兜底值只在「构建期注入缺失」时生效（例如单测环境），不代表真实版本。
 */
declare const __APP_VERSION__: string | undefined;
declare const __APP_VERSION_CODE__: number | undefined;

export const APP_VERSION: string =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim()
    ? `v${__APP_VERSION__.trim().replace(/^v/i, '')}`
    : 'v0.0.0-dev';

/** 构建期注入的整型版本号：前端展示/诊断用，OTA 判据在后端按后端烘焙值比较。 */
export const APP_VERSION_CODE: number =
  typeof __APP_VERSION_CODE__ === 'number' && Number.isInteger(__APP_VERSION_CODE__)
    ? __APP_VERSION_CODE__
    : 0;
