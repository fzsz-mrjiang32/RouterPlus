<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from '../ui/feedback';
import { authFetch, gql } from '../api';
import { t } from '../i18n';
import PageHeader from '../components/PageHeader.vue';
import { CONSOLE_BASE, withBase } from '../base';
import { APP_VERSION } from '../version';
import type { VersionInfo, LicenseInfo } from '../types';
import { formatTime } from '../utils/time';

/**
 * v0.11.6：内嵌在「设置」里时由外层页头负责标题，避免出现两个页头。
 */
defineProps<{ embedded?: boolean }>();

/** v0.11.4：项目主页（关于页直接可点，方便查文档与提 issue） */
const PROJECT_URL = 'https://github.com/fzsz-mrjiang32/RouterPlus';

const info = ref<VersionInfo | null>(null);
const license = ref<LicenseInfo | null>(null);
const loading = ref(false);

async function load(refresh = false): Promise<void> {
  loading.value = true;
  try {
    const data = await gql<{ versionInfo: VersionInfo }>(
      `query VersionInfo($refresh: Boolean) { versionInfo(refresh: $refresh) { current latest updateAvailable changelog checkedAt source } }`,
      { refresh },
    );
    info.value = data.versionInfo;
    if (refresh && data.versionInfo.checkedAt) {
      ElMessage.success(t('about.checkedAt') + ': ' + formatTime(data.versionInfo.checkedAt));
    }
  } catch (e) {
    if (refresh) ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
  } finally {
    loading.value = false;
  }
}

/* ---------------- 许可证：元信息 + LICENSE 全文弹窗 ---------------- */
async function loadLicense(): Promise<void> {
  try {
    const data = await gql<{ licenseInfo: LicenseInfo }>(
      `query { licenseInfo { spdx name copyright url text } }`,
    );
    license.value = data.licenseInfo;
  } catch {
    /* 许可证读不到不影响版本/更新功能，静默降级 */
  }
}

function showLicense(): void {
  const text = license.value?.text;
  if (!text) {
    ElMessage.warning(t('about.licenseUnavailable'));
    return;
  }
  void ElMessageBox.alert(
    `<pre class="license-full">${escapeHtml(text)}</pre>`,
    t('about.licenseViewTitle'),
    {
      dangerouslyUseHTMLString: true,
      customClass: 'license-dialog',
      confirmButtonText: t('common.close'),
    },
  );
}

/** LICENSE 全文里有 < > & 等字符，必须转义后再交给 HTML 弹窗 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/* ---------------- OTA：从设置页整体移入关于页（v0.7.0） ---------------- */
const otaRunning = ref(false);
const otaStage = ref('');
let healthTimer: number | undefined;

/** 触发后台更新，然后轮询 /health 直到服务恢复 */
async function otaUpdate(): Promise<void> {
  try {
    await ElMessageBox.confirm(t('about.otaConfirm'), t('about.otaTitle'), { type: 'warning' });
  } catch {
    return;
  }
  otaRunning.value = true;
  otaStage.value = t('about.otaRunning');
  try {
    const res = await authFetch('/ota/apply', { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    otaRunning.value = false;
    otaStage.value = '';
    ElMessage.error(e instanceof Error ? e.message : t('common.failed'));
    return;
  }

  let attempts = 0;
  window.clearInterval(healthTimer);
  healthTimer = window.setInterval(async () => {
    attempts += 1;
    try {
      const res = await fetch(withBase('/health'), { method: 'GET' });
      if (res.ok && attempts > 1) {
        window.clearInterval(healthTimer);
        otaStage.value = t('about.otaDone');
        window.setTimeout(() => location.reload(), 1200);
      }
    } catch {
      /* 仍在重启中 */
    }
    if (attempts > 80) {
      window.clearInterval(healthTimer);
      otaRunning.value = false;
      otaStage.value = '';
      ElMessage.warning(t('about.otaTimeout'));
    }
  }, 3000);
}

onUnmounted(() => window.clearInterval(healthTimer));

onMounted(() => {
  void load();
  void loadLicense();
});
</script>

<template>
  <div>
    <PageHeader v-if="!embedded" :title="t('about.title')" :subtitle="t('about.subtitle')" />

    <div class="about-grid">
      <section class="card">
        <h2>{{ t('about.versionTitle') }}</h2>
        <div class="kv"><span class="label">{{ t('settingsExtra.aboutVersion') }}</span><span class="mono">{{ info?.current ?? '—' }}</span></div>
        <div class="kv"><span class="label">{{ t('about.frontendVersion') }}</span><span class="mono">{{ APP_VERSION }}</span></div>
        <div class="kv"><span class="label">{{ t('about.latest') }}</span><span class="mono">{{ info?.latest ?? '—' }}</span></div>
        <div class="kv">
          <span class="label">{{ t('about.source') }}</span>
          <span v-if="info?.source" class="mono">{{ info.source }}</span>
          <span v-else class="hint-inline">{{ t('about.sourceUnset') }}</span>
        </div>
        <div class="kv">
          <span class="label">{{ t('about.status') }}</span>
          <!-- 三种状态要分清：没配源 / 配了但查不到 / 查到了 -->
          <span v-if="!info?.source" class="pill pill--warn">{{ t('about.statusUnset') }}</span>
          <span v-else-if="!info.latest" class="pill pill--warn">{{ t('about.statusUnknown') }}</span>
          <span v-else class="pill" :class="info.updateAvailable ? 'pill--warn' : 'pill--ok'">
            {{ info.updateAvailable ? t('about.updateAvailable') : t('about.upToDate') }}
          </span>
        </div>
        <div class="actions">
          <button class="btn btn--sm" type="button" :disabled="loading" @click="load(true)">
            {{ t('about.checkUpdate') }}
          </button>
          <router-link v-if="!info?.source" class="btn btn--sm" to="/settings">{{ t('about.goSettings') }}</router-link>
        </div>
        <div v-if="info?.changelog" class="changelog">
          <div class="label">{{ t('about.changelog') }}</div>
          <pre>{{ info.changelog }}</pre>
        </div>
        <div v-if="info?.checkedAt" class="hint">{{ t('about.checkedAt') }}: {{ formatTime(info.checkedAt) }}</div>
      </section>

      <section class="card">
        <h2>{{ t('about.otaTitle') }}</h2>
        <p class="hint mt0">{{ t('about.otaHint') }}</p>
        <p v-if="!info?.source" class="hint warn-hint">{{ t('about.otaNotConfigured') }}</p>
        <div class="actions">
          <button class="btn btn--primary" type="button" :disabled="otaRunning || !info?.source" @click="otaUpdate">
            {{ otaRunning ? t('common.loading') : t('about.applyUpdate') }}
          </button>
          <span v-if="otaStage" class="mono muted">{{ otaStage }}</span>
        </div>
      </section>

      <section class="card">
        <h2>{{ t('about.licenseTitle') }}</h2>
        <div class="kv">
          <span class="label">{{ t('about.licenseName') }}</span>
          <span class="mono">{{ license?.name ?? 'GNU General Public License v3.0 or later' }}</span>
        </div>
        <div class="kv">
          <span class="label">{{ t('about.licenseSpdx') }}</span>
          <span class="mono">{{ license?.spdx ?? 'GPL-3.0-or-later' }}</span>
        </div>
        <div class="kv">
          <span class="label">{{ t('about.licenseCopyright') }}</span>
          <span class="mono">{{ license?.copyright ?? 'Copyright (C) 2026 RouterPlus++ contributors' }}</span>
        </div>
        <p class="hint">{{ t('about.licenseHint') }}</p>
        <div class="actions">
          <button class="btn btn--sm" type="button" :disabled="!license?.text" @click="showLicense">
            {{ t('about.licenseView') }}
          </button>
          <a class="btn btn--sm" :href="license?.url ?? 'https://www.gnu.org/licenses/gpl-3.0.html'" target="_blank" rel="noopener noreferrer">
            {{ t('about.licenseLink') }}
          </a>
        </div>
      </section>

      <section class="card">
        <h2>{{ t('about.stackTitle') }}</h2>
        <ul class="stack">
          <li>NestJS 10 + GraphQL (Apollo)：控制面 + 默认数据面</li>
          <li>Rust + tokio：可选预览数据面（能力未齐平，缺项自动回退）</li>
          <li>Prisma 5 + SQLite</li>
          <li>Vue 3 + Naive UI + Monaco</li>
          <li>Node 原生 http/https 上游客户端（分阶段打点）</li>
        </ul>
      </section>

      <section class="card wide">
        <h2>{{ t('about.introTitle') }}</h2>
        <p>{{ t('about.intro1') }}</p>
        <p>{{ t('about.intro2') }}</p>
        <div class="kv"><span class="label">{{ t('settingsExtra.aboutConsole') }}</span><span class="mono">{{ CONSOLE_BASE }}/</span></div>
        <div class="kv">
          <span class="label">{{ t('about.projectUrl') }}</span>
          <a class="mono project-link" :href="PROJECT_URL" target="_blank" rel="noopener noreferrer">{{ PROJECT_URL }}</a>
        </div>
        <div class="actions">
          <a class="btn btn--sm" :href="PROJECT_URL" target="_blank" rel="noopener noreferrer">
            {{ t('about.openProject') }}
          </a>
          <router-link class="btn btn--sm" to="/settings?section=docs">{{ t('about.readDocs') }}</router-link>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.about-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--sp-3);
}
.card {
  padding: var(--sp-4) var(--sp-5);
}
.card.wide {
  grid-column: 1 / -1;
}
h2 {
  margin: 0 0 12px;
  font-size: var(--text-lg);
}
.kv {
  display: flex;
  gap: var(--sp-3);
  padding: var(--sp-1) 0;
  font-size: var(--text-sm);
}
.kv .label {
  min-width: 90px;
  color: var(--muted);
}
.actions {
  display: flex;
  align-items: center;
  gap: var(--sp-3);
  margin-top: 10px;
  flex-wrap: wrap;
}
.mt0 {
  margin-top: 0;
}
.changelog {
  margin-top: 12px;
}
.changelog pre {
  white-space: pre-wrap;
  font-size: var(--text-xs);
  margin: 6px 0;
}
.stack {
  margin: 0;
  padding-left: var(--sp-5);
  font-size: var(--text-sm);
  line-height: 1.8;
}
.hint {
  margin-top: 8px;
  font-size: var(--text-xs);
  color: var(--muted);
  line-height: 1.6;
}
.project-link {
  color: var(--accent);
  text-decoration: none;
  word-break: break-all;
}
.project-link:hover {
  text-decoration: underline;
}
.hint-inline {
  font-size: var(--text-xs);
  color: var(--muted);
}
/* 未配置更新源：用警示色而不是灰色，避免用户以为「已是最新」 */
.warn-hint {
  color: var(--warn);
}
@media (max-width: 899px) {
  .about-grid {
    grid-template-columns: 1fr;
  }
}
</style>

<style>
/* LICENSE 全文弹窗：挂到 body，不能用 scoped */
.license-dialog {
  max-width: min(860px, 92vw);
}
.license-dialog .license-full {
  margin: 0;
  max-height: 60vh;
  overflow: auto;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: var(--text-xs);
  line-height: 1.55;
  white-space: pre-wrap;
  word-break: break-word;
  text-align: left;
}
</style>
