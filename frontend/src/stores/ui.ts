import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { useAuthStore } from './auth'

/**
 * 界面级共享状态：只读权限来自 auth.role，移动端「更多」抽屉开合也放这里。
 * 探测完成前（ready=false）按可写处理，避免首屏把管理员挡在写操作外；
 * 一旦拿到 viewer 角色，canWrite 立刻转 false。
 */
export const useUiStore = defineStore('ui', () => {
  const auth = useAuthStore()
  const canWrite = computed(() => auth.role !== 'viewer')
  const drawerOpen = ref(false)

  function openDrawer() {
    drawerOpen.value = true
  }
  function closeDrawer() {
    drawerOpen.value = false
  }
  function toggleDrawer() {
    drawerOpen.value = !drawerOpen.value
  }

  return { canWrite, drawerOpen, openDrawer, closeDrawer, toggleDrawer }
})
