// 构建时自动生成：运行进程的构建版本（由 scripts/gen-build-version.mjs 维护，勿手改）。
// 作用：/health 与版本接口上报「当前进程构建时的版本号」，OTA 后可验证旧进程是否真的重启了。
export const BUILD_VERSION = '2.0.0-b1-1';
// 整型版本号：OTA 只比较这个数字（展示版本含预发布后缀，不适合做大小比较）。
export const BUILD_VERSION_CODE = 115;
