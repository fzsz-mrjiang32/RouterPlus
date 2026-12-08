<script setup lang="ts">
/**
 * 组件开关三态编辑器（v0.9.8）。
 *
 * 客户端 SafeController$42.run()：
 *   state=0 → restoreAppCom，放开该应用全部二级功能；
 *   state=1 → disableThirdCom，整包禁用（componentCode 被忽略）；
 *   state=2 → 先恢复，再按 componentCode 逐项精确禁用。
 *
 * 旧编辑器只有二态开关，读入 state=2 再生成会压成 1，静默扩大管控范围。
 * 这里按应用逐条编辑：选「精确禁用」时才展开组件码，避免跨应用选错码。
 */
import { computed, reactive } from 'vue';
import type { StrategyCatalog } from '../../types';
import { t } from '../../i18n';

type Mode = '0' | '1' | '2';
const props = defineProps<{
  catalog: StrategyCatalog | null;
  modelValue: Record<string, unknown>[];
}>();
const emit = defineEmits<{ 'update:modelValue': [value: Record<string, unknown>[]] }>();

const expanded = reactive<Record<string, boolean>>({});

function parseMode(raw: unknown): Mode {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === '2') return '2';
  if (['1', 'true', 'yes', 'on'].includes(s)) return '1';
  return '0';
}

function recordsOf(appName: string): Record<string, unknown>[] {
  return props.modelValue.filter((r) => r.appName === appName);
}

function primaryOf(appName: string): Record<string, unknown> | undefined {
  return recordsOf(appName)[0];
}

function modeOf(appName: string): Mode {
  return parseMode(primaryOf(appName)?.state);
}

function codesOf(appName: string): number[] {
  const raw = primaryOf(appName)?.componentCode;
  if (Array.isArray(raw)) return raw.map((x) => Number.parseInt(String(x), 10)).filter(Number.isFinite);
  return String(raw ?? '')
    .split(',')
    .map((x) => Number.parseInt(x.trim(), 10))
    .filter(Number.isFinite);
}

function codeChecked(appName: string, id: number): boolean {
  return codesOf(appName).includes(id);
}

function warningOf(appName: string): string {
  const mode = modeOf(appName);
  const codes = codesOf(appName);
  if (mode === '2' && codes.length === 0) return t('strategy.componentExactEmpty');
  if (mode === '1' && codes.length > 0) return t('strategy.componentFullHasCodes');
  return '';
}

function setMode(appName: string, appId: string, rawMode: string): void {
  const mode = parseMode(rawMode);
  const existing = primaryOf(appName);
  const kept = props.modelValue.filter((r) => r.appName !== appName);
  if (mode === '0') {
    emit('update:modelValue', kept);
    return;
  }
  const codes = mode === '2' ? codesOf(appName) : [];
  const baseId = existing?.StrategyComponentId ?? existing?.strategyComponentId ?? appIdFallback(appName);
  const record: Record<string, unknown> = {
    ...(existing ?? {}),
    StrategyComponentId: baseId,
    appName,
    appId,
    componentCode: codes.join(','),
    state: mode,
  };
  delete record.strategyComponentId;
  emit('update:modelValue', [...kept, record].sort((a, b) => Number(a.StrategyComponentId) - Number(b.StrategyComponentId)));
  if (mode === '2') expanded[appName] = true;
}

function appIdFallback(appName: string): number {
  const first = props.catalog?.componentApps.find((a) => a.appName === appName)?.items[0];
  return first?.id ?? (appName === 'QQ' ? 2001 : appName === '钉钉' ? 3001 : 1001);
}

function toggleCode(appName: string, appId: string, id: number, checked: boolean): void {
  const next = new Set(codesOf(appName));
  if (checked) next.add(id);
  else next.delete(id);
  const existing = primaryOf(appName);
  const kept = props.modelValue.filter((r) => r.appName !== appName);
  const record: Record<string, unknown> = {
    ...(existing ?? {}),
    StrategyComponentId: existing?.StrategyComponentId ?? existing?.strategyComponentId ?? appIdFallback(appName),
    appName,
    appId,
    componentCode: [...next].sort((a, b) => a - b).join(','),
    state: '2',
  };
  delete record.strategyComponentId;
  emit('update:modelValue', [...kept, record].sort((a, b) => Number(a.StrategyComponentId) - Number(b.StrategyComponentId)));
}

function clearCodes(appName: string, appId: string): void {
  setMode(appName, appId, '1');
}

const rawJson = computed(() => JSON.stringify(props.modelValue, null, 2));
</script>

<template>
  <div class="cs-panel">
    <p class="cs-tip">{{ t('strategy.componentsTip') }}</p>
    <div v-if="catalog" class="cs-apps">
      <div v-for="g in catalog.componentApps" :key="g.appName" class="cs-app">
        <div class="cs-app-head">
          <span class="cs-app-name">{{ g.appName }}</span>
          <span class="cs-app-id">{{ g.appId }}</span>
          <el-select
            :model-value="modeOf(g.appName)"
            size="small"
            class="cs-mode"
            @update:model-value="(v: unknown) => setMode(g.appName, g.appId, String(v))"
          >
            <el-option v-for="m in catalog.componentModes" :key="m.value" :value="m.value" :label="m.label" />
          </el-select>
          <span v-if="modeOf(g.appName) === '2'" class="cs-code-count">
            {{ codesOf(g.appName).length }} / {{ g.items.length }}
          </span>
        </div>

        <div v-if="warningOf(g.appName)" class="cs-warning">{{ warningOf(g.appName) }}</div>

        <template v-if="modeOf(g.appName) === '2'">
          <div class="cs-codes">
            <label v-for="c in g.items" :key="c.id" class="cs-code" :class="{ on: codeChecked(g.appName, c.id) }">
              <el-checkbox
                :model-value="codeChecked(g.appName, c.id)"
                size="small"
                @update:model-value="(v: unknown) => toggleCode(g.appName, g.appId, c.id, Boolean(v))"
              >
                {{ c.label }}
              </el-checkbox>
              <span class="cs-code-id">{{ c.id }}</span>
            </label>
          </div>
        </template>

        <div v-if="recordsOf(g.appName).length > 1" class="cs-warning">
          {{ t('strategy.componentDuplicate', { n: recordsOf(g.appName).length }) }}
        </div>
        <el-button
          v-if="modeOf(g.appName) === '1' && codesOf(g.appName).length > 0"
          size="small"
          text
          type="warning"
          @click="clearCodes(g.appName, g.appId)"
        >
          {{ t('strategy.componentClearCodes') }}
        </el-button>
      </div>
    </div>
    <div v-else class="cs-loading">{{ t('common.loading') }}</div>

    <div class="cs-extra">
      <div class="cs-extra-head">{{ t('strategy.componentsRaw') }}</div>
      <pre class="cs-extra-body">{{ rawJson }}</pre>
    </div>
  </div>
</template>

<style scoped>
.cs-panel {
  padding: 4px 0 10px;
}
.cs-tip {
  font-size: 12px;
  color: var(--text-2);
  margin: 2px 0 10px;
  line-height: 1.6;
}
.cs-app {
  border: 1px solid var(--line-soft);
  border-radius: 10px;
  padding: 8px 12px 10px;
  margin-bottom: 10px;
}
.cs-app-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.cs-app-name {
  font-size: 13px;
  font-weight: 600;
}
.cs-app-id {
  font-size: 10px;
  color: var(--text-3);
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
.cs-mode {
  width: 260px;
  margin-left: auto;
}
.cs-code-count {
  font-size: 11px;
  color: var(--text-3);
}
.cs-warning {
  font-size: 11.5px;
  color: #b54708;
  background: #fdf7ee;
  border: 1px solid #f5d9b8;
  border-radius: 8px;
  padding: 5px 9px;
  margin-top: 8px;
}
.cs-codes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 4px;
  margin-top: 8px;
}
.cs-code {
  display: flex;
  align-items: center;
  gap: 4px;
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 3px 8px;
  font-size: 12px;
}
.cs-code.on {
  border-color: #f0c2be;
  background: #fdf4f3;
}
.cs-code-id {
  margin-left: auto;
  font-size: 10px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}
.cs-extra {
  margin-top: 12px;
}
.cs-extra-head {
  font-size: 12px;
  color: var(--text-2);
  margin-bottom: 4px;
}
.cs-extra-body {
  margin: 0;
  font-size: 11px;
  background: var(--field);
  border: 1px solid var(--line-soft);
  border-radius: 8px;
  padding: 8px 10px;
  max-height: 180px;
  overflow: auto;
}
.cs-loading {
  font-size: 12px;
  color: var(--text-3);
  padding: 20px;
}
@media (max-width: 900px) {
  .cs-mode {
    width: 100%;
    margin-left: 0;
  }
}
</style>
