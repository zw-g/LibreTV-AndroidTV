import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** 测试用的 localStorage（vitest 跑在 node 里，没有浏览器存储） */
class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  get length() {
    return this.m.size;
  }
}

/** 同步引擎在浏览器里要用的 document / window：只登记事件，不派发 */
const eventTarget = () => ({ addEventListener: vi.fn(), removeEventListener: vi.fn() });

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.stubGlobal('localStorage', new MemoryStorage());
  vi.stubGlobal('document', { visibilityState: 'visible', ...eventTarget() });
  vi.stubGlobal('window', eventTarget());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sync engine: a request that hangs does not stop syncing', () => {
  it('gives up on a request that never answers (half-dropped Wi-Fi, a sleeping server) and tries again', async () => {
    // a device that already did its first sync: each round is a plain pull
    localStorage.setItem('libretv-sync', JSON.stringify({ device: 'tv-test-01', epoch: 'e1', rev: 3, seeded: true, seq: 0, ops: [] }));
    const fetchSpy = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })
    );
    vi.stubGlobal('fetch', fetchSpy);
    const engine = await import('./sync-engine');
    engine.startSync([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // one request at a time: while it hangs nothing else goes out, and without a time limit nothing ever would
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    engine.stopSync();
  });
});
