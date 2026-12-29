import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyBatch, emptyStore, historyKey, planApply, pull, type HistoryRow, type HistoryValue, type Pull, type SourceClass } from './shared-history';
import { URL_ADULT, URL_GONE, URL_N1, URL_N2, browserGlobals, envSourcesOf, fakeDb, fakeDbProxy, inProcessServer, settle, tmpDataDir } from './sync-test-kit';

/**
 * 别的设备「清空」了，这台设备却拿到一份完整列表（它入场时服务端还是空的，since 一直是 0；或者它落后到墓碑清理范围
 * 之外）：同一数据身份下，完整列表也带上比它上次拉取新的那次清空，这台照样把按线路记的进度删掉——它知道是普通源的
 * 每条线路上的，加上被清掉的那些行自己线路上的；18+ 源上的、它留着的记录的不动（v4 N1，和增量里的清空一样）。
 */

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));

const MIN = 60_000;
const SOURCES = [
  { name: '普通一', url: URL_N1 },
  { name: '普通二', url: URL_N2 },
  { name: '[18+] 成人', url: URL_ADULT, isAdult: true },
];
const URL_X = 'https://only-on-the-desktop.example/api.php/provide/vod';
const hv = (title: string, sourceUrl = URL_N1, sourceKey = 'env_0', vodId = '1'): HistoryValue => ({ title, sourceKey, sourceUrl, vodId, episodeIndex: 0, totalEpisodes: 30, playbackPosition: 100, duration: 2400 });

let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-28T20:00:00Z'));
  vi.resetModules();
  dir = tmpDataDir('clear-full-list');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a clear that reaches a device inside a full list (v4 N1)', () => {
  it('remote-clear-full-list: A joined an empty store (its revision stays 0); B clears; A’s next pull is a full list: its per-line points on normal lines go, the one on an 18+ line stays', async () => {
    browserGlobals();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    db.progress.m.set('env_1_31_0', { key: 'env_1_31_0', position: 444, duration: 1800, updatedAt: Date.now() - 3600_000 });
    db.progress.m.set('env_2_88_0', { key: 'env_2_88_0', position: 333, duration: 1800, updatedAt: Date.now() - 3600_000 });
    vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    const b0 = await srv.post({ device: 'tvBdevice01', since: 0, now: Date.now(), seed: { h: [], p: [], f: [], r: [] } });
    await srv.post({ device: 'tvBdevice01', epoch: b0.json.epoch, since: b0.json.rev, now: Date.now(), ops: [{ kind: 'c', k: '', ts: Date.now(), base: b0.json.rev, seq: 1 }] });
    await vi.advanceTimersByTimeAsync(21_000);
    await settle();
    engine.stopSync();
    const gets = srv.calls.filter((c) => c.method === 'GET').map((c) => c.url);
    expect(gets.some((u) => /since=0&/.test(u))).toBe(true);
    expect([...db.progress.m.keys()]).toEqual(['env_2_88_0']);
  });

  it('pull: a full answer in the same epoch carries a clear newer than the device’s revision (joined at 0, or behind the prune window); a first-sync answer or another epoch’s never does', () => {
    const T0 = Date.UTC(2026, 11, 28, 12);
    const s = emptyStore('e1');
    applyBatch(s, { device: 'B', now: T0, ops: [{ kind: 'h', k: historyKey('繁花'), v: hv('繁花'), ts: T0, base: 0, seq: 1 }] }, { now: T0 });
    applyBatch(s, { device: 'B', now: T0 + MIN, ops: [{ kind: 'c', k: '', ts: T0 + MIN, base: 1, seq: 2 }] }, { now: T0 + MIN });
    applyBatch(s, { device: 'B', now: T0 + 2 * MIN, ops: [{ kind: 'h', k: historyKey('狂飙'), v: hv('狂飙'), ts: T0 + 2 * MIN, base: 2, seq: 3 }] }, { now: T0 + 2 * MIN });
    expect(s.clear?.rev).toBe(2);
    const clearOf = (p: Pull) => (p.clear ? `${p.clear.rev}:${p.clear.by}` : null);
    expect({ full: pull(s, 0, 'e1').full, clear: clearOf(pull(s, 0, 'e1')) }).toEqual({ full: true, clear: '2:B' });
    expect(clearOf(pull(s, 0))).toBeNull();
    expect(clearOf(pull(s, 0, 'other-epoch'))).toBeNull();
    expect(clearOf(pull(s, 1, 'e1'))).toBe('2:B'); // increments, as before
    expect(clearOf(pull(s, 2, 'e1'))).toBeNull();
    s.prunedRev = 2; // tombstones up to revision 2 were pruned: a device at revision 1 gets a full list
    expect({ full: pull(s, 1, 'e1').full, clear: clearOf(pull(s, 1, 'e1')) }).toEqual({ full: true, clear: '2:B' });
  });

  it('planApply: a full list with another device’s clear removes the rows sync owns and sweeps their per-line points (cleared); with this device’s own clear or without one the points stay, as for a single delete', () => {
    const T0 = Date.UTC(2026, 11, 28, 12);
    const classify = (_k: string, u?: string): SourceClass => (u === URL_N1 || u === URL_N2 ? 'shared' : u === URL_ADULT ? 'adult' : 'unknown');
    const rows: HistoryRow[] = [
      { ...hv('繁花'), id: 'env_0_1', timestamp: T0 },
      { ...hv('人世间', URL_X, 'custom_1', '77'), id: 'custom_1_77', timestamp: T0, synced: true },
      { ...hv('狂飙', URL_GONE, 'env_7', '303'), id: 'env_7_303', timestamp: T0 },
    ];
    const opts = { me: 'A', pending: new Map(), remapKey: (k: string) => k, classify };
    const full = (clear?: { rev: number; by: string }): Pull => ({ epoch: 'e1', rev: 3, full: true, records: [], ...(clear ? { clear } : {}) });
    const byB = planApply({ rows, titleMap: {}, fav: [], recent: [] }, full({ rev: 2, by: 'B' }), opts);
    expect({ cleared: byB.cleared, progressOf: byB.progressOf.slice().sort(), rowsDelete: byB.rowsDelete.slice().sort() }).toEqual({
      cleared: true,
      progressOf: ['custom_1_77', 'env_0_1'],
      rowsDelete: ['custom_1_77', 'env_0_1'],
    });
    const byMe = planApply({ rows, titleMap: {}, fav: [], recent: [] }, full({ rev: 2, by: 'A' }), opts);
    const none = planApply({ rows, titleMap: {}, fav: [], recent: [] }, full(), opts);
    for (const p of [byMe, none]) expect({ cleared: p.cleared, progressOf: p.progressOf, rowsDelete: p.rowsDelete.slice().sort() }).toEqual({ cleared: false, progressOf: [], rowsDelete: ['custom_1_77', 'env_0_1'] });
  });
});
