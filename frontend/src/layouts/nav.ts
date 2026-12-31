import type { Component } from 'vue'
import {
  Activity,
  Award,
  Ban,
  Folder,
  Gauge,
  Globe,
  KeyRound,
  Menu,
  Route as RouteIcon,
  Server,
  Settings,
  UserRound,
  Users,
} from '@lucide/vue'

/**
 * 控制台导航的唯一定义处：侧栏、手机底栏与「更多」抽屉都从这里取。
 * 图标一律 lucide（同一笔画粗细），不混用其它图标库。
 */
export interface NavItem {
  key: string
  label: string
  icon: Component
}

export interface NavGroup {
  label: string
  items: NavItem[]
}

/** 三组 9 项，顺序即用户做事顺序（PRD §3.3） */
export const GLOBAL_GROUPS: NavGroup[] = [
  {
    label: '站点',
    items: [
      { key: 'sites', label: '站点', icon: Server },
      { key: 'pages', label: '页面', icon: Globe },
    ],
  },
  {
    label: '流量',
    items: [
      { key: 'dashboard', label: '概览', icon: Gauge },
      { key: 'traffic', label: '流量', icon: Activity },
      { key: 'bans', label: '封禁', icon: Ban },
    ],
  },
  {
    label: '平台',
    items: [
      { key: 'files', label: '文件', icon: Folder },
      { key: 'settings', label: '设置', icon: Settings },
      { key: 'users', label: '账号', icon: Users },
      { key: 'api-keys', label: 'API Key', icon: KeyRound },
    ],
  },
]

/** 站点作用域 6 项；全局作用域 `/sites/0/*` 保留 5 项，设置已上移 */
export function siteGroups(isGlobalScope: boolean): NavGroup[] {
  return [
    {
      label: '站点作用域',
      items: [
        { key: 'site-overview', label: '概览', icon: Gauge },
        ...(isGlobalScope
          ? []
          : [{ key: 'site-pages', label: '页面', icon: Globe }]),
        { key: 'site-rules', label: '规则', icon: RouteIcon },
        { key: 'site-certs', label: '证书', icon: Award },
        { key: 'site-traffic', label: '流量', icon: Activity },
        isGlobalScope
          ? { key: 'settings', label: '设置', icon: Settings }
          : { key: 'site-settings', label: '站点设置', icon: Settings },
      ],
    },
  ]
}

/** 手机底栏 5 格：第 5 格打开「更多」抽屉，抽屉里有全量入口 */
export const MORE_ITEM: NavItem = { key: 'more', label: '更多', icon: Menu }

export function dockKeys(inSite: boolean, isGlobalScope: boolean): string[] {
  return inSite
    ? isGlobalScope
      ? ['site-overview', 'site-rules', 'site-traffic', 'more']
      : ['site-overview', 'site-pages', 'site-rules', 'site-traffic', 'more']
    : ['dashboard', 'sites', 'traffic', 'bans', 'more']
}

/** 「更多」抽屉里的补充入口：个人资料，以及站点作用域下的全局配置 */
export function moreExtras(inSite: boolean, isGlobalScope: boolean): NavItem[] {
  return [
    ...(inSite && !isGlobalScope ? [{ key: 'global-config', label: '全局配置', icon: Settings }] : []),
    { key: 'profile', label: '个人资料', icon: UserRound },
  ]
}

/** 侧栏与抽屉共用同一份分组数据 */
export function useNavGroups(inSite: boolean, isGlobalScope: boolean): NavGroup[] {
  return inSite ? siteGroups(isGlobalScope) : GLOBAL_GROUPS
}
