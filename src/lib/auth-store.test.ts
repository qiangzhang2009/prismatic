import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useAuthStore } from './auth-store';

/**
 * `init()` 会把当前用户从服务器同步到 store。React 重新渲染会让
 * AuthInitializer 的 effect 重复触发 init()，在没有并发保护时同一个
 * `/api/auth/me` 请求会被重复发起（实测首屏 8 次调用）。
 *
 * 这里锁定「并发调用共享同一个 promise / 只发一次请求」的行为。
 */
describe('auth-store init() 并发去重', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    useAuthStore.setState({ user: null, isLoading: false, isInitialized: false });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('并发调用 init() 只发起一次 /api/auth/me 请求', async () => {
    const fetchMock = vi.fn(async () => {
      // 延迟一下，确保多个 init() 调用落在同一个 in-flight 窗口内
      await new Promise((r) => setTimeout(r, 20));
      return new Response(JSON.stringify({ user: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await Promise.all([
      useAuthStore.getState().init(),
      useAuthStore.getState().init(),
      useAuthStore.getState().init(),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().isInitialized).toBe(true);
  });

  it('init() 完成后释放锁，后续调用可以重新拉取', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ user: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    await useAuthStore.getState().init();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 第二次调用应真正再发一次请求（登录后 / 登出后需要刷新）
    await useAuthStore.getState().init();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('请求失败时也要释放锁，避免后续 init() 永久静默', async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await useAuthStore.getState().init();
    expect(useAuthStore.getState().isInitialized).toBe(true);

    // 失败后应能重试
    await useAuthStore.getState().init();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
