import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSeed, progressKey, type HistoryRow, type HistoryValue, type SourceClass } from './shared-history';
import { URL_ADULT, URL_GONE, URL_N1, URL_N2, browserGlobals, envSourcesOf, fakeDb, fakeDbProxy, inProcessServer, settle, tmpDataDir } from './sync-test-kit';

/**
 * 重新做首次同步（服务端换了数据身份：放回备份、删了 store.json、文件坏了挪开）时，内容上过服务端的记录哪怕在这台
 * 不认得的源上（synced，别的设备共享过来的）也带上——不然完整列表回来时这台会把它删掉（v4 R2）。18+ 源上的照样
 * 从不带；这部片的续播进度照样只留在这台（SF3）。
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
/** 电脑上有、电视 B 上没有的源 */
const URL_X = 'https://only-on-the-desktop.example/api.php/provide/vod';
const hv = (title: string, sourceUrl: string, ep: number, sourceKey: string, vodId: string, over: Partial<HistoryValue> = {}): HistoryValue => ({
  title,
  sourceKey,
  sourceUrl,
  vodId,
  episodeIndex: ep,
  totalEpisodes: 58,
  playbackPosition: 100,
  duration: 2700,
  ...over,
});
const row = (v: HistoryValue, timestamp: number, synced?: boolean): HistoryRow => ({ ...v, id: `${v.sourceKey}_${v.vodId}`, timestamp, ...(synced ? { synced } : {}) });

let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-28T20:00:00Z'));
  vi.resetModules();
  dir = tmpDataDir('reseed-synced');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the seed of a reseed carries synced rows on a site this device does not know (v4 R2)', () => {
  it('buildSeed: a synced row on an unknown site is seeded and kept in the backup; a kept row and any row on an 18+ site are not; no resume point of such a title is shared', () => {
    const T0 = Date.UTC(2026, 11, 28, 12);
    const classify = (_k: string, u?: string): SourceClass => (u === URL_N1 ? 'shared' : u === URL_ADULT ? 'adult' : 'unknown');
    const r = buildSeed(
      {
        rows: [
          row(hv('繁花', URL_N1, 0, 'env_0', '1', { playbackPosition: 60, duration: 2400 }), T0 - 2 * HOUR),
          row(hv('人世间', URL_X, 4, 'custom_1', '77', { playbackPosition: 600 }), T0 - HOUR, true),
          row(hv('漫长的季节', URL_X, 2, 'custom_1', '88', { playbackPosition: 900 }), T0 - HOUR, true),
          row(hv('狂飙', URL_GONE, 12, 'env_7', '303'), T0),
          row(hv('某成人片', URL_ADULT, 0, 'env_2', '9', { playbackPosition: 300 }), T0, true),
        ],
        titleMap: {
          [progressKey('繁花', 0)]: [60, 2400, T0 - 2 * HOUR],
          [progressKey('人世间', 4)]: [600, 2700, T0 - HOUR],
          [progressKey('人世间', 1)]: [300, 2700, T0 - 2 * HOUR],
        },
        fav: [],
        recent: [],
      },
      classify
    );
    expect(r.seed.h.map((x) => x.k).sort()).toEqual(['人世间', '漫长的季节', '繁花'].sort());
    expect(r.seed.h.find((x) => x.k === '人世间')?.v).toMatchObject({ sourceUrl: URL_X, episodeIndex: 4 });
    expect(r.backupRows.map((x) => x.id).sort()).toEqual(['custom_1_77', 'custom_1_88', 'env_0_1']);
    expect(r.excluded.rows).toBe(2);
    // resume points: only 繁花's (a normal line vouches for it); 人世间's stay on the device, and none is made up from
    // the rows of 人世间 or 漫长的季节 (their lines are not normal here)
    expect(r.seed.p.map((x) => x.k)).toEqual([progressKey('繁花', 0)]);
    expect(Object.keys(r.keepLocal).sort()).toEqual([progressKey('人世间', 1), progressKey('人世间', 4)].sort());
  });

  it('restore-f1-row: after a restore TV B reseeds; B and the store still hold 人世间 (desktop’s site, B lacks it) at 第5集; its resume points stay on B', async () => {
    const g = browserGlobals();
    let srv = await inProcessServer(dir, SOURCES);
    const now = Date.now();
    // TV A shares 繁花; the owner backs up; then the desktop shares 人世间 on its own site X
    await srv.post({ device: 'tvAdevice01', since: 0, now, seed: { h: [{ k: '繁花', v: hv('繁花', URL_N1, 1, 'env_0', '1'), ts: now - HOUR }], p: [], f: [], r: [] } });
    const backup = fs.readFileSync(srv.storeFile, 'utf8');
    await srv.post({ device: 'desktopD01', since: 0, now, seed: { h: [{ k: '人世间', v: hv('人世间', URL_X, 1, 'custom_1', '77'), ts: now - MIN }], p: [], f: [], r: [] } });
    const db = fakeDb();
    fake.db = db;
    vi.stubGlobal('fetch', vi.fn((u: string, i?: RequestInit) => srv.fetchImpl(u, i)));
    const engine = await import('./sync-engine');
    const q = await import('./sync-queue');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    // B lists 人世间 and plays it on X (by the row's address) to 第5集: the row's change is shared, its point stays on B
    const got = await db.history.get('custom_1_77');
    expect(got?.synced).toBe(true);
    const watched: Record<string, unknown> = { ...got!, episodeIndex: 4, playbackPosition: 600, timestamp: Date.now() };
    if (q.noteHistory(watched as never, true)) watched.synced = true;
    await db.history.put(watched);
    localStorage.setItem('libretv-tv-progress-local', JSON.stringify({ [progressKey('人世间', 4)]: [600, 2700, Date.now()] }));
    await vi.advanceTimersByTimeAsync(13_000);
    await settle();
    const before = (srv.store().h['人世间'] as unknown as { v: HistoryValue }).v.episodeIndex;
    // a point of 人世间 in B's shared map that the backup lacks (as if pulled from the desktop)
    localStorage.setItem('libretv-tv-progress', JSON.stringify({ [progressKey('人世间', 1)]: [300, 2700, Date.now() - MIN] }));
    // the owner puts the backup back (not the rev file) and restarts the server
    fs.writeFileSync(srv.storeFile, backup);
    delete (globalThis as Record<string, unknown>).__libretvSharedHistory;
    vi.resetModules();
    srv = await inProcessServer(dir, SOURCES);
    g.setHidden(true);
    g.setHidden(false);
    await settle();
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
    engine.stopSync();
    const seedCall = srv.calls.find((c) => c.method === 'POST' && !!c.body && !!JSON.parse(c.body).seed);
    const sent = JSON.parse(seedCall?.body ?? '{}') as { seed?: { h: { k: string }[]; p: { k: string }[] }; backup?: { history: { id: string }[] } };
    const out = {
      before,
      seeded: (sent.seed?.h ?? []).map((x) => x.k).sort(),
      seededPointsOf人世间: (sent.seed?.p ?? []).map((x) => x.k).filter((k) => k.startsWith('人世间')),
      inBackup: (sent.backup?.history ?? []).map((x) => x.id).includes('custom_1_77'),
      b: (({ episodeIndex, synced }) => ({ episodeIndex, synced }))((await db.history.get('custom_1_77')) ?? ({} as HistoryRow)),
      store: (srv.store().h['人世间'] as unknown as { v?: HistoryValue } | undefined)?.v?.episodeIndex ?? null,
      storePointsOf人世间: Object.keys(srv.store().p as Record<string, unknown>).filter((k) => k.startsWith('人世间')),
      bKeeps: JSON.parse(localStorage.getItem('libretv-tv-progress-local') ?? '{}') as Record<string, number[]>,
    };
    expect(out.before).toBe(4);
    expect(out.seeded).toEqual(['人世间', '繁花'].sort());
    expect(out.seededPointsOf人世间).toEqual([]);
    expect(out.inBackup).toBe(true);
    expect(out.b).toEqual({ episodeIndex: 4, synced: true });
    expect(out.store).toBe(4);
    expect(out.storePointsOf人世间).toEqual([]);
    expect(out.bKeeps[progressKey('人世间', 4)]?.[0]).toBe(600);
    expect(out.bKeeps[progressKey('人世间', 1)]?.[0]).toBe(300);
  });
});
