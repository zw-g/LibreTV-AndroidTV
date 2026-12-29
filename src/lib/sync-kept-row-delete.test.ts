import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planApply, type HistoryRow, type HistoryValue } from './shared-history';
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
 * ✕ 和 撤销（观看历史面板 → db.ts removeHistory / upsertHistory → sync-queue）：
 * 这台留着的记录（从没上过服务端、这台又不能共享）只删、只恢复这台的，什么都不发（SF1、F2）；
 * 别的记录和以前一样：这部片各设备一起删、一起恢复。
 */

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const SOURCES = [
  { name: '普通一', url: URL_N1 },
  { name: '普通二', url: URL_N2 },
  { name: '[18+] 成人', url: URL_ADULT, isAdult: true },
];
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
  dir = tmpDataDir('kept-row-delete');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Srv = Awaited<ReturnType<typeof inProcessServer>>;

/** TV B 共享了 狂飙 第4集；TV A 有自己留着的 狂飙 第13集（源已经从片源文件里删掉）；A 做完首次同步 */
async function setup() {
  const g = browserGlobals();
  const now = Date.now();
  const srv = await inProcessServer(dir, SOURCES);
  const b0 = await srv.post({ device: 'tvBdevice01', since: 0, now, tv: true, seed: { h: [{ k: '狂飙', v: hv('狂飙', URL_N2, 3, 'env_1', '9'), ts: now - 5 * DAY }], p: [], f: [], r: [] } });
  const db = fakeDb();
  fake.db = db;
  const kept = { id: 'env_7_303', title: '狂飙', sourceKey: 'env_7', sourceUrl: URL_GONE, vodId: '303', episodeIndex: 12, totalEpisodes: 39, playbackPosition: 900, duration: 2600, timestamp: now - 30 * MIN };
  db.history.m.set(kept.id, { ...kept });
  vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
  const engine = await import('./sync-engine');
  const q = await import('./sync-queue');
  engine.startSync(envSourcesOf(SOURCES));
  await settle();
  const flush = async () => {
    g.setHidden(true);
    g.setHidden(false);
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
  };
  /** ✕ 在面板上：db.ts removeHistory 的那几行（它用真的 Dexie，这里换成内存表照做） */
  const remove = async (id: string) => {
    const existing = await db.history.get(id);
    if (existing) q.noteHistoryDelete(existing.title as string, existing as never);
    await db.history.delete(id);
    await settle();
  };
  /** 撤销：面板把删掉的那条交给 db.ts upsertHistory（合并、noteHistory 收了就标上、写表） */
  const restore = async (row: Record<string, unknown>) => {
    const merged = { ...row, timestamp: Date.now() };
    const took = q.noteHistory(merged as never, true);
    await db.history.put((took ? { ...merged, synced: true } : merged) as never);
    await settle();
  };
  /** TV B 从它首次同步之后拉一次，用到自己的 狂飙 第4集 上 */
  const bPlan = async (srv2: Srv) => {
    const pull = await (await srv2.fetchImpl(`/api/sync?since=${b0.json.rev}&epoch=${b0.json.epoch}`)).json();
    return planApply(
      { rows: [{ ...hv('狂飙', URL_N2, 3, 'env_1', '9'), id: 'env_1_9', timestamp: now - 5 * DAY } as HistoryRow], titleMap: {}, fav: [], recent: [] },
      pull,
      { me: 'tvBdevice01', pending: new Map(), remapKey: (k) => k, classify: () => 'shared' }
    );
  };
  return { srv, db, q, engine, kept, remove, restore, flush, bPlan };
}

describe('✕ and 撤销 on the row a TV kept stay on that TV (SF1, F2)', () => {
  it('✕ on A’s kept 狂飙 第13集: gone on A only; the server holds no delete; B keeps its 狂飙; 撤销 brings it back on A only', async () => {
    const t = await setup();
    const before = rowsOf(t.db);
    await t.remove('env_7_303');
    await t.flush();
    const afterDelete = rowsOf(t.db);
    const rec1 = t.srv.store().h['狂飙'] as { del?: boolean; by?: string };
    const plan1 = await t.bPlan(t.srv);
    await t.restore(t.kept);
    await t.flush();
    const afterUndo = rowsOf(t.db);
    const rec2 = t.srv.store().h['狂飙'] as { del?: boolean; by?: string };
    const plan2 = await t.bPlan(t.srv);
    t.engine.stopSync();
    expect(before).toEqual(['狂飙 第13集 env_7_303', '狂飙 第4集 env_1_9']);
    expect(afterDelete).toEqual(['狂飙 第4集 env_1_9']);
    expect({ del: rec1.del === true, by: rec1.by }).toEqual({ del: false, by: 'tvBdevice01' });
    expect(plan1.rowsDelete).toEqual([]);
    expect(afterUndo).toEqual(['狂飙 第13集 env_7_303', '狂飙 第4集 env_1_9']);
    expect({ del: rec2.del === true, by: rec2.by }).toEqual({ del: false, by: 'tvBdevice01' });
    expect(plan2.rowsDelete).toEqual([]);
    expect([...t.q.pendingOps().keys()]).toEqual([]);
  });

  it('✕ and 撤销 on the shared 狂飙 第4集 still delete and restore the title everywhere', async () => {
    const t = await setup();
    const shared = { ...(await t.db.history.get('env_1_9')) } as Record<string, unknown>;
    expect(shared.synced).toBe(true);
    await t.remove('env_1_9');
    await t.flush();
    const rec1 = t.srv.store().h['狂飙'] as { del?: boolean; by?: string };
    const plan1 = await t.bPlan(t.srv);
    await t.restore(shared);
    await t.flush();
    const rec2 = t.srv.store().h['狂飙'] as { del?: boolean; v?: HistoryValue };
    t.engine.stopSync();
    expect(rec1.del).toBe(true);
    expect(plan1.rowsDelete).toEqual(['env_1_9']);
    expect(rec2.del).not.toBe(true);
    expect(rec2.v).toMatchObject({ sourceUrl: URL_N2, episodeIndex: 3 });
    expect(rowsOf(t.db)).toEqual(['狂飙 第13集 env_7_303', '狂飙 第4集 env_1_9']);
  });

  it('a row that came from the server on a site this TV does not know: ✕ deletes it everywhere and 撤销 restores it everywhere; never a row on an 18+ site', async () => {
    const t = await setup();
    // the desktop shares 繁花 on a site only it has; A gets it
    const d0 = await t.srv.post({ device: 'desktopD01', since: 0, now: Date.now(), seed: { h: [{ k: '繁花', v: hv('繁花', URL_X, 1, 'custom_1', '77'), ts: Date.now() }], p: [], f: [], r: [] } });
    expect(d0.status).toBe(200);
    await t.flush();
    const fromServer = { ...(await t.db.history.get('custom_1_77')) } as Record<string, unknown>;
    expect(fromServer.synced).toBe(true);
    await t.remove('custom_1_77');
    await t.flush();
    const rec1 = t.srv.store().h['繁花'] as { del?: boolean };
    await t.restore(fromServer);
    await t.flush();
    const rec2 = t.srv.store().h['繁花'] as { del?: boolean; v?: HistoryValue };
    // a row on an 18+ site that is somehow marked is still never sent
    t.q.noteHistory({ ...hv('某成人片', URL_ADULT, 0, 'env_2', '5'), timestamp: Date.now(), synced: true } as never, true);
    await t.flush();
    t.engine.stopSync();
    expect(rec1.del).toBe(true);
    expect(rec2.del).not.toBe(true);
    expect(rec2.v).toMatchObject({ sourceUrl: URL_X, episodeIndex: 1 });
    expect(JSON.stringify(t.srv.store())).not.toContain('某成人片');
  });

  it('✕ on the kept row before this page knows which sites are normal (the engine not started yet): the delete is dropped when the engine starts, not sent', async () => {
    const t = await setup();
    t.engine.stopSync();
    // the page is opened again: a new page, the sync engine not started yet (the status check is still out)
    vi.resetModules();
    const q = await import('./sync-queue');
    const existing = await t.db.history.get('env_7_303');
    q.noteHistoryDelete(existing?.title as string, existing as never);
    await t.db.history.delete('env_7_303');
    expect([...q.pendingOps().keys()]).toEqual(['h:狂飙']);
    const engine = await import('./sync-engine');
    engine.startSync(envSourcesOf(SOURCES));
    await settle();
    await vi.advanceTimersByTimeAsync(16_000);
    await settle();
    engine.stopSync();
    const rec = t.srv.store().h['狂飙'] as { del?: boolean; by?: string };
    expect({ del: rec.del === true, by: rec.by }).toEqual({ del: false, by: 'tvBdevice01' });
    expect([...q.pendingOps().keys()]).toEqual([]);
    expect(rowsOf(t.db)).toEqual(['狂飙 第4集 env_1_9']);
  });
});
