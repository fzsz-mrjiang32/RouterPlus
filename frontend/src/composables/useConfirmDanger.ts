import { h, reactive } from 'vue'
import { NInput, useDialog, useMessage } from 'naive-ui'

export interface DangerConfirmOptions {
  title: string
  objectName: string
  /** 影响面：逐条列出会一起删掉什么、不会删什么 */
  impacts: string[]
  positiveText?: string
  intro?: string
  /** 非空时要求用户输入该文本才能提交（删除站点用站点名） */
  requireName?: string
  onConfirm: () => Promise<void> | void
}

/**
 * 统一的危险操作确认：对象 + 影响面 + 不可撤销，确认按钮在异步期间进 loading 且禁用，
 * 连点不会发第二个请求（PRD §6 #3/#4）。
 *
 * 必须在组件 setup 里调用一次拿到 confirmDanger 函数（Naive useDialog 依赖 setup 注入），
 * 之后可在表格列渲染函数或事件回调里安全地调用。
 */
export function useConfirmDanger() {
  const dialog = useDialog()
  const message = useMessage()

  return function confirmDanger(options: DangerConfirmOptions) {
    const btn = reactive({ loading: false, disabled: false })
    const typed = reactive({ value: '' })

    dialog.warning({
      title: options.title,
      positiveText: options.positiveText ?? '删除',
      negativeText: '取消',
      positiveButtonProps: btn,
      content: () =>
        h('div', { class: 'danger-confirm' }, [
          h('p', { style: 'margin:0 0 8px' }, options.intro ?? `删除「${options.objectName}」后不可撤销。`),
          ...options.impacts.map((line) => h('p', { style: 'margin:4px 0' }, line)),
          options.requireName
            ? h('div', { style: 'margin-top:12px' }, [
                h('div', { style: 'margin-bottom:6px;font-size:12px' }, `输入「${options.requireName}」确认：`),
                h(NInput, {
                  value: typed.value,
                  placeholder: options.requireName,
                  'onUpdate:value': (v: string) => {
                    typed.value = v
                  },
                }),
              ])
            : null,
        ]),
      onPositiveClick: async () => {
        if (btn.loading || btn.disabled) return false
        if (options.requireName && typed.value.trim() !== options.requireName) return false
        btn.loading = true
        btn.disabled = true
        try {
          await options.onConfirm()
          return true
        } catch (e) {
          message.error(e instanceof Error ? e.message : '请求失败')
          return false
        } finally {
          btn.loading = false
          btn.disabled = false
        }
      },
    })
  }
}
