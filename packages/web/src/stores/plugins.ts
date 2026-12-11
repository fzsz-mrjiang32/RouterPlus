import { defineStore } from 'pinia';
import { ref } from 'vue';
import { gql } from '../api';
import type { PluginInfo } from '../types';

/**
 * 插件启用状态（全局单一来源）。
 *
 * RP++ 需求：策略编辑器 / 会话归入 boeyu 模块——关闭 `identity.boeyu`
 * 后，这些入口必须从导航、主页快捷入口与路由里消失。为了让所有入口
 * 共享同一份状态（且插件页切换开关后立刻生效），这里用 Pinia 缓存插件清单：
 * - AppShell 在挂载时 load() 一次；
 * - 插件页 toggle/saveConfig 后调用 setAll() 同步；
 * - boeyuEnabled 是派生属性，任何入口都读它，杜绝多份状态漂移。
 */
const PLUGIN_FIELDS = 'id name version enabled config capabilities description builtin hooks listens note';

export const BOEYU_PLUGIN_ID = 'identity.boeyu';

export const usePluginsStore = defineStore('plugins', () => {
  const plugins = ref<PluginInfo[]>([]);
  const loaded = ref(false);

  async function load(force = false): Promise<void> {
    if (loaded.value && !force) return;
    try {
      const data = await gql<{ plugins: PluginInfo[] }>(`query { plugins { ${PLUGIN_FIELDS} } }`);
      plugins.value = data.plugins ?? [];
      loaded.value = true;
    } catch {
      // 未登录 / 网络异常：保持未加载，入口默认可见（不因加载失败误隐藏功能）
    }
  }

  function setAll(list: PluginInfo[]): void {
    plugins.value = list;
    loaded.value = true;
  }

  function isEnabled(id: string): boolean {
    if (!loaded.value) return true; // 未加载时默认放行，避免闪断
    const p = plugins.value.find((x) => x.id === id);
    return p ? p.enabled : true;
  }

  /** boeyu 模块是否启用：策略编辑器 / 会话入口的门控开关 */
  const boeyuEnabled = ref(true);
  function syncBoeyu(): void {
    boeyuEnabled.value = isEnabled(BOEYU_PLUGIN_ID);
  }
  // setAll/load 后自动同步
  function setAllAndSync(list: PluginInfo[]): void {
    setAll(list);
    syncBoeyu();
  }
  async function loadAndSync(force = false): Promise<void> {
    await load(force);
    syncBoeyu();
  }

  return { plugins, loaded, boeyuEnabled, load, loadAndSync, setAll, setAllAndSync, isEnabled, syncBoeyu };
});
