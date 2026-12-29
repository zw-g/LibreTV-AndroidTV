import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeTitle } from './cms-parser';
import type { HistoryRow } from './shared-history';
import type { HistoryLike } from './sync-queue';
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
 * 首次同步（以及之后每次应用服务端的改动）不能弄丢设备上的东西：真的同步引擎 + 真的 /api/sync 路由和存储
 * （进程内，临时目录），IndexedDB 换成内存表。
 */

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SOURCES = [
  { name: '普通一', url: URL_N1 },
  { name: '普通二', url: URL_N2 },
  { name: '[18+] 成人', url: URL_ADULT, isAdult: true },
];

let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-28T20:00:00Z'));
  vi.resetModules();
  dir = tmpDataDir('first-sync');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Row = Record<string, unknown> & { id: string; title: string; timestamp: number };
const row = (id: string, title: string, sourceUrl: string | undefined, ep: number, at: number, extra: Record<string, unknown> = {}): Row => {
  const sourceKey = id.split('_').slice(0, 2).join('_');
  const r: Row = { id, title, sourceKey, vodId: id.split('_')[2], episodeIndex: ep, totalEpisodes: 40, playbackPosition: 600, duration: 2400, timestamp: at, ...extra };
  if (sourceUrl) r.sourceUrl = sourceUrl;
  return r;
};
const hv = (title: string, sourceUrl: string, ep: number) => ({ title, sourceKey: 'env_1', sourceUrl, vodId: '9', episodeIndex: ep, totalEpisodes: 40, playbackPosition: 100, duration: 2400 });

async function startEngine(srv: Awaited<ReturnType<typeof inProcessServer>>, sources = SOURCES) {
  vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
  const engine = await import('./sync-engine');
  engine.startSync(envSourcesOf(sources));
  await settle();
  return engine;
}

const historyOn = (db: FakeDb) => [...db.history.m.values()] as Row[];

describe('first sync keeps rows the device cannot share (B1)', () => {
  it("TV A's own newer row of 狂飙 on a source missing from the list stays when TV B already shared an older 狂飙", async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    // TV B synced first: 狂飙 episode 4, five days ago, on a normal source
    const b = await srv.post({ device: 'tvBdevice01', since: 0, now, tv: true, seed: { h: [{ k: '狂飙', v: hv('狂飙', URL_N2, 3), ts: now - 5 * DAY }], p: [], f: [], r: [] } });
    expect(b.status).toBe(200);

    const db = fakeDb();
    fake.db = db;
    const kept = row('env_7_303', '狂飙', URL_GONE, 12, now - 30 * MIN);
    db.history.m.set(kept.id, kept);
    db.history.m.set('env_0_101', row('env_0_101', '繁花', URL_N1, 9, now - HOUR));
    const engine = await startEngine(srv);
    engine.stopSync();

    expect(JSON.parse(localStorage.getItem('libretv-sync') || '{}').seeded).toBe(true);
    // the device still has its own episode-13 row, unchanged
    expect(db.history.m.get('env_7_303')).toEqual(kept);
    // and it also shows the shared 狂飙 (B's row) and its own 繁花
    expect(historyOn(db).map((r) => `${r.title} ${r.id}`).sort()).toEqual(['狂飙 env_1_9', '狂飙 env_7_303', '繁花 env_0_101'].sort());
  });

  it('later pulls do not remove it either: an update, a delete and a clear of 狂飙 from TV B', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const b0 = await srv.post({ device: 'tvBdevice01', since: 0, now, seed: { h: [{ k: '狂飙', v: hv('狂飙', URL_N2, 3), ts: now - 5 * DAY }], p: [], f: [], r: [] } });
    const db = fakeDb();
    fake.db = db;
    const kept = row('env_7_303', '狂飙', URL_GONE, 12, now - 30 * MIN);
    db.history.m.set(kept.id, kept);
    db.history.m.set('env_0_101', row('env_0_101', '繁花', URL_N1, 9, now - HOUR));
    // per-line progress: the shared 繁花 row's, the removed source's row's, and one of the 18+ zone (no history row)
    for (const [key, pos] of [['env_0_101_9', 600], ['env_7_303_12', 900], ['env_2_555_0', 300]] as const) {
      db.progress.m.set(key, { key, position: pos, duration: 2400, updatedAt: now - HOUR });
    }
    const engine = await startEngine(srv);
    let rev = b0.json.rev;
    let seq = 0;
    const fromB = async (op: Record<string, unknown>) => {
      const r = await srv.post({ device: 'tvBdevice01', epoch: b0.json.epoch, since: rev, now: Date.now(), ops: [{ ts: Date.now(), base: rev, seq: ++seq, ...op }] });
      rev = r.json.rev;
      // A in front: its next pull comes within 15 s
      g.setHidden(false);
      await vi.advanceTimersByTimeAsync(16_000);
      await settle();
    };
    await fromB({ kind: 'h', k: '狂飙', v: hv('狂飙', URL_N2, 4) });
    expect(db.history.m.get('env_1_9')?.episodeIndex).toBe(4);
    expect(db.history.m.get('env_7_303')).toEqual(kept);
    await fromB({ kind: 'h', k: '狂飙', del: true });
    expect(db.history.m.has('env_1_9')).toBe(false);
    expect(db.history.m.get('env_7_303')).toEqual(kept);
    await fromB({ kind: 'c', k: '' });
    engine.stopSync();
    // the clear took the shared rows and their per-line progress; the row and progress this device cannot share stay
    expect([...db.history.m.keys()]).toEqual(['env_7_303']);
    expect([...db.progress.m.keys()].sort()).toEqual(['env_2_555_0', 'env_7_303_12']);
  });
});

/**
 * 首次同步之后，设备原来的每一条观看记录、按片名记的进度、按线路记的进度：要么还在设备上（原样），
 * 要么在它的备份文件里、并且服务端有这部片 / 这一集更新的一份（或者更晚的删除 / 清空，或者被 100 条 / 300 条的上限挤掉）。
 */
type Entry = [number, number, number];
interface Before {
  rows: Row[];
  shared: Record<string, Entry>;
  local: Record<string, Entry>;
  progress: Array<Record<string, unknown>>;
}
type StoreRec = { ts: number; del?: boolean; cap?: boolean; delTs?: number };
function violations(before: Before, db: FakeDb, snapshot: Record<string, unknown> | undefined, store: Record<string, unknown>): string[] {
  const out: string[] = [];
  const h = store.h as Record<string, StoreRec>;
  const p = store.p as Record<string, StoreRec>;
  const clearTs = (store.clear as { ts: number } | undefined)?.ts ?? -Infinity;
  const newer = (rec: StoreRec | undefined, ts: number) =>
    !!rec && ((!rec.del && rec.ts > ts) || (rec.del && (rec.cap || rec.ts >= ts)) || (rec.delTs ?? -Infinity) >= ts || clearTs >= ts);
  const snapRows = (snapshot?.history as Row[] | undefined) ?? [];
  const snapTitle = (snapshot?.titleProgress as Record<string, number[]> | undefined) ?? {};
  for (const r of before.rows) {
    // 同步给行标上的 synced（内容上过服务端）不算改了它
    if (JSON.stringify(sortKeys(withoutMark(db.history.m.get(r.id)))) === JSON.stringify(sortKeys(r))) continue;
    const inSnap = snapRows.some((s) => s.id === r.id && s.timestamp === r.timestamp);
    if (!inSnap || !newer(h[normalizeTitle(r.title)], r.timestamp)) out.push(`history ${r.title} ${r.id}: gone (in snapshot: ${inSnap})`);
  }
  const sharedNow = JSON.parse(localStorage.getItem('libretv-tv-progress') || '{}') as Record<string, Entry>;
  const localNow = JSON.parse(localStorage.getItem('libretv-tv-progress-local') || '{}') as Record<string, Entry>;
  for (const [k, e] of [...Object.entries(before.shared), ...Object.entries(before.local)]) {
    const same = (x: Entry | undefined) => !!x && x[0] === e[0] && x[1] === e[1] && x[2] === e[2];
    if (same(sharedNow[k]) || same(localNow[k])) continue;
    const inSnap = !!snapTitle[k] && snapTitle[k][0] === e[0] && snapTitle[k][2] === e[2];
    if (!inSnap || !newer(p[k], e[2])) out.push(`title progress ${k}: gone (in snapshot: ${inSnap})`);
  }
  for (const r of before.progress) {
    if (JSON.stringify(sortKeys(db.progress.m.get(String(r.key)))) !== JSON.stringify(sortKeys(r))) out.push(`per-line progress ${String(r.key)}: gone`);
  }
  return out;
}
function sortKeys(o: Record<string, unknown> | undefined): Array<[string, unknown]> | undefined {
  return o && Object.entries(o).sort(([a], [b]) => a.localeCompare(b));
}
function withoutMark(o: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!o) return o;
  const rest = { ...o };
  delete rest.synced;
  return rest;
}

describe('first sync: everything the device held is still on it, or in its snapshot and superseded (invariant)', () => {
  it('a TV with shared rows (two of one title), a row on a removed source, an 18+ row, a row without a source address, both title maps and per-line progress', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    // TV B synced first: a newer 繁花 and its resume point, an older 狂飙, and 人世间 which it then deleted
    const b0 = await srv.post({
      device: 'tvBdevice01',
      since: 0,
      now,
      seed: {
        h: [
          { k: '繁花', v: hv('繁花', URL_N2, 10), ts: now - 10 * MIN },
          { k: '狂飙', v: hv('狂飙', URL_N2, 3), ts: now - 5 * DAY },
          { k: '人世间', v: hv('人世间', URL_N2, 5), ts: now - 4 * DAY },
        ],
        p: [{ k: '繁花#10', v: [500, 2400], ts: now - 10 * MIN }],
        f: [],
        r: [],
      },
    });
    await srv.post({ device: 'tvBdevice01', epoch: b0.json.epoch, since: b0.json.rev, now, ops: [{ kind: 'h', k: '人世间', del: true, ts: now - 2 * HOUR, base: b0.json.rev, seq: 1 }] });

    const db = fakeDb();
    fake.db = db;
    const before: Before = {
      rows: [
        row('env_0_101', '繁花', URL_N1, 8, now - HOUR),
        row('env_1_7', '繁花', URL_N2, 7, now - 2 * HOUR),
        row('env_7_303', '狂飙', URL_GONE, 12, now - 30 * MIN),
        row('env_0_55', '人世间', URL_N1, 1, now - 3 * DAY),
        row('env_1_19', '漫长的季节', URL_N2, 2, now - 10 * MIN),
        row('env_2_31', '某成人片甲', URL_ADULT, 0, now - 20 * MIN),
        row('env_0_77', '老片', undefined, 0, now - DAY),
      ],
      shared: {
        '繁花#8': [600, 2400, now - HOUR],
        '漫长的季节#2': [300, 2400, now - 10 * MIN],
        '狂飙#12': [900, 2400, now - 30 * MIN],
        '某成人片甲#0': [100, 1800, now - 20 * MIN],
        '老片#0': [50, 2400, now - DAY],
      },
      local: { '别的成人片#1': [10, 1800, now - 5 * DAY] },
      progress: ['env_0_101_8', 'env_1_7_7', 'env_7_303_12', 'env_2_31_0', 'env_1_19_2', 'env_0_77_0', 'env_3_999_0'].map((key, i) => ({
        key,
        position: 100 + i,
        duration: 2400,
        updatedAt: now - (i + 1) * MIN,
      })),
    };
    for (const r of before.rows) db.history.m.set(r.id, { ...r });
    for (const r of before.progress) db.progress.m.set(String(r.key), { ...r });
    localStorage.setItem('libretv-tv-progress', JSON.stringify(before.shared));
    localStorage.setItem('libretv-tv-progress-local', JSON.stringify(before.local));
    localStorage.setItem('libretv-tv-live-fav', JSON.stringify(['zh:cctv-1']));
    localStorage.setItem('libretv-tv-live-recent', JSON.stringify(['zh:cctv-1', 'zh:cctv-5']));

    const engine = await startEngine(srv);
    engine.stopSync();
    expect(JSON.parse(localStorage.getItem('libretv-sync') || '{}').seeded).toBe(true);
    const mine = srv.snapshots().find((s) => s.device !== 'tvBdevice01');
    expect(violations(before, db, mine, srv.store())).toEqual([]);
  });

  it('rows pushed out by the 100-row cap leave the device but are in its snapshot', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const h = Array.from({ length: 100 }, (_, i) => ({ k: `别处的片${i}`, v: { ...hv(`别处的片${i}`, URL_N2, 1), vodId: String(1000 + i) }, ts: now - (i + 1) * MIN }));
    await srv.post({ device: 'tvBdevice01', since: 0, now, seed: { h, p: [], f: [], r: [] } });
    const db = fakeDb();
    fake.db = db;
    const before: Before = {
      rows: [row('env_0_1', '很久以前看的', URL_N1, 3, now - 30 * DAY), row('env_0_2', '更早看的', URL_N1, 4, now - 40 * DAY)],
      shared: { '很久以前看的#3': [700, 2400, now - 30 * DAY] },
      local: {},
      progress: [],
    };
    for (const r of before.rows) db.history.m.set(r.id, { ...r });
    localStorage.setItem('libretv-tv-progress', JSON.stringify(before.shared));
    const engine = await startEngine(srv);
    engine.stopSync();
    const mine = srv.snapshots().find((s) => s.device !== 'tvBdevice01');
    expect(db.history.m.size).toBe(100);
    expect(violations(before, db, mine, srv.store())).toEqual([]);
  });
});

describe('nothing keyed by a list position is taken for non-18+ (B2), and the snapshot names no 18+ count (N13)', () => {
  const URL_NEW = 'https://inserted-later.example/api.php/provide/vod';
  // the list when the zone played was [普通一, 普通二, 18+]; a normal line was added above the 18+ one since
  const SOURCES_NOW = [{ name: '普通一', url: URL_N1 }, { name: '普通二', url: URL_N2 }, { name: '新加的', url: URL_NEW }, { name: '[18+] 成人', url: URL_ADULT, isAdult: true }];

  it('per-line progress stays on the device and out of the request and the snapshot, even when its env_<i> is a normal line today', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES_NOW);
    const db = fakeDb();
    fake.db = db;
    db.history.m.set('env_0_101', row('env_0_101', '繁花', URL_N1, 1, now - HOUR));
    const lines = [
      { key: 'env_0_101_1', position: 60, duration: 2400, updatedAt: now - HOUR },
      { key: 'env_2_88231_0', position: 777, duration: 1800, updatedAt: now - 2 * HOUR },
    ];
    for (const l of lines) db.progress.m.set(l.key, { ...l });
    const engine = await startEngine(srv, SOURCES_NOW);
    engine.stopSync();
    expect(JSON.parse(localStorage.getItem('libretv-sync') || '{}').seeded).toBe(true);
    expect(srv.calls.filter((c) => c.body?.includes('88231'))).toEqual([]);
    const snap = srv.snapshots()[0];
    expect(snap).toBeDefined();
    expect(snap.progress ?? []).toEqual([]);
    expect([...db.progress.m.values()]).toEqual(lines);
  });

  it('a history row without a source address (only its list position) is not shared, not in the snapshot, and stays on the device', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES_NOW);
    const db = fakeDb();
    fake.db = db;
    const old = row('env_2_500', '旧片', undefined, 3, now - DAY);
    db.history.m.set(old.id, { ...old });
    db.history.m.set('env_0_101', row('env_0_101', '繁花', URL_N1, 1, now - HOUR));
    localStorage.setItem('libretv-tv-progress', JSON.stringify({ '旧片#3': [400, 1800, now - DAY], '繁花#1': [60, 2400, now - HOUR] }));
    const engine = await startEngine(srv, SOURCES_NOW);
    engine.stopSync();
    expect(srv.calls.filter((c) => c.body?.includes('旧片'))).toEqual([]);
    expect(JSON.stringify(srv.snapshots())).not.toContain('旧片');
    expect(Object.keys(srv.store().h)).toEqual(['繁花']);
    expect(db.history.m.get('env_2_500')).toEqual(old);
    expect(JSON.parse(localStorage.getItem('libretv-tv-progress-local') || '{}')).toEqual({ '旧片#3': [400, 1800, now - DAY] });
  });

  it('the snapshot records one count of rows left out, not how many were 18+', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES_NOW);
    const db = fakeDb();
    fake.db = db;
    db.history.m.set('env_0_101', row('env_0_101', '繁花', URL_N1, 1, now - HOUR));
    db.history.m.set('env_3_7', row('env_3_7', '某成人片乙', URL_ADULT, 0, now - HOUR));
    db.history.m.set('env_9_8', row('env_9_8', '狂飙', URL_GONE, 2, now - HOUR));
    localStorage.setItem('libretv-tv-progress', JSON.stringify({ '某成人片乙#0': [100, 1800, now - HOUR] }));
    const engine = await startEngine(srv, SOURCES_NOW);
    engine.stopSync();
    expect(srv.snapshots()[0].excluded).toEqual({ rows: 2, titleProgress: 1 });
  });
});

describe("the device's own copy of what it held before sharing (item 3)", () => {
  const BEFORE_KEY = 'libretv-sync-before';
  function seedDevice(db: FakeDb, now: number) {
    db.history.m.set('env_0_101', row('env_0_101', '繁花', URL_N1, 1, now - HOUR));
    db.history.m.set('env_2_31', row('env_2_31', '某成人片丙', URL_ADULT, 0, now - HOUR));
    db.history.m.set('env_9_8', row('env_9_8', '狂飙', URL_GONE, 2, now - HOUR));
    db.progress.m.set('env_0_101_1', { key: 'env_0_101_1', position: 60, duration: 2400, updatedAt: now - HOUR });
    db.progress.m.set('env_2_555_0', { key: 'env_2_555_0', position: 300, duration: 1800, updatedAt: now - 2 * HOUR });
    localStorage.setItem('libretv-tv-progress', JSON.stringify({ '繁花#1': [60, 2400, now - HOUR], '某成人片丙#0': [100, 1800, now - HOUR] }));
    localStorage.setItem('libretv-tv-progress-local', JSON.stringify({ '别的#2': [5, 100, now - DAY] }));
    localStorage.setItem('libretv-tv-live-fav', JSON.stringify(['zh:cctv-1']));
    localStorage.setItem('libretv-tv-live-recent', JSON.stringify(['zh:cctv-5', 'zh:cctv-1']));
  }

  it('is written before the first sync changes anything, holds everything, is never sent, and is never replaced', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    seedDevice(db, now);
    const history0 = [...db.history.m.values()];
    const progress0 = [...db.progress.m.values()];
    const maps0 = ['libretv-tv-progress', 'libretv-tv-progress-local', 'libretv-tv-live-fav', 'libretv-tv-live-recent'].map((k) => localStorage.getItem(k));
    // what the device holds at the moment its first-sync request goes out
    let atRequest: { copy: string | null; maps: Array<string | null> } | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!atRequest && init?.method === 'POST') {
          atRequest = { copy: localStorage.getItem(BEFORE_KEY), maps: ['libretv-tv-progress', 'libretv-tv-progress-local'].map((k) => localStorage.getItem(k)) };
        }
        return srv.fetchImpl(url, init);
      })
    );
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    expect(atRequest).not.toBeNull();
    const copy = JSON.parse(atRequest!.copy ?? 'null');
    expect(copy).toMatchObject({ version: 1 });
    expect(copy.history).toEqual(history0);
    expect(copy.progress).toEqual(progress0.map((p) => [p.key, p.position, p.duration, p.updatedAt]));
    expect([JSON.stringify(copy.titleProgress), JSON.stringify(copy.titleProgressLocal), JSON.stringify(copy.fav), JSON.stringify(copy.recent)]).toEqual(maps0);
    // never sent: no request carries the copy, its 18+ row or its per-line progress
    for (const c of srv.calls) expect(c.body ?? '').not.toMatch(/某成人片丙|env_2_555|libretv-sync-before/);
    // a second first sync (the server's data was reset) leaves the first copy as it was
    const saved = localStorage.getItem(BEFORE_KEY);
    fs.rmSync(path.join(dir, 'shared-history'), { recursive: true, force: true });
    (globalThis as unknown as { __libretvSharedHistory: { store: unknown } }).__libretvSharedHistory.store = null;
    db.history.m.set('env_1_5', row('env_1_5', '新看的', URL_N2, 0, Date.now()));
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(32_000);
    await settle();
    engine.stopSync();
    expect(srv.calls.filter((c) => c.method === 'POST' && c.body?.includes('"seed"')).length).toBe(2);
    expect(localStorage.getItem(BEFORE_KEY)).toBe(saved);
  });

  it('leaves out per-line progress when the whole copy does not fit, and the first sync still goes ahead', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    seedDevice(db, now);
    for (let i = 0; i < 400; i++) db.progress.m.set(`env_0_${1000 + i}_0`, { key: `env_0_${1000 + i}_0`, position: 1, duration: 2, updatedAt: now - i });
    let used = 0;
    for (const [k, v] of g.storage.m) used += k.length + v.length;
    g.storage.quotaChars = used + 4000;
    const engine = await startEngine(srv);
    engine.stopSync();
    const copy = JSON.parse(localStorage.getItem(BEFORE_KEY) ?? 'null');
    expect(copy.history).toHaveLength(3);
    expect(copy.progress).toEqual([]);
    expect(copy.progressLeftOut).toBe(402);
    expect(JSON.parse(localStorage.getItem('libretv-sync') || '{}').seeded).toBe(true);
  });

  it('stays well inside the browser quota for 100 rows, 300 title keys and 5000 per-line rows', async () => {
    const { preSyncCopy } = await import('./sync-engine');
    const now = Date.now();
    const rows = Array.from({ length: 100 }, (_, i) =>
      row(`env_${i % 30}_${100000 + i}`, `一部名字有十几个字的电视剧第${i}部`, `https://some-long-host-name-${i % 30}.example/api.php/provide/vod`, 37, now - i * HOUR, {
        pic: `https://img.some-cdn.example/upload/vod/20261228-1/${'a'.repeat(32)}${i}.jpg`,
        totalEpisodes: 40,
        playbackPosition: 1234.567,
        duration: 2700.123,
      })
    );
    const titleMap = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`一部名字有十几个字的电视剧第${i}部#${i % 40}`, [1234, 2700, now - i * MIN]]));
    const progress = Array.from({ length: 5000 }, (_, i) => ({ key: `env_${i % 30}_${100000 + i}_${i % 40}`, position: 1234.567, duration: 2700.123, updatedAt: now - i * MIN }));
    const json = JSON.stringify(preSyncCopy({ rows: rows as unknown as HistoryRow[], titleMap: titleMap as Record<string, [number, number, number]>, titleMapLocal: {}, progress, fav: Array.from({ length: 50 }, (_, i) => `zh:频道${i}`), recent: [] }));
    console.log(`pre-sync copy for 100 rows, 300 title keys, 5000 per-line rows: ${json.length} characters`);
    // Chrome / Android WebView give each origin 10 MiB of localStorage, counted as UTF-16 (5,242,880 characters)
    expect(json.length).toBeLessThan(5_242_880 / 8);
  });
});

describe('a row written while the first sync reads the device (N3)', () => {
  it('is kept on the device and uploaded afterwards, also when its change was noted just before the first sync and written during it', async () => {
    browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    db.history.m.set('env_0_1', row('env_0_1', '繁花', URL_N1, 2, now - HOUR));
    const q = await import('./sync-queue');
    // noted before the first sync starts, written to IndexedDB only after the first sync read the table (one await later)
    const early = row('env_1_8', '漫长的季节', URL_N2, 0, now);
    q.noteHistory(early as unknown as HistoryLike, true);
    // noted and written while the first sync reads the device
    const during = row('env_1_9', '狂飙', URL_N2, 0, now);
    const realToArray = db.history.toArray;
    let injected = false;
    db.history.toArray = async () => {
      const rows = await realToArray();
      if (!injected) {
        injected = true;
        db.history.m.set(early.id, { ...early });
        q.noteHistory(during as unknown as HistoryLike, true);
        db.history.m.set(during.id, { ...during });
      }
      return rows;
    };
    const engine = await startEngine(srv);
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
    engine.stopSync();
    expect(injected).toBe(true);
    expect([...db.history.m.keys()].sort()).toEqual(['env_0_1', 'env_1_8', 'env_1_9']);
    expect(Object.keys(srv.store().h).sort()).toEqual(['漫长的季节', '狂飙', '繁花'].sort());
  });
});

describe('the server data put back from an older backup (S1)', () => {
  it('the device keeps what it watched since the backup, seeds again and uploads it; nothing is deleted', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    db.history.m.set('env_0_1', row('env_0_1', '繁花', URL_N1, 2, now - HOUR));
    const engine = await startEngine(srv);
    const backup = fs.readFileSync(srv.storeFile, 'utf8');
    // after the backup was taken, the device watches 狂飙 and it reaches the server
    const q = await import('./sync-queue');
    const later = row('env_1_9', '狂飙', URL_N2, 4, Date.now());
    db.history.m.set(later.id, { ...later });
    q.noteHistory(later as unknown as HistoryLike, true);
    await settle();
    expect(Object.keys(srv.store().h).sort()).toEqual(['狂飙', '繁花'].sort());
    // the owner stops the server, puts the backup back and starts it again
    fs.writeFileSync(srv.storeFile, backup);
    (globalThis as unknown as { __libretvSharedHistory: { store: unknown } }).__libretvSharedHistory.store = null;
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(32_000);
    await settle();
    engine.stopSync();
    expect([...db.history.m.keys()].sort()).toEqual(['env_0_1', 'env_1_9']);
    expect(Object.keys(srv.store().h).sort()).toEqual(['狂飙', '繁花'].sort());
    expect(srv.snapshots()).toHaveLength(2);
  });
});

describe('a pull applied while the device changes its title progress and favourites (N12)', () => {
  it('keeps the change the device made during the apply', async () => {
    const g = browserGlobals();
    const now = Date.now();
    const srv = await inProcessServer(dir, SOURCES);
    const db = fakeDb();
    fake.db = db;
    db.history.m.set('env_0_1', row('env_0_1', '繁花', URL_N1, 1, now - HOUR));
    // the server becomes unreachable right after this device's pull below (so nothing can come back by another round trip)
    let down = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (down) throw new TypeError('Failed to fetch');
        return srv.fetchImpl(url, init);
      })
    );
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    expect(JSON.parse(localStorage.getItem('libretv-sync') || '{}').seeded).toBe(true);
    // another device moves 繁花 on: its row and its resume point
    const b0 = await srv.post({ device: 'tvBdevice01', since: 0, now, seed: { h: [], p: [], f: [], r: [] } });
    await srv.post({
      device: 'tvBdevice01',
      epoch: b0.json.epoch,
      since: b0.json.rev,
      now,
      ops: [
        { kind: 'h', k: '繁花', v: hv('繁花', URL_N2, 1), ts: Date.now(), base: b0.json.rev, seq: 1 },
        { kind: 'p', k: '繁花#1', v: [900, 2400], u: URL_N2, ts: Date.now(), base: b0.json.rev, seq: 2 },
      ],
    });
    // while this device writes that pull into IndexedDB, its player writes a resume point and the viewer adds a favourite
    const tp = await import('./title-progress');
    const q = await import('./sync-queue');
    const realBulkPut = db.history.bulkPut;
    let injected = false;
    db.history.bulkPut = async (rows) => {
      if (!injected) {
        injected = true;
        down = true;
        tp.writeTitleProgress('狂飙', 2, 300, 2400, { adult: false, sourceUrl: URL_N2 });
        localStorage.setItem('libretv-tv-live-fav', JSON.stringify(['zh:cctv-1']));
        q.noteLiveFav('zh:cctv-1', true);
      }
      return realBulkPut(rows);
    };
    g.setHidden(true);
    g.setHidden(false);
    await settle();
    db.history.bulkPut = realBulkPut;
    engine.stopSync();
    expect(injected).toBe(true);
    const shared = JSON.parse(localStorage.getItem('libretv-tv-progress') || '{}');
    expect(Object.keys(shared).sort()).toEqual(['狂飙#2', '繁花#1'].sort());
    expect(shared['繁花#1'].slice(0, 2)).toEqual([900, 2400]);
    expect(JSON.parse(localStorage.getItem('libretv-tv-live-fav') || '[]')).toEqual(['zh:cctv-1']);
  });
});
