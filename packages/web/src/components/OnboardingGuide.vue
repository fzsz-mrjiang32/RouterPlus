<script setup lang="ts">
/**
 * v2.0.0-a3：新手引导。
 *
 * - 首次「登录成功后」（localStorage 无完成标记）才自动弹出；未登录/登录页不弹。
 *   可「跳过」，可「重开」（设置页）。
 * - 分步介绍核心能力；遮罩 + 高亮卡片，纯前端，不依赖位置计算（稳妥、跨分辨率一致）。
 * - 完成后写 localStorage，永不自动再弹；用户可在设置页手动重开。
 */
import { computed, ref } from 'vue';
import { useRouter } from 'vue-router';
import LucideIcon from './LucideIcon.vue';
import { t } from '../i18n';
import { readOnboardingDone, writeOnboardingDone } from '../utils/prefs';
import { useAuthStore } from '../stores/auth';

const emit = defineEmits<{ done: [] }>();
const router = useRouter();

interface Step {
  icon: string;
  titleKey: string;
  bodyKey: string;
  path?: string;
}

const STEPS: Step[] = [
  { icon: 'home', titleKey: 'onboarding.s1Title', bodyKey: 'onboarding.s1Body' },
  { icon: 'globe', titleKey: 'onboarding.s2Title', bodyKey: 'onboarding.s2Body', path: '/gateway' },
  { icon: 'activity', titleKey: 'onboarding.s3Title', bodyKey: 'onboarding.s3Body', path: '/traffic' },
  { icon: 'route', titleKey: 'onboarding.s4Title', bodyKey: 'onboarding.s4Body', path: '/routing' },
  { icon: 'braces', titleKey: 'onboarding.s5Title', bodyKey: 'onboarding.s5Body', path: '/routing?tab=workers' },
  { icon: 'settings', titleKey: 'onboarding.s6Title', bodyKey: 'onboarding.s6Body', path: '/settings' },
];

/** 外部可通过 prop 强制打开（设置页「重开引导」） */
const props = withDefaults(defineProps<{ forceOpen?: boolean }>(), { forceOpen: false });
const auth = useAuthStore();
const internalOpen = ref(!readOnboardingDone());
/**
 * v2.0.0-a5：仅登录成功后自动弹引导——此前未登录时也会盖在登录页上。
 * forceOpen（设置页手动重开）不受此限制；authed 变为 true 后 computed 自动打开。
 */
const open = computed(() => props.forceOpen || (auth.authed && internalOpen.value));
const step = ref(0);
const current = computed(() => STEPS[step.value] ?? STEPS[0]);
const isLast = computed(() => step.value === STEPS.length - 1);

function finish(): void {
  writeOnboardingDone(true);
  internalOpen.value = false;
  emit('done');
}

function skip(): void {
  finish();
}

function next(): void {
  if (isLast.value) {
    finish();
    return;
  }
  step.value += 1;
}

function prev(): void {
  if (step.value > 0) step.value -= 1;
}

/** 「去看看」：跳到该步骤对应页面并结束引导 */
function goto(): void {
  const path = current.value.path;
  if (path) void router.push(path);
  finish();
}
</script>

<template>
  <teleport to="body">
    <div v-if="open" class="ob-overlay" role="dialog" aria-modal="true" :aria-label="t('onboarding.title')">
      <div class="ob-card">
        <div class="ob-top">
          <div class="ob-brand">
            <span class="ob-brand-mark"><LucideIcon name="puzzle" :size="18" /></span>
            <span>RouterPlus++</span>
          </div>
          <button class="ob-skip" type="button" @click="skip">{{ t('onboarding.skip') }}</button>
        </div>

        <div class="ob-progress" aria-hidden="true">
          <span
            v-for="(_, i) in STEPS"
            :key="i"
            class="ob-dot"
            :class="{ on: i === step, done: i < step }"
          />
        </div>

        <div class="ob-body">
          <div class="ob-icon"><LucideIcon :name="current.icon" :size="30" /></div>
          <h2 class="ob-title">{{ t(current.titleKey) }}</h2>
          <p class="ob-desc">{{ t(current.bodyKey) }}</p>
        </div>

        <div class="ob-foot">
          <button v-if="step > 0" class="btn btn--sm" type="button" @click="prev">
            {{ t('onboarding.prev') }}
          </button>
          <span class="grow"></span>
          <button v-if="current.path" class="btn btn--sm" type="button" @click="goto">
            {{ t('onboarding.goto') }}
          </button>
          <button class="btn btn--sm btn--primary" type="button" @click="next">
            {{ isLast ? t('onboarding.start') : t('onboarding.next') }}
          </button>
        </div>
      </div>
    </div>
  </teleport>
</template>

<style scoped>
.ob-overlay {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: grid;
  place-items: center;
  padding: var(--sp-4);
  background: color-mix(in srgb, var(--bg, #000) 62%, transparent);
  backdrop-filter: blur(3px);
}
.ob-card {
  width: min(460px, 100%);
  border: 1px solid var(--line);
  border-radius: var(--radius-tile);
  background: var(--surface);
  box-shadow: 0 20px 60px rgb(0 0 0 / 30%);
  overflow: hidden;
}
.ob-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--sp-4) var(--sp-5);
  border-bottom: 1px solid var(--line-soft);
}
.ob-brand {
  display: inline-flex;
  align-items: center;
  gap: var(--sp-2);
  font-weight: 700;
  font-size: var(--text-md);
}
.ob-brand-mark {
  color: var(--accent);
  display: inline-grid;
  place-items: center;
}
.ob-skip {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--muted);
  cursor: pointer;
  font-size: var(--text-sm);
  padding: var(--sp-1) var(--sp-2);
  border-radius: 6px;
}
.ob-skip:hover {
  color: var(--accent);
  background: var(--hover-bg, var(--field));
}
.ob-progress {
  display: flex;
  gap: var(--sp-2);
  padding: var(--sp-3) var(--sp-5) 0;
}
.ob-dot {
  flex: 1;
  height: 3px;
  border-radius: 999px;
  background: var(--line);
  transition: background 0.2s ease;
}
.ob-dot.on {
  background: var(--accent);
}
.ob-dot.done {
  background: color-mix(in srgb, var(--accent) 45%, var(--line));
}
.ob-body {
  padding: var(--sp-6) var(--sp-6) var(--sp-6);
  min-height: 190px;
}
.ob-icon {
  width: 52px;
  height: 52px;
  border-radius: var(--radius-panel);
  display: grid;
  place-items: center;
  background: var(--accent-16);
  color: var(--accent);
  margin-bottom: 16px;
}
.ob-title {
  margin: 0 0 8px;
  font-size: var(--text-xl);
}
.ob-desc {
  margin: 0;
  font-size: var(--text-md);
  line-height: 1.7;
  color: var(--ink-2);
}
.ob-foot {
  display: flex;
  align-items: center;
  gap: var(--sp-2);
  padding: var(--sp-4) var(--sp-5);
  border-top: 1px solid var(--line-soft);
}
.grow {
  flex: 1;
}
</style>
