<script setup lang="ts">
/**
 * v0.11.4：智能反爬参数面板。
 *
 * 全部参数存 config.crawlerConfig（JSON 文本），服务端 normalizeCrawlerOptions 兜底：
 * - 4xx 非正常业务状态码加分，5xx 强制不计分（521/530/999 是反爬拦截码例外）；
 * - 自动封禁按滑动窗口计数，达标后封 IP，同网段达到阈值再封整段。
 */
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from '../ui/feedback';
import { gql } from '../api';
import { t } from '../i18n';

interface AutoBan {
  enabled: boolean;
  score: number;
  windowMin: number;
  hits: number;
  ttlHours: number;
  cidrPrefix: number;
  cidrMin: number;
  method: string;
}

interface CrawlerForm {
  enabled: boolean;
  highThreshold: number;
  mediumThreshold: number;
  hardFloor: number;
  statusPoints: Record<string, number>;
  autoBan: AutoBan;
}

const DEFAULTS: CrawlerForm = {
  enabled: true,
  highThreshold: 70,
  mediumThreshold: 40,
  hardFloor: 65,
  statusPoints: { '400': 10, '401': 15, '403': 25, '404': 15, '405': 10, '406': 10, '410': 10, '429': 25, '999': 40, '521': 40, '530': 40 },
  autoBan: { enabled: false, score: 85, windowMin: 10, hits: 3, ttlHours: 24, cidrPrefix: 24, cidrMin: 3, method: 'drop' },
};

const form = reactive<CrawlerForm>(JSON.parse(JSON.stringify(DEFAULTS)) as CrawlerForm);
const loading = ref(false);
const saving = ref(false);

/** 可编辑的状态码：只列 4xx 与反爬拦截码，5xx 明确不给入口 */
const EDITABLE_STATUSES = ['400', '401', '403', '404', '405', '406', '410', '429', '999', '521', '530'];

async function load(): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ config: { crawlerConfig: string } }>(`query { config { crawlerConfig } }`);
    const raw = data.config.crawlerConfig;
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CrawlerForm>;
      Object.assign(form, DEFAULTS, parsed);
      form.statusPoints = { ...DEFAULTS.statusPoints, ...(parsed.statusPoints ?? {}) };
      form.autoBan = { ...DEFAULTS.autoBan, ...(parsed.autoBan ?? {}) };
    }
  } catch {
    /* 读取失败保留默认值，不打断页面 */
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  saving.value = true;
  try {
    await gql(
      `mutation($input: UpdateConfigInput!) { updateConfig(input: $input) { crawlerConfig } }`,
      { input: { crawlerConfig: JSON.stringify(form) } },
    );
    ElMessage.success(t('common.saved'));
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div v-loading="loading">
    <div class="group">
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.enabled') }}</div>
          <div class="row-hint">{{ t('antibot.enabledHint') }}</div>
        </div>
        <el-switch v-model="form.enabled" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.highThreshold') }}</div>
          <div class="row-hint">{{ t('antibot.highThresholdHint') }}</div>
        </div>
        <el-input-number v-model="form.highThreshold" :min="1" :max="100" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.mediumThreshold') }}</div>
          <div class="row-hint">{{ t('antibot.mediumThresholdHint') }}</div>
        </div>
        <el-input-number v-model="form.mediumThreshold" :min="1" :max="100" controls-position="right" style="width: 150px" />
      </div>
    </div>

    <div class="group">
      <div class="waf-head">
        <div class="row-label">{{ t('antibot.statusPoints') }}</div>
        <div class="row-hint">{{ t('antibot.statusPointsHint') }}</div>
      </div>
      <div class="sp-grid">
        <div v-for="code in EDITABLE_STATUSES" :key="code" class="sp-item">
          <span class="sp-code mono">{{ code }}</span>
          <el-input-number v-model="form.statusPoints[code]" :min="0" :max="100" size="small" controls-position="right" />
        </div>
      </div>
    </div>

    <div class="group">
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanEnabled') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanEnabledHint') }}</div>
        </div>
        <el-switch v-model="form.autoBan.enabled" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanScore') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanScoreHint') }}</div>
        </div>
        <el-input-number v-model="form.autoBan.score" :min="1" :max="100" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanWindow') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanWindowHint') }}</div>
        </div>
        <el-input-number v-model="form.autoBan.windowMin" :min="1" :max="1440" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanHits') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanHitsHint') }}</div>
        </div>
        <el-input-number v-model="form.autoBan.hits" :min="1" :max="1000" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanTtl') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanTtlHint') }}</div>
        </div>
        <el-input-number v-model="form.autoBan.ttlHours" :min="0" :max="8760" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanCidr') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanCidrHint') }}</div>
        </div>
        <el-input-number v-model="form.autoBan.cidrPrefix" :min="0" :max="32" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanCidrMin') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanCidrMinHint') }}</div>
        </div>
        <el-input-number v-model="form.autoBan.cidrMin" :min="1" :max="1000" controls-position="right" style="width: 150px" />
      </div>
      <div class="row-item">
        <div class="row-main">
          <div class="row-label">{{ t('antibot.autoBanMethod') }}</div>
          <div class="row-hint">{{ t('antibot.autoBanMethodHint') }}</div>
        </div>
        <el-select v-model="form.autoBan.method" style="width: 190px">
          <el-option :label="t('ipBan.methodDrop')" value="drop" />
          <el-option :label="t('ipBan.method403')" value="status403" />
        </el-select>
      </div>
    </div>

    <div class="pane-actions">
      <button class="btn btn--primary" :disabled="saving" @click="save">
        {{ saving ? t('common.loading') : t('common.save') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.sp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
  padding: 10px 0 4px;
}
.sp-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--line-soft);
  border-radius: 10px;
}
.sp-code {
  font-size: 12px;
  font-weight: 600;
  color: var(--ink-2);
}
.mono {
  font-family: var(--mono);
}
</style>
