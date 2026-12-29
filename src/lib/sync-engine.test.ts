import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { URL_N1, browserGlobals } from './sync-test-kit';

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

describe('a page that goes to the background sends its queue with keepalive, inside the 64 KB browser limit (N1)', () => {
  it('counts the body in bytes (UTF-8), not characters', async () => {
    const g = browserGlobals();
    // a device that already did its first sync, with 100 titles queued (as after a while offline)
    localStorage.setItem('libretv-sync', JSON.stringify({ device: 'tv-test-01', epoch: 'e1', rev: 3, seeded: true, seq: 0, ops: [] }));
    const bodies: Array<{ keepalive?: boolean; bytes: number }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (typeof init?.body === 'string') bodies.push({ keepalive: init.keepalive, bytes: new TextEncoder().encode(init.body).length });
        return new Response(JSON.stringify({ epoch: 'e1', rev: 3, full: false, records: [], acks: {} }), { status: 200 });
      })
    );
    const engine = await import('./sync-engine');
    const q = await import('./sync-queue');
    engine.startSync([{ key: 'env_0', name: '普通一', url: URL_N1 }]);
    await vi.advanceTimersByTimeAsync(0);
    const title = (i: number) => `第${i}部`.padEnd(30, '长');
    for (let i = 0; i < 100; i++) {
      q.noteHistory({ title: title(i), sourceKey: 'env_0', sourceUrl: URL_N1, vodId: String(1000 + i), pic: `https://img.example/cover/${'p'.repeat(245)}/${i}.jpg`, episodeIndex: 1, totalEpisodes: 40, playbackPosition: 100, duration: 2400, timestamp: Date.now() });
    }
    bodies.length = 0;
    g.setHidden(true);
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(50);
    engine.stopSync();
    const ka = bodies.filter((b) => b.keepalive);
    expect(ka.length).toBeGreaterThan(0);
    expect(Math.max(...ka.map((b) => b.bytes))).toBeLessThanOrEqual(60_000);
  });
});
