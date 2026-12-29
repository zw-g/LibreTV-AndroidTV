import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { URL_ADULT, URL_GONE, URL_N1, URL_N2, browserGlobals, envSourcesOf, fakeDb, fakeDbProxy, inProcessServer, settle, tmpDataDir } from './sync-test-kit';

/**
 * 别的设备「清空」了：这台设备按线路记的进度（db.progress，键 `${源 key}_${影片 id}_${集}`）在它知道是普通源的
 * 每条线路上都删掉——不只是被清掉的那一行自己的线路（v3 item 6：以前只删「行 id_」开头的，这部片在别的线路上看过的
 * 位置还在，从搜索卡片点进去就从旧位置接着播）。18+ 源上的、这台设备不认得的源上的（这台留着的）不动。
 * 真的同步引擎 + 真的 /api/sync 路由和存储（进程内，临时目录），IndexedDB 换成内存表。
 */

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));

const MIN = 60_000;
const HOUR = 60 * MIN;
const SOURCES = [
  { name: '普通一', url: URL_N1 },
  { name: '普通二', url: URL_N2 },
  { name: '[18+] 成人', url: URL_ADULT, isAdult: true },
];
/** 只有电脑上有的源（这台设备没有） */
const URL_X = 'https://only-on-the-desktop.example/api.php/provide/vod';

let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-28T20:00:00Z'));
  vi.resetModules();
  dir = tmpDataDir('remote-clear');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a clear from another device removes this device’s per-line resume points on every normal line (v3 item 6)', () => {
  it('B clears: A keeps no per-line point on a line it knows as normal (the row’s line or any other); points on an 18+ line, a kept row’s line and a line it does not know stay', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    db.history.m.set('env_0_101', { id: 'env_0_101', title: '繁花', sourceKey: 'env_0', sourceUrl: URL_N1, vodId: '101', episodeIndex: 0, totalEpisodes: 30, playbackPosition: 60, duration: 2400, timestamp: now - HOUR });
    // a row this TV kept (a site no longer in its list): a clear leaves it, and the point on its line
    db.history.m.set('env_7_303', { id: 'env_7_303', title: '狂飙', sourceKey: 'env_7', sourceUrl: URL_GONE, vodId: '303', episodeIndex: 12, totalEpisodes: 39, playbackPosition: 900, duration: 2600, timestamp: now - 2 * HOUR });
    const points: Record<string, number> = {
      env_0_101_0: 60, // the row's own line
      env_1_5085_2: 275, // 繁花 on another line, another episode
      env_0_6098_0: 32, // a line of a title that has no row any more
      env_1_1464647_2: 422,
      env_2_31_0: 100, // a line on the 18+ site
      env_7_303_12: 900, // the kept row's line
      custom_5_9_1: 50, // a source this device does not have
    };
    for (const [key, position] of Object.entries(points)) db.progress.m.set(key, { key, position, duration: 2400, updatedAt: now - MIN });
    vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    expect(db.progress.m.size).toBe(7);
    // the desktop shares 人世间 on a site only it has; A gets the row, and then plays it there (a point on that line)
    const d0 = await srv.post({ device: 'desktopD01', since: 0, now: Date.now(), seed: { h: [{ k: '人世间', v: { title: '人世间', sourceKey: 'custom_1', sourceUrl: URL_X, vodId: '77', episodeIndex: 2, totalEpisodes: 58, playbackPosition: 100, duration: 2700 }, ts: Date.now() }], p: [], f: [], r: [] } });
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
    expect(db.history.m.get('custom_1_77')?.synced).toBe(true);
    db.progress.m.set('custom_1_77_2', { key: 'custom_1_77_2', position: 640, duration: 2700, updatedAt: Date.now() });
    // B clears (its 清空 sends a clear)
    await srv.post({ device: 'desktopD01', epoch: d0.json.epoch, since: d0.json.rev, now: Date.now(), ops: [{ kind: 'c', k: '', ts: Date.now(), base: d0.json.rev, seq: 1 }] });
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
    engine.stopSync();
    expect([...db.history.m.keys()]).toEqual(['env_7_303']);
    expect([...db.progress.m.keys()].sort()).toEqual(['custom_5_9_1', 'env_2_31_0', 'env_7_303_12']);
  });

  it('a pull without a clear leaves every per-line point alone', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    db.progress.m.set('env_1_5085_2', { key: 'env_1_5085_2', position: 275, duration: 2400, updatedAt: now - MIN });
    vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    const b0 = await srv.post({ device: 'tvBdevice01', since: 0, now: Date.now(), seed: { h: [], p: [], f: [], r: [] } });
    await srv.post({ device: 'tvBdevice01', epoch: b0.json.epoch, since: b0.json.rev, now: Date.now(), ops: [{ kind: 'h', k: '繁花', del: true, ts: Date.now(), base: b0.json.rev, seq: 1 }] });
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
    engine.stopSync();
    expect([...db.progress.m.keys()]).toEqual(['env_1_5085_2']);
  });
});
