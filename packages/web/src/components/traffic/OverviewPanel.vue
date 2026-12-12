<script setup lang="ts">
import { computed } from 'vue';
import { ElDropdown, ElDropdownItem, ElDropdownMenu } from 'element-plus';
import LucideIcon from '../LucideIcon.vue';
import CopyMenu from './CopyMenu.vue';
import RuleTrace from '../RuleTrace.vue';
import { t } from '../../i18n';
import { formatMs } from '../../utils/time';
import { isPendingDeviceIdentity } from '../../utils/identity-display';
import { TRAFFIC_NODE_ICONS, clientIconOf, geoText, sizeText, statusText } from '../../utils/traffic-display';
import {
  egressGeoOf,
  egressIpOf,
  hostOf,
  listenAddrOf,
  originGeoOf,
  originHostOf,
  originIpOf,
  originPortOf,
} from '../../utils/traffic-links';
import type { HeaderPair, TrafficRow } from '../../types';

/** 总览：三台（无源站两台）主机节点 + 常用操作入口。
 * v0.9.5 任务六：三卡统一逐行展示 域名 / IP / 端口 / 属地 / 延迟 / 响应码 / 用户——
 * geo 与域名各取对的字段（源站属地取 upstreamIpGeo，不再错填上游域名）。 */
const props = defineProps<{
  row: TrafficRow;
  hasUpstream: boolean;
  headers?: HeaderPair[];
  unlockedKeys?: string[];
  bodyOverride?: string | null;
}>();

const emit = defineEmits<{
  replay: [];
  replayDraft: [];
  generate: [];
  block: [];
  compare: [];
  hostHtml: [];
  jump: ['client' | 'origin'];
}>();

interface NodeRow {
  label: string;
  text: string;
  /** v0.9.6：16 位 hex 设备号尚未反查到真人 */
  pending?: boolean;
}

interface NodeView {
  key: 'client' | 'proxy' | 'origin';
  icon: string;
  titleKey: string;
  rows: NodeRow[];
}

const nodes = computed<NodeView[]>(() => {
  const row = props.row;
  const dash = t('common.none');
  const user = row.userName || row.deviceKey || dash;
  const userPending = isPendingDeviceIdentity(user);
  // 第1条：协议常驻展示——有 httpVersion 用 HTTP/x，否则按 TLS 推断，不显示破折号
  const ver = String(row.httpVersion ?? '').trim();
  const tls = String(row.tlsVersion ?? '').trim();
  const protocol = ver && tls ? `HTTP/${ver} · ${tls}` : ver ? `HTTP/${ver}` : tls ? `HTTPS · ${tls}` : 'HTTP';
  const list: NodeView[] = [
    {
      // 本机（入站）：完整域名 + 监听 IP:端口 + 客户端 IP/属地 + 延迟/响应码/用户
      key: 'client',
      // D1：本机（入站）按 UA 区分手机 / 电脑，不再用 globe
      icon: clientIconOf(row.reqHeaders),
      titleKey: 'overview.client',
      rows: [
        { label: t('overview.domain'), text: hostOf(row) || dash },
        { label: t('overview.listen'), text: listenAddrOf(row) || dash },
        { label: t('detail.protocol'), text: protocol },
        { label: t('overview.ip'), text: row.clientIp || dash },
        { label: t('overview.geo'), text: geoText(row.clientIpGeo) || dash },
        { label: t('overview.latency'), text: formatMs(row.durationMs) },
        { label: t('overview.status'), text: statusText(row.status, t('common.accessDenied')) },
        { label: t('overview.user'), text: user, pending: userPending },
      ],
    },
    {
      // 代理（出口）：实际出口 IP + 属地 + 监听端口 + 上游域名 + 延迟/响应码/用户
      key: 'proxy',
      // D1：代理（出口）用 route，表示请求经过的转发链路（与左侧 rail 同一来源）
      icon: TRAFFIC_NODE_ICONS.proxy,
      titleKey: 'overview.proxy',
      rows: [
        { label: t('overview.egressIp'), text: egressIpOf(row) || dash },
        { label: t('overview.egressGeo'), text: egressGeoOf(row, geoText) || dash },
        { label: t('overview.port'), text: row.listenPort ? String(row.listenPort) : dash },
        { label: t('detail.protocol'), text: protocol },
        { label: t('overview.upstreamDomain'), text: originHostOf(row) || dash },
        { label: t('overview.latency'), text: formatMs(row.timingRuleMs) },
        { label: t('overview.status'), text: statusText(row.status, t('common.accessDenied')) },
        { label: t('overview.user'), text: user, pending: userPending },
      ],
    },
  ];
  if (props.hasUpstream) {
    list.push({
      // 源站：上游完整域名 + 解析 IP（不回退域名）+ 端口 + IP 属地（取 upstreamIpGeo）
      key: 'origin',
      // D1：源站用 database（上游数据源），与左侧 rail 同一来源
      icon: TRAFFIC_NODE_ICONS.origin,
      titleKey: 'overview.origin',
      rows: [
        { label: t('overview.upstreamDomain'), text: originHostOf(row) || dash },
        { label: t('overview.resolvedIp'), text: originIpOf(row) || dash },
        { label: t('overview.port'), text: originPortOf(row) || dash },
        { label: t('detail.protocol'), text: protocol },
        { label: t('overview.geo'), text: originGeoOf(row, geoText) || dash },
        { label: t('overview.latency'), text: formatMs(row.timingUpstreamMs) },
        { label: t('overview.status'), text: statusText(row.status, t('common.accessDenied')) },
        { label: t('overview.user'), text: dash },
      ],
    });
  }
  return list;
});

function jump(key: 'client' | 'origin'): void {
  emit('jump', key);
}

function onMoreCommand(command: string): void {
  if (command === 'replayDraft') emit('replayDraft');
  else if (command === 'block') emit('block');
  else if (command === 'compare') emit('compare');
  else if (command === 'hostHtml') emit('hostHtml');
}
</script>

<template>
  <section class="overview">
    <div v-if="!hasUpstream" class="no-upstream">{{ t('overview.noUpstream') }}</div>
    <div class="node-grid">
      <button
        v-for="node in nodes"
        :key="node.key"
        class="node-card"
        type="button"
        :title="t('overview.jump')"
        @click="jump(node.key === 'origin' ? 'origin' : 'client')"
      >
        <div class="node-title">
          <LucideIcon :name="node.icon" :size="15" />
          <span>{{ t(node.titleKey) }}</span>
        </div>
        <div v-for="r in node.rows" :key="r.label" class="node-line">
          <span class="node-key">{{ r.label }}</span>
          <span class="mono node-val">{{ r.text }}</span>
          <span v-if="r.pending" class="pending-badge">{{ t('detail.pendingDevice') }}</span>
        </div>
      </button>
    </div>

    <!-- F10.24：规则匹配区块移至主机详情卡下方（命中说明/标记路径/跳转规则入口不变） -->
    <div class="ov-rules">
      <span class="ov-rules-label">{{ t('overview.ruleMatch') }}</span>
      <RuleTrace
        :raw="row.matchedRules"
        :fallback-name="row.matchedRuleName"
        :fallback-id="row.matchedRuleId"
      />
    </div>

    <div class="ov-actions">
      <button class="btn btn--sm" type="button" @click="emit('replay')">{{ t('detail.replay') }}</button>
      <button class="btn btn--sm" type="button" @click="emit('generate')">{{ t('detail.generateRule') }}</button>
      <CopyMenu
        :row="row"
        :headers="headers ?? []"
        :unlocked-keys="unlockedKeys ?? []"
        :body-override="bodyOverride ?? null"
      />
      <ElDropdown trigger="click" @command="onMoreCommand">
        <button class="btn btn--sm" type="button">
          <LucideIcon name="ellipsis" :size="13" />
          {{ t('common.more') }}
        </button>
        <template #dropdown>
          <ElDropdownMenu>
            <ElDropdownItem command="replayDraft">{{ t('detail.useDraftReplay') }}</ElDropdownItem>
            <ElDropdownItem command="compare">{{ t('traffic.compare') }}</ElDropdownItem>
            <ElDropdownItem command="block">{{ t('traffic.blockRoute') }}</ElDropdownItem>
            <ElDropdownItem command="hostHtml">{{ t('hostHtml.title') }}</ElDropdownItem>
          </ElDropdownMenu>
        </template>
      </ElDropdown>
    </div>
    <div class="ov-hint mono">{{ t('detail.blockRouteHint') }} · {{ sizeText(row.respSize) }}</div>
  </section>
</template>

<style scoped>
.overview {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.no-upstream {
  font-size: 11px;
  color: var(--muted);
}
.node-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
.node-card {
  appearance: none;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--surface);
  padding: 10px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.node-card:hover {
  border-color: var(--hover-line-strong);
  background: var(--hover-bg);
}
.node-title {
  display: flex;
  align-items: center;
  gap: 5px;
  color: var(--accent);
  font-size: 12px;
  font-weight: 700;
}
.node-line {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.node-key {
  font-size: 10px;
  color: var(--muted);
}
.node-val {
  font-size: 11px;
  color: var(--ink-2);
  word-break: break-all;
}
.pending-badge {
  align-self: flex-start;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1.4;
  padding: 1px 5px;
  border-radius: 999px;
  border: 1px solid var(--warn);
  color: var(--warn);
}
.ellipsis {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ov-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
/* F10.24：规则匹配区（主机详情卡下方） */
.ov-rules {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  min-width: 0;
}
.ov-rules-label {
  font-size: 10px;
  color: var(--muted);
  font-weight: 700;
  letter-spacing: 0.05em;
}
.ov-hint {
  font-size: 10px;
  color: var(--muted);
}
@media (max-width: 520px) {
  .node-grid {
    grid-template-columns: 1fr;
  }
  .node-card {
    flex-direction: column;
  }
}
</style>
