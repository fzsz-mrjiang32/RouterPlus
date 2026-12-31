import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia } from 'pinia'
import { NDialogProvider, NMessageProvider } from 'naive-ui'
import ConfirmDanger, { useConfirmDanger } from '../ConfirmDanger.vue'
import { buttonWithText } from '../../test/mount'

function mountWithProviders(component: unknown, props: Record<string, unknown> = {}) {
  return mount(
    {
      render: () =>
        h(NMessageProvider, null, {
          default: () => h(NDialogProvider, null, { default: () => h(component as never, props) }),
        }),
    },
    { global: { plugins: [createPinia()] }, attachTo: document.body },
  )
}

describe('危险操作确认', () => {
  it('异步执行期间确认按钮 loading 且禁用，连点只触发一次回调', async () => {
    document.body.innerHTML = ''
    let resolve!: () => void
    const onConfirm = vi.fn(() => new Promise<void>((r) => (resolve = r)))
    mountWithProviders(ConfirmDanger, {
      show: true,
      title: '删除站点',
      objectName: 'demo',
      impacts: ['它的 3 条规则、1 个页面会一起删掉，证书保留。'],
      onConfirm,
    })
    await flushPromises()
    const btn = buttonWithText('删除')!
    btn.click()
    btn.click()
    await flushPromises()
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('它的 3 条规则、1 个页面会一起删掉，证书保留。')
    resolve()
    await flushPromises()
  })

  it('要求输入站点名才能提交，名字一致才发起删除', async () => {
    document.body.innerHTML = ''
    const onConfirm = vi.fn().mockResolvedValue(undefined)
    mountWithProviders(ConfirmDanger, {
      show: true,
      title: '删除站点',
      objectName: 'demo',
      requireName: 'demo',
      impacts: ['删除后不能撤销。'],
      onConfirm,
    })
    await flushPromises()
    buttonWithText('删除')!.click()
    await flushPromises()
    expect(onConfirm).not.toHaveBeenCalled()
    const input = document.querySelector('input[placeholder="demo"]') as HTMLInputElement
    input.value = 'demo'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    buttonWithText('删除')!.click()
    await flushPromises()
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('useConfirmDanger 的对话框按钮在 loading 期间二次点击只发一次请求', async () => {
    document.body.innerHTML = ''
    let resolve!: () => void
    const onConfirm = vi.fn(() => new Promise<void>((r) => (resolve = r)))
    const Harness = defineComponent({
      setup() {
        const confirmDanger = useConfirmDanger()
        return () => h('button', {
          type: 'button',
          onClick: () => confirmDanger({
            title: '删除规则',
            objectName: 'block-admin',
            impacts: ['删除后立即停止生效。'],
            onConfirm,
          }),
        }, '触发确认')
      },
    })
    mountWithProviders(Harness)
    await flushPromises()
    buttonWithText('触发确认')!.click()
    await flushPromises()
    const confirm = buttonWithText('删除')!
    confirm.click()
    confirm.click()
    await flushPromises()
    expect(onConfirm).toHaveBeenCalledTimes(1)
    resolve()
    await flushPromises()
  })
})
