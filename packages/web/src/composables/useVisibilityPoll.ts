import { onUnmounted } from 'vue';

/**
 * 可见性感知轮询。
 *
 * 解决三件各页面反复手写、且容易漏的问题：
 * 1. 后台标签页不发请求：定时器回调在 hidden 时直接跳过，不空转。
 * 2. 回到前台立即补一次（catchUp），避免长时间后台后数据停在旧值。
 * 3. 请求去重：上一轮 Promise 未 settle 前跳过新触发，慢请求不会堆叠。
 *
 * 组件卸载时自动清理定时器与 visibilitychange 监听。
 * 只有 start() 之后才真正工作，便于 SSE / 轮询互斥切换的场景。
 */
export function useVisibilityPoll(
  task: () => void | Promise<void>,
  intervalMs: number,
  catchUp = true,
) {
  let timer: number | undefined;
  let running = false;
  let inFlight = false;

  const run = () => {
    if (!running || inFlight) return;
    if (document.visibilityState !== 'visible') return;
    inFlight = true;
    try {
      Promise.resolve(task())
        .catch(() => {
          /* 由调用方自行处理错误，这里只负责释放去重锁 */
        })
        .finally(() => {
          inFlight = false;
        });
    } catch {
      inFlight = false;
    }
  };

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible' && catchUp) run();
  };

  function start(): void {
    stop();
    running = true;
    timer = window.setInterval(run, intervalMs);
  }

  function stop(): void {
    running = false;
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  }

  document.addEventListener('visibilitychange', onVisibilityChange);
  onUnmounted(() => {
    stop();
    document.removeEventListener('visibilitychange', onVisibilityChange);
  });

  return { start, stop };
}
