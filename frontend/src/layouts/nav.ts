import type { Component } from 'vue'
import {
  Activity,
  Folder,
  Globe,
  Award,
  Ban,
  Gauge,
  KeyRound,
  Route as RouteIcon,
  Server,
  Settings,
  Users,
} from '@lucide/vue'

/**
 * 控制台导航的唯一定义处：侧栏与手机底栏都从这里取，避免两套清单漂移。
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

export const GLOBAL_GROUPS: NavGroup[] = [
  {
    label: '工作区',
    items: [
      { key: 'dashboard', label: '概览', icon: Gauge },
      { key: 'sites', label: '站点', icon: Server },
      { key: 'traffic', label: '流量', icon: Activity },
      { key: 'bans', label: '封禁', icon: Ban },
    ],
  },
  {
    label: '系统',
    items: [
      { key: 'users', label: '账号', icon: Users },
      { key: 'files', label: '文件', icon: Folder },
      { key: 'pages', label: 'Pages', icon: Globe },
      { key: 'api-keys', label: 'API Key', icon: KeyRound },
    ],
  },
]

/** 站点作用域：设置只在全局作用域（site 0）出现，和旧版语义保持一致 */
export function siteGroups(isGlobalScope: boolean): NavGroup[] {
  return [
    {
      label: '站点',
      items: [
        { key: 'site-overview', label: '概览', icon: Gauge },
        { key: 'site-rules', label: '规则', icon: RouteIcon },
        { key: 'site-certs', label: '证书', icon: Award },
        { key: 'site-traffic', label: '流量', icon: Activity },
        ...(isGlobalScope ? [{ key: 'site-settings', label: '设置', icon: Settings }] : []),
      ],
    },
  ]
}

/** 手机底栏只放高频项：桌面侧栏里仍然完整 */
export function dockKeys(inSite: boolean, isGlobalScope: boolean): string[] {
  return inSite
    ? ['site-overview', 'site-rules', 'site-traffic', ...(isGlobalScope ? ['site-settings'] : [])]
    : ['dashboard', 'sites', 'traffic', 'bans', 'users']
}