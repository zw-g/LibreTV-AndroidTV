import { beforeEach, describe, expect, it, vi } from 'vitest';
import { progressKey } from './shared-history';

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

beforeEach(() => {
  (globalThis as Record<string, unknown>).localStorage = new MemoryStorage();
  vi.resetModules();
});

const modules = async () => ({ q: await import('./sync-queue'), tp: await import('./title-progress') });
const read = (key: string) => JSON.parse(localStorage.getItem(key) || '{}');

describe('title progress: 18+ is kept out of the shared map at write time', () => {
  it('writes normal progress to the shared map and queues it; adult progress stays local and is never queued', async () => {
    const { q, tp } = await modules();
    tp.writeTitleProgress('繁花', 1, 180, 2400, { adult: false, sourceUrl: 'https://a.example/api.php/provide/vod' });
    tp.writeTitleProgress('某成人片', 0, 300, 1800, { adult: true, sourceUrl: 'https://adult.example/api.php/provide/vod' });
    expect(Object.keys(read(tp.SHARED_PROGRESS_KEY))).toEqual([progressKey('繁花', 1)]);
    expect(Object.keys(read(tp.LOCAL_PROGRESS_KEY))).toEqual([progressKey('某成人片', 0)]);
    const ops = [...q.pendingOps().values()];
    expect(ops.map((o) => o.k)).toEqual([progressKey('繁花', 1)]);
    expect(JSON.stringify(ops)).not.toContain('adult.example');
    expect(localStorage.getItem(q.SYNC_STATE_KEY) ?? '').not.toContain('某成人片');
  });

  it('reads adult progress only from the local map and normal progress from the shared map first', async () => {
    const { tp } = await modules();
    tp.writeTitleProgress('繁花', 1, 180, 2400, { adult: false });
    localStorage.setItem(tp.LOCAL_PROGRESS_KEY, JSON.stringify({ [progressKey('繁花', 1)]: [999, 2400, 1], [progressKey('旧片', 0)]: [60, 2400, 1] }));
    expect(tp.readTitleProgress('繁花', 1, { adult: false })).toBe(180);
    expect(tp.readTitleProgress('繁花', 1, { adult: true })).toBe(999);
    expect(tp.readTitleProgress('旧片', 0, { adult: false })).toBe(60);
    expect(tp.readTitleProgress('没看过', 0, { adult: false })).toBe(0);
  });

  it('resumes from the shared title position when sharing is on, and from the larger of the two as before when it is off', async () => {
    const { tp } = await modules();
    // 开着共享：按片名记的是各设备里最新的一次，哪怕比这条线路自己记的靠前（别的电视从头重看了）
    expect(tp.resumePosition(180, 1200, true)).toBe(180);
    expect(tp.resumePosition(0, 1200, true)).toBe(1200);
    // 关着：和以前一样取较大的
    expect(tp.resumePosition(180, 1200, false)).toBe(1200);
    expect(tp.resumePosition(300, 0, false)).toBe(300);
    expect(tp.resumePosition(0, 0, false)).toBe(0);
  });

  it('drops an episode watched to its last 30 seconds and queues that delete once', async () => {
    const { q, tp } = await modules();
    tp.writeTitleProgress('繁花', 1, 180, 2400, { adult: false });
    tp.writeTitleProgress('繁花', 1, 2380, 2400, { adult: false });
    tp.writeTitleProgress('繁花', 1, 2390, 2400, { adult: false });
    expect(read(tp.SHARED_PROGRESS_KEY)).toEqual({});
    const ops = [...q.pendingOps().values()];
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'p', k: progressKey('繁花', 1), del: true });
  });
});

describe('a paused player that leaves does not write its old position again', () => {
  it('skips a resume point it already wrote at the same position (cleared or overwritten by another device meanwhile)', async () => {
    const { q, tp } = await modules();
    const id = progressKey('流浪地球2', 0);
    tp.writeTitleProgress('流浪地球2', 0, 405, 7200, { adult: false });
    const sent = [...q.pendingOps().values()];
    q.ackOps(sent, Object.fromEntries(sent.map((o) => [o.seq, true])));
    // another device cleared everything; this one applied it while its player sat paused at 405
    tp.writeProgressMap(tp.SHARED_PROGRESS_KEY, {});
    // leaving the player reports the same position once more
    tp.writeTitleProgress('流浪地球2', 0, 405.6, 7200, { adult: false });
    expect(read(tp.SHARED_PROGRESS_KEY)).toEqual({});
    expect(q.pendingOps().size).toBe(0);
    // watching on is new: written again
    tp.writeTitleProgress('流浪地球2', 0, 412, 7200, { adult: false });
    expect(read(tp.SHARED_PROGRESS_KEY)[id][0]).toBe(412);
    expect([...q.pendingOps().keys()]).toEqual([`p:${id}`]);
  });

  it('updates a history row only for the episode this player is on, and only when its own position moved', async () => {
    const { tp } = await modules();
    const row = { episodeIndex: 2, playbackPosition: 247, duration: 2744 };
    // another device moved the show to episode 3; this player still sits on episode 2
    expect(tp.historyProgressChanged('env_12_1', row, 1, 200, 2744)).toBe(false);
    // same episode, moved: update
    expect(tp.historyProgressChanged('env_12_1', row, 2, 300, 2744)).toBe(true);
    // the same position reported again (pause, then leaving the player): no second write
    expect(tp.historyProgressChanged('env_12_1', { ...row, playbackPosition: 600 }, 2, 300.5, 2744)).toBe(false);
    // no row (replaced by another device's row on another line): nothing to update
    expect(tp.historyProgressChanged('env_12_1', undefined, 2, 320, 2744)).toBe(false);
    // unchanged against the row itself
    expect(tp.historyProgressChanged('env_9_1', { ...row, playbackPosition: 330 }, 2, 331, 2744)).toBe(false);
  });
});

describe('change queue', () => {
  it('keeps one op per key (the latest, with the revision seen when it was made) and increasing seqs', async () => {
    const { q } = await modules();
    q.setSyncPosition({ rev: 7 });
    q.noteTitleProgress(progressKey('繁花', 1), 100, 2400);
    q.setSyncPosition({ rev: 9 });
    q.noteTitleProgress(progressKey('繁花', 1), 112, 2400);
    q.noteLiveFav('zh:cctv-5', true);
    const ops = [...q.pendingOps().values()].sort((a, b) => a.seq - b.seq);
    expect(ops.map((o) => [o.kind, o.k, o.base])).toEqual([
      ['p', progressKey('繁花', 1), 9],
      ['f', 'zh:cctv-5', 9],
    ]);
    expect((ops[0].v as number[])[0]).toBe(112);
    expect(ops[1].seq).toBeGreaterThan(ops[0].seq);
  });

  it('lets a clear replace the history and progress changes queued before it, but not later ones or live ones', async () => {
    const { q } = await modules();
    const row = { title: '繁花', sourceKey: 'env_0', vodId: '1', episodeIndex: 0, totalEpisodes: 30, playbackPosition: 0, duration: 0, timestamp: 1 };
    q.noteHistory(row);
    q.noteTitleProgress(progressKey('繁花', 0), 100, 2400);
    q.noteLiveRecent('zh:cctv-1');
    q.noteHistoryClear();
    q.noteHistory({ ...row, title: '狂飙' });
    expect([...q.pendingOps().keys()].sort()).toEqual(['c:', 'h:狂飙', 'r:zh:cctv-1']);
  });

  it('does not queue history on a source the classifier calls 18+ or unknown', async () => {
    const { q } = await modules();
    q.setSyncClassifier((key) => (key === 'env_9' ? 'adult' : key === 'gone' ? 'unknown' : 'shared'));
    const row = { title: '片', sourceKey: 'env_9', vodId: '1', episodeIndex: 0, totalEpisodes: 1, playbackPosition: 0, duration: 0, timestamp: 1 };
    q.noteHistory(row);
    q.noteHistory({ ...row, title: '另一部', sourceKey: 'gone' });
    q.noteHistory({ ...row, title: '普通片', sourceKey: 'env_0' });
    expect([...q.pendingOps().keys()]).toEqual(['h:普通片']);
  });

  it('records nothing once the server says sharing is off, and keeps no sync state on the device', async () => {
    const { q } = await modules();
    q.setSyncPosition({ rev: 12, epoch: 'e1', seeded: true });
    q.noteLiveFav('zh:cctv-1', true);
    q.setSyncEnabled(false);
    q.noteLiveFav('zh:cctv-5', true);
    q.noteHistoryClear();
    expect(localStorage.getItem(q.SYNC_STATE_KEY)).toBeNull();
    expect(q.pendingOps().size).toBe(0);
    expect(q.syncState()).toMatchObject({ seeded: false, rev: 0 });
    expect(localStorage.getItem(q.SYNC_STATE_KEY)).toBeNull();
  });

  it('writes nothing for sync on a device that never synced when sharing is off (as before the feature)', async () => {
    const { q, tp } = await modules();
    q.setSyncEnabled(false);
    tp.writeTitleProgress('繁花', 1, 180, 2400, { adult: false });
    q.requestSyncFlush();
    expect(localStorage.getItem(q.SYNC_STATE_KEY)).toBeNull();
  });

  it('removes an acked op only if it was not changed again while the request was in flight', async () => {
    const { q } = await modules();
    q.noteTitleProgress(progressKey('繁花', 0), 100, 2400);
    q.noteLiveFav('zh:cctv-1', true);
    const sent = [...q.pendingOps().values()];
    q.noteTitleProgress(progressKey('繁花', 0), 112, 2400);
    q.ackOps(sent, Object.fromEntries(sent.map((o) => [o.seq, true])));
    const left = [...q.pendingOps().values()];
    expect(left).toHaveLength(1);
    expect((left[0].v as number[])[0]).toBe(112);
  });

  it('survives a restart: device id, position and queued changes come back from storage', async () => {
    let { q } = await modules();
    q.setSyncPosition({ rev: 5, epoch: 'e1', seeded: true });
    q.noteLiveFav('zh:cctv-1', true);
    q.saveSyncState();
    const device = q.syncState().device;
    vi.resetModules();
    ({ q } = await modules());
    expect(q.syncState()).toMatchObject({ device, rev: 5, epoch: 'e1', seeded: true });
    expect([...q.pendingOps().keys()]).toEqual(['f:zh:cctv-1']);
  });
});

describe('two pages of one device share one queue (two tabs, or a page restored from the back-forward cache)', () => {
  /** another page of the same browser: its own copy of the module, the same localStorage */
  const anotherPage = async () => {
    vi.resetModules();
    return import('./sync-queue');
  };
  const stored = () => JSON.parse(localStorage.getItem('libretv-sync') || '{}') as { seq: number; rev: number; ops: { k: string; seq: number }[] };

  it('never hands out a change number twice and keeps the other page’s queued changes', async () => {
    const p1 = await import('./sync-queue');
    p1.noteLiveFav('zh:cctv-1', true);
    const p2 = await anotherPage();
    p2.noteLiveFav('zh:cctv-2', true);
    // page 1 again: a reused number would make the server take it for a resend and drop it
    p1.noteLiveFav('zh:cctv-3', true);
    p1.saveSyncState();
    p2.saveSyncState();
    expect(stored().ops.map((o) => [o.k, o.seq])).toEqual([
      ['zh:cctv-1', 1],
      ['zh:cctv-2', 2],
      ['zh:cctv-3', 3],
    ]);
    expect(stored().seq).toBe(3);
    expect([...p2.pendingOps().keys()]).toEqual(['f:zh:cctv-1', 'f:zh:cctv-2', 'f:zh:cctv-3']);
  });

  it('does not write an older page’s copy over newer progress when that page leaves', async () => {
    const old = await import('./sync-queue');
    old.setSyncPosition({ rev: 10, epoch: 'e1', seeded: true });
    const cur = await anotherPage();
    cur.setSyncPosition({ rev: 50 });
    cur.noteHistoryDelete('繁花');
    // the old page is hidden or leaves: it saves what it holds
    old.saveSyncState();
    expect(stored().rev).toBe(50);
    expect(stored().ops.map((o) => o.k)).toEqual(['繁花']);
    // and its next change continues after the newer page's numbers
    old.noteHistoryDelete('狂飙');
    expect(stored().ops.map((o) => [o.k, o.seq])).toEqual([
      ['繁花', 1],
      ['狂飙', 2],
    ]);
  });
});

describe('the queue stays small while the server cannot be reached (N2)', () => {
  it('keeps at most the 30 newest 最近看 changes (the list itself holds 30)', async () => {
    const { q } = await modules();
    for (let i = 0; i < 50; i++) q.noteLiveRecent(`zh:ch-${i}`);
    q.noteLiveFav('zh:ch-fav', true);
    const ops = [...q.pendingOps().values()];
    const recent = ops.filter((o) => o.kind === 'r').map((o) => o.k);
    expect(recent).toHaveLength(30);
    expect(recent).toEqual(Array.from({ length: 30 }, (_, i) => `zh:ch-${i + 20}`));
    expect(ops.filter((o) => o.kind === 'f')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(q.SYNC_STATE_KEY) || '{}').ops).toHaveLength(31);
  });
});
