<script setup lang="ts">
/**
 * 全能编辑器（v0.11.3）：编辑「任意客户端接口」的响应，并一键生成 mock 规则。
 *
 * 与策略编辑器的关系：
 *   - 策略编辑器针对 getUserStrategy 一份复杂策略做结构化编辑；
 *   - 本组件面向协议里的其它接口（getUserStatus / selectDeviceState / 口令校验…），
 *     用「接口预设 + JSON 字段编辑器（树 + 源码双栏）+ 原始 JSON」编辑，
 *     改完一键生成一条禁用的 mock 规则（action=mock, matchPath=接口路径, mockBody=响应体）。
 *
 * 数据来源两条：
 *   1. 接口预设骨架（utils/api-presets.ts）；
 *   2. 从流量页导入真实响应（fetchTrafficDetail(id).respBody）。
 */
import { computed, nextTick, ref, watch } from 'vue';
import { NButton, NRadioButton, NRadioGroup, NSelect } from 'naive-ui';
import { ElMessage, ElMessageBox } from '../../ui/feedback';
import JsonFieldEditor from '../JsonFieldEditor.vue';
import CodeEditor from '../CodeEditor.vue';
import { createMockRuleFromEditor, fetchTrafficDetail } from '../../api';
import { API_PRESETS, API_PRESET_GROUPS, type ApiPreset } from '../../utils/api-presets';
import { t } from '../../i18n';

const selectedKey = ref<string>(API_PRESETS[0]?.key ?? '');
const preset = computed<ApiPreset | null>(() => API_PRESETS.find((p) => p.key === selectedKey.value) ?? null);

/** NSelect 分组选项（API_PRESET_GROUPS 为分组名数组） */
const presetGroupOptions = computed(() =>
  API_PRESET_GROUPS.map((g) => ({
    type: 'group' as const,
    label: g,
    key: g,
    children: API_PRESETS.filter((p) => p.group === g).map((p) => ({
      label: `${p.label} · ${p.method}`,
      value: p.key,
    })),
  })),
);

/** 当前编辑的响应文本（完整信封） */
const responseText = ref('');
const view = ref<'form' | 'json'>('form');
const busy = ref(false);

/** 顶层必须是 JSON 对象，且语法正确 */
const valid = computed<{ ok: boolean; error: string }>(() => {
  const text = responseText.value;
  if (!text.trim()) return { ok: false, error: '响应为空' };
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: '响应顶层必须是对象' };
    return { ok: true, error: '' };
  } catch (e) {
    return { ok: false, error: `JSON 语法错误：${(e as Error).message}` };
  }
});

function loadPreset(): void {
  const p = preset.value;
  if (!p) return;
  responseText.value = JSON.stringify(p.defaultResponse, null, 2);
  view.value = 'form';
}

/** 从流量导入响应：输入流量 id，取 respBody */
async function importFromTraffic(): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt('输入流量记录的 ID（可在流量详情页复制）', '从流量导入响应', {
      inputPlaceholder: '例如 clx1234567890',
      confirmButtonText: t('common.confirm'),
      cancelButtonText: t('common.cancel'),
    });
    const id = String(value ?? '').trim();
    if (!id) return;
    busy.value = true;
    const row = await fetchTrafficDetail(id);
    if (row.bodyIsBinary || !row.respBody) {
      ElMessage.warning('该流量没有文本响应体');
      return;
    }
    const hit = API_PRESETS.find((p) => p.path.replace(/^\/+/, '') === String(row.path ?? '').replace(/^\/+/, ''));
    if (hit) selectedKey.value = hit.key;
    // 等预设切换的 watch 跑完再写真实响应，避免被骨架覆盖
    await nextTick();
    responseText.value = row.respBody;
    ElMessage.success(hit ? `已导入响应体，接口识别为「${hit.label}」` : '已导入响应体（未匹配预设，请手动选接口）');
  } catch (e) {
    if (e !== 'cancel' && e !== 'close') {
      // selectPreset 的 watch 可能被触发，这里只提示
      ElMessage.error(String(e instanceof Error ? e.message : e));
    }
  } finally {
    busy.value = false;
  }
}

/** 一键生成 mock 规则 */
async function generateRule(): Promise<void> {
  const p = preset.value;
  if (!p) {
    ElMessage.warning('请先选择接口');
    return;
  }
  if (!valid.value.ok) {
    ElMessage.warning(`响应 JSON 非法，无法生成规则：${valid.value.error}`);
    return;
  }
  busy.value = true;
  try {
    const code = JSON.parse(responseText.value)?.status;
    const rule = await createMockRuleFromEditor({
      name: `Mock ${p.label}（${p.path}）`,
      matchMethod: p.method,
      matchPath: `/${p.path.replace(/^\/+/, '')}`,
      mockStatus: typeof code === 'number' ? code : 200,
      mockBody: responseText.value,
      note: `由全能编辑器生成：${p.method} /${p.path}（默认禁用，确认后请在规则页启用）`,
    });
    ElMessage.success(`规则「${rule.name}」已创建（默认禁用）`);
  } catch (e) {
    ElMessage.error(String(e instanceof Error ? e.message : e));
  } finally {
    busy.value = false;
  }
}

// 切换接口时载入骨架（import 场景用 nextTick 在其后写回真实响应）
watch(
  selectedKey,
  (k) => {
    const p = API_PRESETS.find((x) => x.key === k);
    if (!p) return;
    responseText.value = JSON.stringify(p.defaultResponse, null, 2);
    view.value = 'form';
  },
  { immediate: true },
);
</script>

<template>
  <div class="api-editor">
    <div class="api-toolbar">
      <label class="api-label">接口</label>
      <NSelect v-model:value="selectedKey" :options="presetGroupOptions" size="small" class="api-select" />
      <NButton size="small" @click="loadPreset">载入骨架</NButton>
      <NButton size="small" :loading="busy" @click="importFromTraffic">从流量导入</NButton>
      <div class="api-spacer" />
      <NButton size="small" type="primary" :loading="busy" @click="generateRule">
        {{ t('strategy.generateRule') }}
      </NButton>
    </div>

    <div v-if="preset" class="api-meta">
      <span class="api-path mono">{{ preset.method }} /{{ preset.path }}</span>
      <span class="api-desc">{{ preset.label }}</span>
    </div>

    <div class="api-view-switch">
      <NRadioGroup v-model:value="view" size="small">
        <NRadioButton value="form">字段 + 源码</NRadioButton>
        <NRadioButton value="json">纯源码</NRadioButton>
      </NRadioGroup>
      <span v-if="!valid.ok" class="api-error">{{ valid.error }}</span>
      <span v-else class="api-ok">✓ JSON 有效</span>
    </div>

    <div class="api-body">
      <JsonFieldEditor
        v-if="view === 'form'"
        v-model="responseText"
        :min-height="300"
        :max-height="520"
      />
      <CodeEditor v-else v-model="responseText" language="json" :min-height="360" :max-height="560" />
    </div>

    <p class="api-tip">生成的 mock 规则默认禁用。到「规则」页确认匹配路径与响应无误后启用即可生效。</p>
  </div>
</template>

<style scoped>
.api-editor {
  display: flex;
  flex-direction: column;
  gap: var(--sp-3);
  min-height: 0;
}
.api-toolbar {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  flex-wrap: wrap;
}
.api-label {
  font-size: var(--text-sm);
  color: var(--text-2);
  white-space: nowrap;
}
.api-select {
  width: 280px;
}
.api-spacer {
  flex: 1;
}
.api-meta {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  padding: var(--sp-2) var(--sp-3);
  background: var(--field);
  border: 1px solid var(--line);
  border-radius: var(--ctl-radius-sm);
}
.api-path {
  font-size: var(--text-sm);
  color: var(--accent, #2f5cf6);
  font-weight: 600;
}
.api-desc {
  font-size: var(--text-sm);
  color: var(--text-3);
}
.api-view-switch {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
}
.api-error {
  font-size: var(--text-xs);
  color: var(--bad, #dc2626);
}
.api-ok {
  font-size: var(--text-xs);
  color: var(--good, #16a34a);
}
.api-body {
  min-height: 340px;
}
.api-tip {
  font-size: var(--text-xs);
  color: var(--text-3);
  line-height: 1.6;
  margin: 0;
}
</style>
