// jsdom 缺的浏览器能力：Naive UI 与图表组件会用到
import { vi } from 'vitest'

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }),
})

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
window.ResizeObserver = ResizeObserverStub

window.scrollTo = vi.fn()
// jsdom 的 Element 没有 scrollTo/scrollIntoView：Naive UI 的下拉虚拟列表会调用它们
Element.prototype.scrollTo = vi.fn() as never
Element.prototype.scrollIntoView = vi.fn() as never
