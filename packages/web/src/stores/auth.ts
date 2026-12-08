import { defineStore } from 'pinia';
import { ref } from 'vue';
import { loginRequest, logoutRequest, meRequest, setSessionHooks } from '../api';
import { withBase } from '../base';

/** sessionStorage 中存放签名密钥的键名（仅当前标签页可见） */
const SIGN_KEY_STORAGE_KEY = 'cloudctl_signKey';

/**
 * 读取持久化的签名密钥。
 *
 * 隐私模式或被策略禁用存储时 sessionStorage 可能直接抛异常，
 * 此时降级为「没有密钥」，由 check() 的结果决定是否需要重新登录。
 */
function readStoredSignKey(): string | null {
  try {
    return sessionStorage.getItem(SIGN_KEY_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * 写入 / 清除持久化的签名密钥。
 *
 * @param key 传字符串写入；传 null 表示清除（登出、401、探测失败）。
 */
function writeStoredSignKey(key: string | null): void {
  try {
    if (key === null) {
      sessionStorage.removeItem(SIGN_KEY_STORAGE_KEY);
      return;
    }
    sessionStorage.setItem(SIGN_KEY_STORAGE_KEY, key);
  } catch {
    /* 存储不可用时只保留内存态，功能不中断 */
  }
}

/**
 * 登录态 + HMAC 签名密钥。
 *
 * signKey 持久化在 sessionStorage（键名 cloudctl_signKey），理由：
 * - 同一标签页 F5 刷新后仍能复用，不必每次刷新都重新登录；
 * - 关闭标签页即随会话销毁，暴露窗口比 localStorage 的长期留存更小；
 * - 依旧保持后端「一次会话一把密钥」的语义：密钥只是本地缓存，
 *   服务端会话失效后本地密钥会被 check() / 401 处理清掉。
 *
 * 登录态仍然由 check() 说了算：页面加载时请求 /auth/me，
 * 有效则保持登录态，无效则清掉残留密钥并跳登录页。
 */
export const useAuthStore = defineStore('auth', () => {
  const authed = ref(false);
  const checked = ref(false);
  const loading = ref(false);
  // 刷新后先用本地残留的 key 兜底；真实有效性交给 check() 判定
  const signKey = ref<string | null>(readStoredSignKey());

  /** 唯一写入口：内存态与 sessionStorage 始终同步 */
  function setSignKey(next: string | null): void {
    signKey.value = next;
    writeStoredSignKey(next);
  }

  /** 清空登录态与本地密钥（是否跳转、是否标记 checked 由调用方决定） */
  function clearSession(): void {
    authed.value = false;
    setSignKey(null);
  }

  // 把密钥提供给 api 层；401 时清状态并回登录页
  setSessionHooks({
    getSignKey: () => signKey.value,
    onUnauthorized: () => {
      clearSession();
      // 登录页同样挂在控制台前缀下（如 /_console/login），
      // 直接写死 /login 会跳到根路径 404 或落到别的服务上，必须走 withBase。
      const loginPath = withBase('/login');
      if (!location.pathname.startsWith(loginPath)) location.href = loginPath;
    },
  });

  /**
   * 启动时探测 cookie 是否仍然有效（/auth/me）。
   *
   * @returns 是否仍处于登录态。
   */
  async function check(): Promise<boolean> {
    const ok = await meRequest();
    authed.value = ok;
    checked.value = true;
    // 探测失败说明本地密钥已随服务端会话失效，一并清除避免带废密钥发请求
    if (!ok) setSignKey(null);
    return ok;
  }

  /**
   * 登录成功后持久化新的签名密钥。
   *
   * @param password 控制台访问密码。
   */
  async function login(password: string): Promise<void> {
    loading.value = true;
    try {
      const res = await loginRequest(password);
      setSignKey(res.signKey);
      authed.value = true;
      checked.value = true;
    } finally {
      loading.value = false;
    }
  }

  /** 登出：先带当前密钥撤销服务端会话，再清本地痕迹 */
  async function logout(): Promise<void> {
    await logoutRequest();
    clearSession();
    checked.value = true;
  }

  return { authed, checked, loading, signKey, check, login, logout };
});
