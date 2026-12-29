import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserGlobals } from './sync-test-kit';

/**
 * 共享观看历史没开起来时（服务端关着、/api/status 问不到、服务器是没有这个功能的旧版）隔一会儿再问，
 * 服务端开了就开始同步，不用重新打开页面（N10，测试员的第 2 条：回滚再升级时一直开着的电视）。
 */

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ON = { sharedHistory: true, defaultSources: [{ key: 'env_0', name: '普通一', url: 'https://a.example/api.php/provide/vod' }] };

async function setup(answers: Array<'fail' | 'off' | 'on'>) {
  const g = browserGlobals();
  const { watchSyncStatus, STATUS_RECHECK_MS } = await import('./sync-status-watch');
  let running = false;
  const check = vi.fn(async () => {
    const a = answers.length > 1 ? answers.shift()! : answers[0];
    if (a === 'fail') throw new TypeError('Failed to fetch');
    return a === 'on' ? ON : { sharedHistory: false };
  });
  const start = vi.fn(() => {
    running = true;
  });
  const off = vi.fn();
  const stop = watchSyncStatus({ check, start, off, isRunning: () => running });
  await vi.advanceTimersByTimeAsync(0);
  return { g, check, start, off, stop, STATUS_RECHECK_MS, setRunning: (v: boolean) => (running = v) };
}

describe('sharing that is not on yet is checked again (N10, follow-up 2)', () => {
  it('a failed check is retried when the network comes back, and sharing starts', async () => {
    const t = await setup(['fail', 'on']);
    expect(t.start).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.start).toHaveBeenCalledWith(ON.defaultSources);
    t.stop();
  });

  it('while off: checks again on coming to the front and every few minutes in front, never in the background', async () => {
    const t = await setup(['off', 'off', 'off', 'on']);
    expect(t.off).toHaveBeenCalledTimes(1);
    t.g.setHidden(true);
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(t.check).toHaveBeenCalledTimes(1);
    t.g.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.check).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(t.STATUS_RECHECK_MS);
    expect(t.check).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(t.STATUS_RECHECK_MS);
    expect(t.check).toHaveBeenCalledTimes(4);
    expect(t.start).toHaveBeenCalledTimes(1);
    // syncing now: no more status checks, also not on coming to the front
    t.g.setHidden(true);
    t.g.setHidden(false);
    await vi.advanceTimersByTimeAsync(3 * t.STATUS_RECHECK_MS);
    expect(t.check).toHaveBeenCalledTimes(4);
    t.stop();
  });

  it('when the server turns sharing off under a running page (404), the page checks again later and starts once it is back', async () => {
    const t = await setup(['on', 'off', 'on']);
    expect(t.start).toHaveBeenCalledTimes(1);
    // the engine got a 404 and stopped
    t.setRunning(false);
    const { SYNC_OFF_EVENT } = await import('./sync-queue');
    window.dispatchEvent(new Event(SYNC_OFF_EVENT));
    await vi.advanceTimersByTimeAsync(t.STATUS_RECHECK_MS);
    expect(t.off).toHaveBeenCalledTimes(1);
    t.g.setHidden(true);
    t.g.setHidden(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.start).toHaveBeenCalledTimes(2);
    t.stop();
  });
});

describe('the engine says so when the server turned sharing off', () => {
  it('stops, forgets its sync state and sends the off event on a 404', async () => {
    browserGlobals();
    localStorage.setItem('libretv-sync', JSON.stringify({ device: 'tv-test-01', epoch: 'e1', rev: 3, seeded: true, seq: 0, ops: [] }));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'off' }), { status: 404 })));
    const engine = await import('./sync-engine');
    const { SYNC_OFF_EVENT } = await import('./sync-queue');
    const heard = vi.fn();
    window.addEventListener(SYNC_OFF_EVENT, heard);
    engine.startSync([]);
    expect(engine.syncRunning()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(engine.syncRunning()).toBe(false);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('libretv-sync')).toBeNull();
  });
});
