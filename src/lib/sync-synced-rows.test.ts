import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryValue } from './shared-history';
import {
  URL_ADULT,
  URL_GONE,
  URL_N1,
  URL_N2,
  browserGlobals,
  envSourcesOf,
  fakeDb,
  fakeDbProxy,
  inProcessServer,
  settle,
  tmpDataDir,
  type FakeDb,
} from './sync-test-kit';

/**
 * 同步自己写到这台设备上的记录（别的设备在这台不认得的源上看的）以后照样跟着服务端变：更新、换线路、删除、清空
 * （F1）。只有从没上过服务端、这台又不能共享的记录（共享之前本机就有的、源已经从片源文件里删掉的）才一直不动。
 * 真的同步引擎 + 真的 /api/sync 路由和存储（进程内，临时目录），IndexedDB 换成内存表。
 */

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));

const MIN = 60_000;
const SOURCES = [
  { name: '普通一', url: URL_N1 },
  { name: '普通二', url: URL_N2 },
  { name: '[18+] 成人', url: URL_ADULT, isAdult: true },
];
/** 电脑上有（自己加的源、新一些的片源文件、电视没导入的订阅）、电视上没有的源 */
const URL_X = 'https://only-on-the-desktop.example/api.php/provide/vod';
const hv = (title: string, sourceUrl: string, ep: number, sourceKey: string, vodId: string): HistoryValue => ({
  title,
  sourceKey,
  sourceUrl,
  vodId,
  episodeIndex: ep,
  totalEpisodes: 40,
  playbackPosition: 100,
  duration: 2400,
});
const rowsOf = (db: FakeDb) => [...db.history.m.values()].map((r) => `${r.title} 第${(r.episodeIndex as number) + 1}集 ${r.id}`).sort();

let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-28T20:00:00Z'));
  vi.resetModules();
  dir = tmpDataDir('synced-rows');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 一台「电脑」直接跟服务端说话；每说一次，电视 B 拉一次 */
async function desktop(srv: Awaited<ReturnType<typeof inProcessServer>>, g: ReturnType<typeof browserGlobals>) {
  const d0 = await srv.post({ device: 'desktopD01', since: 0, now: Date.now(), seed: { h: [], p: [], f: [], r: [] } });
  let rev = d0.json.rev as number;
  let seq = 0;
  return async (op: Record<string, unknown>) => {
    const r = await srv.post({ device: 'desktopD01', epoch: d0.json.epoch, since: rev, now: Date.now(), ops: [{ ts: Date.now(), base: rev, seq: ++seq, ...op }] });
    rev = r.json.rev;
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
  };
}

describe('rows sync wrote on a site this device does not know follow the server (SF2, F1)', () => {
  it('TV B follows the desktop’s update, line change, delete, re-add and clear of 繁花 on a site only the desktop has; B’s own kept row never moves', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const fromD = await desktop(srv, g);
    await fromD({ kind: 'h', k: '繁花', v: hv('繁花', URL_X, 1, 'custom_1', '77') });
    const db = fakeDb();
    fake.db = db;
    // B 共享之前就有的一条，源已经从片源文件里删掉：从没上过服务端，B 也不能共享
    db.history.m.set('env_7_303', { id: 'env_7_303', title: '狂飙', sourceKey: 'env_7', sourceUrl: URL_GONE, vodId: '303', episodeIndex: 12, totalEpisodes: 39, playbackPosition: 900, duration: 2600, timestamp: now - 30 * MIN });
    vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    const steps: Record<string, string[]> = { afterFirstSync: rowsOf(db) };
    await fromD({ kind: 'h', k: '繁花', v: hv('繁花', URL_X, 4, 'custom_1', '77') });
    steps.afterUpdateTo5 = rowsOf(db);
    await fromD({ kind: 'h', k: '繁花', v: hv('繁花', URL_N1, 5, 'env_0', '101') });
    steps.afterLineChangeTo6 = rowsOf(db);
    await fromD({ kind: 'h', k: '繁花', del: true });
    steps.afterDelete = rowsOf(db);
    await fromD({ kind: 'h', k: '繁花', v: hv('繁花', URL_X, 6, 'custom_1', '77') });
    steps.afterReAdd = rowsOf(db);
    await fromD({ kind: 'c', k: '' });
    steps.afterClear = rowsOf(db);
    engine.stopSync();
    expect(steps).toEqual({
      afterFirstSync: ['狂飙 第13集 env_7_303', '繁花 第2集 custom_1_77'],
      afterUpdateTo5: ['狂飙 第13集 env_7_303', '繁花 第5集 custom_1_77'],
      afterLineChangeTo6: ['狂飙 第13集 env_7_303', '繁花 第6集 env_0_101'],
      afterDelete: ['狂飙 第13集 env_7_303'],
      afterReAdd: ['狂飙 第13集 env_7_303', '繁花 第7集 custom_1_77'],
      afterClear: ['狂飙 第13集 env_7_303'],
    });
    expect(db.history.m.get('env_7_303')).toMatchObject({ episodeIndex: 12, playbackPosition: 900 });
    expect(db.history.m.get('env_7_303')?.synced).toBeUndefined();
  });

  it('marks rows whose content has been on the server (written from the server, sent in the first sync, taken into the queue), never the kept row', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    await srv.post({ device: 'tvBdevice01', since: 0, now, tv: true, seed: { h: [{ k: '狂飙', v: hv('狂飙', URL_N2, 3, 'env_1', '9'), ts: now - 2 * MIN }], p: [], f: [], r: [] } });
    const db = fakeDb();
    fake.db = db;
    const kept = { id: 'env_7_303', title: '人世间', sourceKey: 'env_7', sourceUrl: URL_GONE, vodId: '303', episodeIndex: 2, totalEpisodes: 58, playbackPosition: 300, duration: 2700, timestamp: now - 10 * MIN };
    const seeded = { id: 'env_0_55', title: '漫长的季节', sourceKey: 'env_0', sourceUrl: URL_N1, vodId: '55', episodeIndex: 4, totalEpisodes: 12, playbackPosition: 500, duration: 2700, timestamp: now - 20 * MIN };
    db.history.m.set(kept.id, { ...kept });
    db.history.m.set(seeded.id, { ...seeded });
    vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
    const engine = await import('./sync-engine');
    const q = await import('./sync-queue');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    const mark = (id: string) => db.history.m.get(id)?.synced;
    const afterFirstSync = { fromServer: mark('env_1_9'), seeded: mark('env_0_55'), kept: mark('env_7_303') };
    // this TV watches 繁花 on a normal site; db.ts upsertHistory marks the row when noteHistory takes it into the queue
    const mine = { id: 'env_0_101', title: '繁花', sourceKey: 'env_0', sourceUrl: URL_N1, vodId: '101', episodeIndex: 0, totalEpisodes: 30, playbackPosition: 60, duration: 2400, timestamp: Date.now() };
    const tookMine = q.noteHistory(mine, true);
    db.history.m.set(mine.id, tookMine ? { ...mine, synced: true } : { ...mine });
    // and goes on with its kept row (a site this TV does not know): not taken, stays here
    const tookKept = q.noteHistory({ ...kept, playbackPosition: 400, timestamp: Date.now() }, true);
    await vi.advanceTimersByTimeAsync(13_000);
    await settle();
    engine.stopSync();
    expect(afterFirstSync).toEqual({ fromServer: true, seeded: true, kept: undefined });
    expect({ tookMine, tookKept }).toEqual({ tookMine: true, tookKept: false });
    expect(mark('env_0_101')).toBe(true);
    expect(mark('env_7_303')).toBeUndefined();
    expect(Object.keys(srv.store().h).sort()).toEqual(['漫长的季节', '狂飙', '繁花'].sort());
  });
});
