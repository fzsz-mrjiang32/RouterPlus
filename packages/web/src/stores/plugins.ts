import { defineStore } from 'pinia';
import { ref } from 'vue';
import { gql } from '../api';
import type { PluginInfo } from '../types';

/**
 * 插件启用状态（全局单一来源）。
 *
 * 第4条：不再用插件开关门控页面——功能由模块通过能力声明提供，入口常驻。
 * 这里仍缓存插件清单供插件页与全局搜索使用：
 * - AppShell 在挂载时 load() 一次；
 * - 插件页 toggle/saveConfig 后调用 setAll() 同步；
 * - boeyuEnabled 仅为兼容保留（如需展示模块是否启用），不再控制任何页面入口。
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
