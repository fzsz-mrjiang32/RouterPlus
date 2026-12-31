/**
 * 请求序号守卫（PRD §6 #20/#21）：快速连续切站点时只接受最后一次请求的结果，
 * 旧响应即使后到也会被丢弃，避免上一站点的数据盖掉当前站点。
 */
export function useLatest() {
  let seq = 0

  function nextId(): number {
    seq += 1
    return seq
  }

  function isLatest(id: number): boolean {
    return id === seq
  }

  async function latest<T>(
    promise: Promise<T>,
    onResult: (value: T) => void,
    onError?: (error: unknown) => void,
  ): Promise<void> {
    const id = nextId()
    try {
      const value = await promise
      if (isLatest(id)) onResult(value)
    } catch (error) {
      if (isLatest(id) && onError) onError(error)
    }
  }

  return { nextId, isLatest, latest }
}
