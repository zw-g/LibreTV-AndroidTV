import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTE_SLACK_MS,
  HISTORY_CAP,
  RECENT_CAP,
  TOMBSTONE_TTL_MS,
  applyBatch,
  buildSeed,
  emptyStore,
  historyKey,
  pendingId,
  planApply,
  progressKey,
  prune,
  pull,
  type HistoryRow,
  type HistoryValue,
  type LocalData,
  type Seed,
  type SourceClass,
  type Store,
  type SyncOp,
  type TitleProgressMap,
} from './shared-history';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** 服务端时钟的起点 */
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const URL_A = 'https://a.example/api.php/provide/vod';
const URL_B = 'https://b.example/api.php/provide/vod';
const URL_ADULT = 'https://adult.example/api.php/provide/vod';

let seqCounter = 0;

function hv(title: string, over: Partial<HistoryValue> = {}): HistoryValue {
  return {
    title,
    sourceKey: 'env_0',
    sourceUrl: URL_A,
    vodId: '1',
    episodeIndex: 0,
    totalEpisodes: 30,
    playbackPosition: 0,
    duration: 0,
    ...over,
  };
}

function hOp(title: string, base: number, ts: number, over: Partial<HistoryValue> = {}): SyncOp {
  return { kind: 'h', k: historyKey(title), v: hv(title, over), base, ts, seq: ++seqCounter };
}

function pOp(title: string, ep: number, pos: number, base: number, ts: number, u = URL_A): SyncOp {
  return { kind: 'p', k: progressKey(title, ep), v: [pos, 2400], u, base, ts, seq: ++seqCounter };
}

function delOp(kind: 'h' | 'p' | 'f', k: string, base: number, ts: number): SyncOp {
  return { kind, k, del: true, base, ts, seq: ++seqCounter };
}

function clearOp(base: number, ts: number): SyncOp {
  return { kind: 'c', k: '', base, ts, seq: ++seqCounter };
}

/** 一台设备发一批改动；deviceNow 是这台设备的时钟（默认和服务端一致） */
function send(store: Store, device: string, ops: SyncOp[], opts: { now?: number; deviceNow?: number; seed?: Seed; adult?: boolean } = {}) {
  const now = opts.now ?? T0;
  return applyBatch(
    store,
    { device, now: opts.deviceNow ?? now, ops, seed: opts.seed },
    { now, isAdultUrl: opts.adult ? (u) => u.startsWith('https://adult.example') : undefined }
  );
}

const emptySeed = (): Seed => ({ h: [], p: [], f: [], r: [] });
const alive = (s: Store, kind: 'h' | 'p' | 'f' | 'r') => Object.keys(s[kind]).filter((k) => !s[kind][k].del);

function row(title: string, sourceKey: string, vodId: string, timestamp: number, over: Partial<HistoryValue> & { synced?: boolean } = {}): HistoryRow {
  return { ...hv(title, { sourceKey, vodId, ...over }), id: `${sourceKey}_${vodId}`, timestamp };
}

function local(over: Partial<LocalData> = {}): LocalData {
  return { rows: [], titleMap: {}, fav: [], recent: [], ...over };
}

describe('server order: revisions decide, not device clocks', () => {
  it('gives every accepted change the next revision; pull(since) returns only newer ones, in order', () => {
    const s = emptyStore('e1');
    expect(send(s, 'A', [hOp('繁花', 0, T0)]).acks).toEqual({ [seqCounter]: true });
    send(s, 'B', [hOp('狂飙', 1, T0 + 1000)]);
    expect(s.rev).toBe(2);
    const p = pull(s, 1, 'e1');
    expect(p.full).toBe(false);
    expect(p.records.map((r) => [r.k, r.rev])).toEqual([[historyKey('狂飙'), 2]]);
    const all = pull(s, 0, 'e1');
    expect(all.full).toBe(true);
    expect(all.records.map((r) => r.k).sort()).toEqual([historyKey('狂飙'), historyKey('繁花')].sort());
  });

  it('lets a device that had seen the current record win even when its own clock is far behind', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0, { episodeIndex: 1 })]);
    // B 的钟慢了 3 小时，而且这条改动的本地时间还要更早：但它是看过 rev 1 之后才改的（base 1）
    const res = send(s, 'B', [hOp('繁花', 1, T0 - 4 * HOUR, { episodeIndex: 2 })], { now: T0 + MIN, deviceNow: T0 + MIN - 3 * HOUR });
    expect(Object.values(res.acks)).toEqual([true]);
    expect((s.h[historyKey('繁花')].v as HistoryValue).episodeIndex).toBe(2);
  });

  it('settles two changes made without seeing each other by skew-corrected time', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0 + MIN, { episodeIndex: 3 })], { now: T0 + MIN });
    // B 的钟慢 1 小时：本地 10 秒前的改动，换成服务端时间是 T0+110s，比 A 的新
    const now = T0 + 2 * MIN;
    const b = send(s, 'B', [hOp('繁花', 0, now - HOUR - 10_000, { episodeIndex: 4 })], { now, deviceNow: now - HOUR });
    expect(Object.values(b.acks)).toEqual([true]);
    // C 的钟快 1 小时：本地时间看着最新，换算后其实是 T0+30s，比 B 的旧 → 不收，回给 C 现在的记录
    const c = send(s, 'C', [hOp('繁花', 0, now + HOUR - 90_000, { episodeIndex: 9 })], { now, deviceNow: now + HOUR });
    expect(Object.values(c.acks)).toEqual([false]);
    expect(c.truth).toHaveLength(1);
    expect((c.truth[0].v as HistoryValue).episodeIndex).toBe(4);
    expect((s.h[historyKey('繁花')].v as HistoryValue).episodeIndex).toBe(4);
  });

  it('lets a device supersede its own earlier change', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0 + 10_000, { playbackPosition: 100 })]);
    send(s, 'A', [hOp('繁花', 0, T0 + 5_000, { playbackPosition: 50 })]);
    expect((s.h[historyKey('繁花')].v as HistoryValue).playbackPosition).toBe(50);
  });

  it('applies a replayed batch only once (its answer was lost) and answers it with the current records', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0)]);
    const batch = [clearOp(1, T0 + 1000), hOp('狂飙', 1, T0 + 2000)];
    send(s, 'A', batch, { now: T0 + 3000 });
    send(s, 'B', [hOp('漫长的季节', s.rev, T0 + 4000)], { now: T0 + 4000 });
    const rev = s.rev;
    const replay = send(s, 'A', batch, { now: T0 + 5000 });
    expect(s.rev).toBe(rev);
    expect(alive(s, 'h').sort()).toEqual([historyKey('漫长的季节'), historyKey('狂飙')].sort());
    expect(Object.values(replay.acks)).toEqual([true, true]);
    expect(replay.truth.map((r) => r.k)).toEqual([historyKey('狂飙')]);
  });
});

describe('deletes win over changes made without seeing them', () => {
  it('refuses a queued change from a device that was offline during the delete, and sends it the tombstone', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0)]);
    const queuedOnC = hOp('繁花', 1, T0 + 100_000, { playbackPosition: 600 }); // C 离线时攒下的
    send(s, 'A', [delOp('h', historyKey('繁花'), 1, T0 + 50_000)], { now: T0 + 60_000 });
    const res = send(s, 'C', [queuedOnC], { now: T0 + 200_000 });
    expect(Object.values(res.acks)).toEqual([false]);
    expect(res.truth[0]).toMatchObject({ kind: 'h', k: historyKey('繁花'), del: true });
    expect(alive(s, 'h')).toEqual([]);
    // C 拉到删除之后（base 2）又看了一次：这是新的观看，收
    const again = send(s, 'C', [hOp('繁花', 2, T0 + 300_000)], { now: T0 + 300_000 });
    expect(Object.values(again.acks)).toEqual([true]);
    expect(alive(s, 'h')).toEqual([historyKey('繁花')]);
  });

  it('does not block a device with its own delete', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0)]);
    send(s, 'A', [delOp('h', historyKey('繁花'), 1, T0 + 1000)]);
    const res = send(s, 'A', [hOp('繁花', 1, T0 + 2000)]);
    expect(Object.values(res.acks)).toEqual([true]);
  });

  it('clears history and progress (not live favourites); older changes stay out, the clearing device keeps its later ones', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0), hOp('狂飙', 0, T0), pOp('繁花', 1, 180, 0, T0), { kind: 'f', k: 'zh:cctv-5', base: 0, ts: T0, seq: ++seqCounter }]);
    const before = s.rev;
    const queuedOnA = pOp('狂飙', 0, 300, before, T0 + 5_000);
    send(s, 'B', [clearOp(before, T0 + 10_000), hOp('漫长的季节', before, T0 + 11_000)], { now: T0 + 12_000 });
    expect(alive(s, 'h')).toEqual([historyKey('漫长的季节')]);
    expect(alive(s, 'p')).toEqual([]);
    expect(alive(s, 'f')).toEqual(['zh:cctv-5']);
    const p = pull(s, before, 'e1');
    expect(p.clear).toMatchObject({ by: 'B' });
    expect(p.records.map((r) => r.k)).toEqual([historyKey('漫长的季节')]);
    const res = send(s, 'A', [queuedOnA], { now: T0 + 20_000 });
    expect(Object.values(res.acks)).toEqual([false]);
    expect(res.truth[0]).toMatchObject({ kind: 'p', k: progressKey('狂飙', 0), del: true });
  });

  it('keeps a stale copy in a first-sync seed out after a delete or a clear, but takes one watched later', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0)]);
    send(s, 'A', [delOp('h', historyKey('繁花'), 1, T0 + HOUR)], { now: T0 + HOUR });
    send(s, 'C', [], { now: T0 + 2 * HOUR, seed: { ...emptySeed(), h: [{ k: historyKey('繁花'), v: hv('繁花'), ts: T0 + 30 * MIN }] } });
    expect(alive(s, 'h')).toEqual([]);
    send(s, 'D', [], { now: T0 + 3 * HOUR, seed: { ...emptySeed(), h: [{ k: historyKey('繁花'), v: hv('繁花'), ts: T0 + 2 * HOUR }] } });
    expect(alive(s, 'h')).toEqual([historyKey('繁花')]);
    send(s, 'A', [clearOp(s.rev, T0 + 4 * HOUR)], { now: T0 + 4 * HOUR });
    send(s, 'E', [], {
      now: T0 + 5 * HOUR,
      seed: {
        ...emptySeed(),
        h: [
          { k: historyKey('狂飙'), v: hv('狂飙'), ts: T0 + 3 * HOUR },
          { k: historyKey('漫长的季节'), v: hv('漫长的季节'), ts: T0 + 4.5 * HOUR },
        ],
        p: [{ k: progressKey('狂飙', 0), v: [100, 2400], ts: T0 + 3 * HOUR }],
      },
    });
    expect(alive(s, 'h')).toEqual([historyKey('漫长的季节')]);
    expect(alive(s, 'p')).toEqual([]);
  });
});

describe('first sync: union of every device, one row per title, newest wins', () => {
  it('merges two devices (one with a clock an hour behind) into the union', () => {
    const s = emptyStore('e1');
    send(s, 'A', [], {
      seed: {
        ...emptySeed(),
        h: [
          { k: historyKey('繁花'), v: hv('繁花', { episodeIndex: 1 }), ts: T0 - 2 * DAY },
          { k: historyKey('狂飙'), v: hv('狂飙'), ts: T0 - DAY },
        ],
        p: [{ k: progressKey('繁花', 1), v: [180, 2400], ts: T0 - 2 * DAY }],
        f: ['zh:cctv-1'],
        r: ['zh:cctv-1', 'zh:cctv-13'],
      },
    });
    // B 的钟慢 1 小时：它记的「T0-1天-1小时」其实是 T0-1天，比 A 的繁花新
    send(s, 'B', [], {
      deviceNow: T0 - HOUR,
      seed: {
        ...emptySeed(),
        h: [
          { k: historyKey('繁花'), v: hv('繁花', { episodeIndex: 4, sourceKey: 'env_1', sourceUrl: URL_B }), ts: T0 - DAY - HOUR },
          { k: historyKey('漫长的季节'), v: hv('漫长的季节'), ts: T0 - 3 * DAY - HOUR },
        ],
        p: [{ k: progressKey('繁花', 1), v: [60, 2400], ts: T0 - 3 * DAY - HOUR }],
        f: ['zh:cctv-5', 'zh:cctv-1'],
        r: ['zh:cctv-5'],
      },
    });
    expect(alive(s, 'h').sort()).toEqual([historyKey('漫长的季节'), historyKey('狂飙'), historyKey('繁花')].sort());
    expect((s.h[historyKey('繁花')].v as HistoryValue).episodeIndex).toBe(4);
    expect(s.h[historyKey('繁花')].ts).toBe(T0 - DAY);
    // 进度：A 的更新（B 的那条更旧）
    expect(s.p[progressKey('繁花', 1)].v).toEqual([180, 2400]);
    const p = pull(s, 0, 'e1');
    expect(p.fav?.slice().sort()).toEqual(['zh:cctv-1', 'zh:cctv-5']);
    // 后来的设备带来的「最近看」排在已有的后面
    expect(p.recent).toEqual(['zh:cctv-1', 'zh:cctv-13', 'zh:cctv-5']);
  });

  it('builds the seed from local data: newest row per title, 18+ and unknown sources left out', () => {
    const classify = (key: string): SourceClass => (key === 'env_9' ? 'adult' : key === 'gone_1' ? 'unknown' : 'shared');
    const r = buildSeed(
      local({
        rows: [
          row('繁花', 'env_0', '1', T0 - 2 * HOUR, { episodeIndex: 1 }),
          row('繁花 ', 'env_1', '7', T0 - HOUR, { episodeIndex: 2 }),
          row('某成人片', 'env_9', '3', T0),
          row('删掉的源上的片', 'gone_1', '4', T0),
        ],
        fav: ['zh:cctv-1'],
        recent: ['zh:cctv-5', 'zh:cctv-1'],
      }),
      classify
    );
    expect(r.seed.h).toHaveLength(1);
    expect(r.seed.h[0]).toMatchObject({ k: historyKey('繁花'), ts: T0 - HOUR });
    expect((r.seed.h[0].v as HistoryValue).episodeIndex).toBe(2);
    expect(r.backupRows.map((x) => x.id).sort()).toEqual(['env_0_1', 'env_1_7']);
    expect(r.excluded).toMatchObject({ rows: 2 });
    expect(r.seed.f).toEqual(['zh:cctv-1']);
    expect(r.seed.r).toEqual(['zh:cctv-5', 'zh:cctv-1']);
  });

  it('shares old title progress only when a non-adult row of the same title vouches for it', () => {
    const classify = (key: string): SourceClass => (key === 'env_9' ? 'adult' : key === 'gone_1' ? 'unknown' : 'shared');
    const map: TitleProgressMap = {
      [progressKey('繁花', 1)]: [600, 2400, T0 - 2 * MIN], // 正在看的这集：比观看记录早一点
      [progressKey('繁花', 0)]: [2000, 2400, T0 - DAY], // 更早的一集
      [progressKey('繁花', 5)]: [100, 2400, T0 + ATTRIBUTE_SLACK_MS + MIN], // 比观看记录新太多：说不清是哪部
      [progressKey('没有观看记录', 0)]: [300, 2400, T0], // 18+ 专区里播的也是这样（不写观看记录）
      [progressKey('某成人片', 0)]: [300, 2400, T0],
      [progressKey('删掉的源上的片', 0)]: [300, 2400, T0],
    };
    const r = buildSeed(
      local({
        rows: [
          row('繁花', 'env_0', '1', T0, { episodeIndex: 1, playbackPosition: 600, duration: 2400 }),
          row('狂飙', 'env_0', '2', T0, { episodeIndex: 3, playbackPosition: 300, duration: 2400 }),
          row('看完了的', 'env_0', '5', T0, { episodeIndex: 0, playbackPosition: 2390, duration: 2400 }),
          row('某成人片', 'env_9', '3', T0),
          row('删掉的源上的片', 'gone_1', '4', T0),
        ],
        titleMap: map,
      }),
      classify
    );
    const shared = r.seed.p.map((x) => x.k).sort();
    expect(shared).toEqual([progressKey('狂飙', 3), progressKey('繁花', 0), progressKey('繁花', 1)].sort());
    // 狂飙第 4 集：进度表里没有，用观看记录里的位置补上
    expect(r.seed.p.find((x) => x.k === progressKey('狂飙', 3))?.v).toEqual([300, 2400]);
    expect(Object.keys(r.keepLocal).sort()).toEqual(
      [progressKey('繁花', 5), progressKey('没有观看记录', 0), progressKey('某成人片', 0), progressKey('删掉的源上的片', 0)].sort()
    );
    expect(Object.keys(r.shared).sort()).toEqual([progressKey('繁花', 0), progressKey('繁花', 1)].sort());
    expect(r.excluded.titleProgress).toBe(4);
  });
});

describe('caps', () => {
  it('keeps the newest HISTORY_CAP titles; evictions reach devices but never block a later change', () => {
    const s = emptyStore('e1');
    const h = Array.from({ length: HISTORY_CAP + 20 }, (_, i) => ({ k: historyKey(`片${i}`), v: hv(`片${i}`), ts: T0 - DAY + i * MIN }));
    send(s, 'A', [], { seed: { ...emptySeed(), h } });
    expect(alive(s, 'h')).toHaveLength(HISTORY_CAP);
    expect(s.h[historyKey('片0')]).toMatchObject({ del: true, cap: true });
    expect(s.h[historyKey(`片${HISTORY_CAP + 19}`)].del).toBeFalsy();
    const p = pull(s, 0, 'e1');
    expect(p.records.filter((r) => r.kind === 'h')).toHaveLength(HISTORY_CAP);
    // 一台很久没同步的设备又看了被挤掉的那部：收（挤掉不是用户删的）
    const res = send(s, 'B', [hOp('片0', 0, T0)]);
    expect(Object.values(res.acks)).toEqual([true]);
    expect(s.h[historyKey('片0')].del).toBeFalsy();
    expect(alive(s, 'h')).toHaveLength(HISTORY_CAP);
  });

  it('keeps the RECENT_CAP most recent channels in server order', () => {
    const s = emptyStore('e1');
    const ops: SyncOp[] = Array.from({ length: RECENT_CAP + 5 }, (_, i) => ({ kind: 'r', k: `ch${i}`, base: 0, ts: T0, seq: ++seqCounter }));
    send(s, 'A', ops);
    const p = pull(s, 0, 'e1');
    expect(p.recent).toHaveLength(RECENT_CAP);
    expect(p.recent?.[0]).toBe(`ch${RECENT_CAP + 4}`);
    expect(p.recent?.at(-1)).toBe('ch5');
  });
});

describe('18+ never reaches the store', () => {
  it('drops history on an 18+ source and progress from an 18+ line, in ops and in seeds', () => {
    const s = emptyStore('e1');
    const res = send(
      s,
      'A',
      [hOp('某成人片', 0, T0, { sourceUrl: URL_ADULT, sourceKey: 'env_9' }), pOp('某成人片', 0, 300, 0, T0, URL_ADULT), pOp('繁花', 0, 300, 0, T0)],
      {
        adult: true,
        seed: {
          ...emptySeed(),
          h: [{ k: historyKey('另一部'), v: hv('另一部', { sourceUrl: URL_ADULT + '/' }), ts: T0 }],
        },
      }
    );
    expect(Object.values(res.acks)).toEqual([false, false, true]);
    expect(alive(s, 'h')).toEqual([]);
    expect(alive(s, 'p')).toEqual([progressKey('繁花', 0)]);
    expect(JSON.stringify(s)).not.toContain('adult.example');
  });
});

describe('a broken client cannot do more than a working one (N4)', () => {
  it("a del that is not exactly true does not delete", () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0 - MIN)]);
    const res = send(s, 'B', [{ kind: 'h', k: historyKey('繁花'), del: 'false' as unknown as boolean, base: 1, ts: T0, seq: 1 }]);
    expect(res.acks).toEqual({ 1: false });
    expect(s.h[historyKey('繁花')].del).toBeUndefined();
  });

  it('a change number out of range is refused and does not make the server skip the device\'s later changes', () => {
    const s = emptyStore('e1');
    const big = send(s, 'C', [{ kind: 'f', k: 'zh:cctv-1', base: 0, ts: T0, seq: 1e15 }]);
    expect(big.acks).toEqual({ 1e15: false });
    const later = send(s, 'C', [{ kind: 'f', k: 'zh:cctv-5', base: 0, ts: T0, seq: 7 }]);
    expect(later.acks).toEqual({ 7: true });
    expect(Object.keys(s.f)).toEqual(['zh:cctv-5']);
  });

  it('a device clock that is absurd still keeps the seed (its shifted times are clamped into 2000..now)', () => {
    const s = emptyStore('e1');
    send(s, 'D', [], { deviceNow: 1e15, seed: { h: [{ k: historyKey('狂飙'), v: hv('狂飙'), ts: T0 - MIN }], p: [], f: [], r: [] } });
    expect(Object.keys(s.h)).toEqual([historyKey('狂飙')]);
    expect(s.h[historyKey('狂飙')].ts).toBe(Date.UTC(2000, 0, 1));
  });

  it('a TV whose clock reads 1970-01-02 (no network time yet) is shifted like any other: its 30-minute-old 狂飙 第13集 beats B’s 5-day-old 第4集 (N-b, F4)', () => {
    const s = emptyStore('e1');
    const tvNow = DAY;
    send(s, 'B', [], { seed: { h: [{ k: historyKey('狂飙'), v: hv('狂飙', { sourceKey: 'env_1', sourceUrl: URL_B, vodId: '9', episodeIndex: 3 }), ts: T0 - 5 * DAY }], p: [], f: [], r: [] } });
    send(s, 'C', [], { deviceNow: tvNow, seed: { h: [{ k: historyKey('狂飙'), v: hv('狂飙', { vodId: '7', episodeIndex: 12 }), ts: tvNow - 30 * MIN }], p: [], f: [], r: [] } });
    const r = s.h[historyKey('狂飙')];
    expect({ by: r.by, episode: (r.v as HistoryValue).episodeIndex + 1, ts: r.ts }).toEqual({ by: 'C', episode: 13, ts: T0 - 30 * MIN });
    // a clock that is not a positive number is not used
    const z = emptyStore('e1');
    send(z, 'D', [], { deviceNow: 0, seed: { h: [{ k: historyKey('繁花'), v: hv('繁花'), ts: T0 - HOUR }], p: [], f: [], r: [] } });
    expect(z.h[historyKey('繁花')].ts).toBe(T0 - HOUR);
  });
});

describe('tombstone pruning', () => {
  it('prunes old tombstones; a device behind the pruned range gets the full list and its stale changes are refused', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0), hOp('狂飙', 0, T0)]);
    send(s, 'A', [delOp('h', historyKey('繁花'), 2, T0 + MIN)], { now: T0 + MIN });
    const later = T0 + TOMBSTONE_TTL_MS + DAY;
    expect(prune(s, later)).toBe(true);
    expect(s.h[historyKey('繁花')]).toBeUndefined();
    expect(s.prunedRev).toBe(3);
    expect(pull(s, 2, 'e1').full).toBe(true);
    expect(pull(s, 3, 'e1').full).toBe(false);
    const res = send(s, 'C', [hOp('繁花', 2, T0 + 2 * MIN)], { now: later });
    expect(Object.values(res.acks)).toEqual([false]);
    // 首次同步带来的、比被清掉的删除记录还旧的条目：说不清当时删没删，不收
    send(s, 'D', [], { now: later, seed: { ...emptySeed(), h: [{ k: historyKey('繁花'), v: hv('繁花'), ts: T0 }] } });
    expect(alive(s, 'h')).toEqual([historyKey('狂飙')]);
  });

  it('answers with the full list for an unknown epoch or a revision from the future (server data reset)', () => {
    const s = emptyStore('e2');
    send(s, 'A', [hOp('繁花', 0, T0)]);
    expect(pull(s, 1, 'e1').full).toBe(true);
    expect(pull(s, 50, 'e2').full).toBe(true);
  });
});

describe('applying the server on a device', () => {
  const noPending = new Map<string, SyncOp>();
  const opts = (over: Partial<Parameters<typeof planApply>[2]> = {}) => ({
    me: 'B',
    pending: noPending,
    remapKey: (key: string, url?: string) => (url === URL_A ? 'sub_x_3' : key),
    classify: (key: string): SourceClass => (key === 'env_9' ? 'adult' : 'shared'),
    ...over,
  });

  it('replaces every local row of the title with the remote one, on this device\'s key for that source', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0, { sourceKey: 'env_0', sourceUrl: URL_A, vodId: '11', episodeIndex: 1 })]);
    const plan = planApply(local({ rows: [row('繁花', 'env_1', '22', T0 - DAY)] }), pull(s, 0, 'e1'), opts());
    expect(plan.rowsDelete).toEqual(['env_1_22']);
    expect(plan.rowsPut).toHaveLength(1);
    expect(plan.rowsPut[0]).toMatchObject({ id: 'sub_x_3_11', sourceKey: 'sub_x_3', episodeIndex: 1, timestamp: T0 });
    expect(plan.changed.h).toBe(true);
  });

  it('never removes or overwrites a row this device cannot share: a newer row on a source it does not know, an 18+ row (full list, update, delete)', () => {
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0 - DAY, { sourceKey: 'env_0', vodId: '11', episodeIndex: 3 })]);
    const mine = [row('繁花', 'env_7', '303', T0, { episodeIndex: 12 }), row('繁花', 'env_9', '5', T0 - 1)];
    const unknownOr18 = (key: string): SourceClass => (key === 'env_7' ? 'unknown' : key === 'env_9' ? 'adult' : 'shared');
    const full = planApply(local({ rows: mine }), pull(s, 0, 'e1'), opts({ classify: unknownOr18 }));
    expect(full.rowsDelete).toEqual([]);
    expect(full.rowsPut.map((r) => r.id)).toEqual(['sub_x_3_11']);
    send(s, 'A', [hOp('繁花', 1, T0 + MIN, { sourceKey: 'env_0', vodId: '11', episodeIndex: 4 })]);
    const update = planApply(local({ rows: [...mine, full.rowsPut[0]] }), pull(s, 1, 'e1'), opts({ classify: unknownOr18 }));
    expect(update.rowsDelete).toEqual([]);
    expect(update.rowsPut.map((r) => `${r.id} ${r.episodeIndex}`)).toEqual(['sub_x_3_11 4']);
    const del = planApply(local({ rows: [...mine, update.rowsPut[0]] }), { epoch: 'e1', rev: 9, full: false, records: [{ kind: 'h', k: '繁花', rev: 9, ts: T0 + 2 * MIN, by: 'A', del: true }] }, opts({ classify: unknownOr18 }));
    expect(del.rowsDelete).toEqual(['sub_x_3_11']);
    // a remote row that happens to land on the id of a row this device cannot share does not replace it
    const clash = planApply(local({ rows: [row('狂飙', 'env_7', '303', T0)] }), { epoch: 'e1', rev: 10, full: false, records: [{ kind: 'h', k: '狂飙', rev: 10, ts: T0 + 3 * MIN, by: 'A', v: { title: '狂飙', sourceKey: 'env_7', vodId: '303', episodeIndex: 1, totalEpisodes: 39, playbackPosition: 5, duration: 2400 } }] }, opts({ classify: unknownOr18 }));
    expect(clash.rowsDelete).toEqual([]);
    expect(clash.rowsPut).toEqual([]);
  });

  it('a row on a site this device does not know follows the server once its content has been there (synced): update, delete, clear, full list; without the mark it never moves (SF2, F1)', () => {
    const unknown = (): SourceClass => 'unknown';
    const s = emptyStore('e1');
    send(s, 'D', [hOp('繁花', 0, T0, { sourceKey: 'custom_1', vodId: '77', episodeIndex: 4 })]);
    const marked = row('繁花', 'custom_1', '77', T0 - DAY, { episodeIndex: 1, synced: true });
    const kept = row('狂飙', 'env_7', '303', T0 - DAY, { episodeIndex: 12 });
    const keptSameTitle = row('繁花', 'env_8', '9', T0 - DAY, { episodeIndex: 20 });
    const update = planApply(local({ rows: [marked, kept, keptSameTitle] }), pull(s, 0, 'e1'), opts({ classify: unknown, remapKey: (k: string) => k }));
    expect(update.rowsPut.map((r) => `${r.id} ${r.episodeIndex} ${r.synced}`)).toEqual(['custom_1_77 4 true']);
    expect(update.rowsDelete).toEqual([]);
    const del = planApply(local({ rows: [marked, kept, keptSameTitle] }), { epoch: 'e1', rev: 9, full: false, records: [{ kind: 'h', k: historyKey('繁花'), rev: 9, ts: T0 + MIN, by: 'D', del: true }] }, opts({ classify: unknown, remapKey: (k: string) => k }));
    expect(del.rowsDelete).toEqual(['custom_1_77']);
    const clear = planApply(local({ rows: [marked, kept, keptSameTitle] }), { epoch: 'e1', rev: 9, full: false, records: [], clear: { rev: 9, by: 'D' } }, opts({ classify: unknown, remapKey: (k: string) => k }));
    expect(clear.rowsDelete).toEqual(['custom_1_77']);
    expect(clear.progressOf).toEqual(['custom_1_77']);
    const full = planApply(local({ rows: [marked, kept, keptSameTitle] }), { epoch: 'e1', rev: 9, full: true, records: [] }, opts({ classify: unknown, remapKey: (k: string) => k }));
    expect(full.rowsDelete).toEqual(['custom_1_77']);
  });

  it('removes a title deleted elsewhere even with a local change pending, but not for a cap eviction, and skips its own deletes', () => {
    const rows = [row('繁花', 'env_0', '1', T0), row('狂飙', 'env_0', '2', T0), row('漫长的季节', 'env_0', '3', T0)];
    const pending = new Map<string, SyncOp>([
      [pendingId('h', historyKey('繁花')), hOp('繁花', 1, T0)],
      [pendingId('h', historyKey('狂飙')), hOp('狂飙', 1, T0)],
    ]);
    const remote = {
      epoch: 'e1',
      rev: 9,
      full: false,
      records: [
        { kind: 'h' as const, k: historyKey('繁花'), rev: 7, ts: T0, by: 'A', del: true },
        { kind: 'h' as const, k: historyKey('狂飙'), rev: 8, ts: T0, by: '', del: true, cap: true },
        { kind: 'h' as const, k: historyKey('漫长的季节'), rev: 9, ts: T0, by: 'B', del: true },
      ],
    };
    const plan = planApply(local({ rows }), remote, opts({ pending }));
    expect(plan.rowsDelete).toEqual(['env_0_1']);
  });

  it('does not overwrite a pending local change with an older remote value', () => {
    const titleMap: TitleProgressMap = { [progressKey('繁花', 1)]: [900, 2400, T0] };
    const pending = new Map<string, SyncOp>([[pendingId('p', progressKey('繁花', 1)), pOp('繁花', 1, 900, 1, T0)]]);
    const remote = {
      epoch: 'e1',
      rev: 5,
      full: false,
      records: [
        { kind: 'p' as const, k: progressKey('繁花', 1), rev: 5, ts: T0 - MIN, by: 'A', v: [180, 2400] as [number, number] },
        { kind: 'p' as const, k: progressKey('狂飙', 0), rev: 4, ts: T0 - MIN, by: 'A', v: [60, 2400] as [number, number] },
      ],
    };
    const plan = planApply(local({ titleMap }), remote, opts({ pending }));
    expect(plan.titleMap[progressKey('繁花', 1)]).toEqual([900, 2400, T0]);
    expect(plan.titleMap[progressKey('狂飙', 0)]).toEqual([60, 2400, T0 - MIN]);
  });

  it('applies a clear from another device to shared rows, shared progress and their per-line progress; rows it cannot share stay; ignores its own', () => {
    const l = local({ rows: [row('繁花', 'env_0', '1', T0), row('某成人片', 'env_9', '2', T0)], titleMap: { [progressKey('繁花', 0)]: [10, 2400, T0] } });
    const other = planApply(l, { epoch: 'e1', rev: 12, full: false, clear: { rev: 12, by: 'A' }, records: [] }, opts());
    expect(other.rowsDelete).toEqual(['env_0_1']);
    expect(other.titleMap).toEqual({});
    expect(other.progressOf).toEqual(['env_0_1']);
    const own = planApply(l, { epoch: 'e1', rev: 12, full: false, clear: { rev: 12, by: 'B' }, records: [] }, opts());
    expect(own.rowsDelete).toEqual([]);
    expect(own.progressOf).toEqual([]);
  });

  it('takes a full list as the truth: synced entries missing on the server go, local-only rows and pending changes stay', () => {
    const pending = new Map<string, SyncOp>([[pendingId('h', historyKey('新看的')), hOp('新看的', 3, T0)]]);
    const l = local({
      rows: [row('被删了的', 'env_0', '1', T0), row('某成人片', 'env_9', '2', T0), row('新看的', 'env_0', '3', T0), row('繁花', 'env_0', '4', T0)],
      titleMap: { [progressKey('被删了的', 0)]: [10, 2400, T0], [progressKey('新看的', 0)]: [20, 2400, T0] },
    });
    const s = emptyStore('e1');
    send(s, 'A', [hOp('繁花', 0, T0, { sourceKey: 'env_0', sourceUrl: URL_B, vodId: '4' }), pOp('繁花', 0, 30, 0, T0)]);
    const pendingP = new Map(pending);
    pendingP.set(pendingId('p', progressKey('新看的', 0)), pOp('新看的', 0, 20, 3, T0));
    const plan = planApply(l, pull(s, 0, 'e1'), opts({ pending: pendingP }));
    expect(plan.rowsDelete).toEqual(['env_0_1']);
    expect(Object.keys(plan.titleMap).sort()).toEqual([progressKey('新看的', 0), progressKey('繁花', 0)].sort());
  });

  it('follows the server for favourites and recent, keeping pending local changes on top', () => {
    const pending = new Map<string, SyncOp>([
      [pendingId('f', 'zh:cctv-13'), { kind: 'f', k: 'zh:cctv-13', base: 2, ts: T0, seq: ++seqCounter }],
      [pendingId('r', 'zh:cctv-13'), { kind: 'r', k: 'zh:cctv-13', base: 2, ts: T0, seq: ++seqCounter }],
    ]);
    const plan = planApply(
      local({ fav: ['zh:cctv-1', 'zh:cctv-13'], recent: ['zh:cctv-13', 'zh:cctv-1'] }),
      { epoch: 'e1', rev: 6, full: false, records: [], fav: ['zh:cctv-5'], recent: ['zh:cctv-5', 'zh:cctv-1'] },
      opts({ pending })
    );
    expect(plan.fav.slice().sort()).toEqual(['zh:cctv-13', 'zh:cctv-5']);
    expect(plan.recent).toEqual(['zh:cctv-13', 'zh:cctv-5', 'zh:cctv-1']);
    expect(plan.changed).toMatchObject({ f: true, r: true });
  });
});

describe('two TVs on different lines of one show settle without deleting each other\'s rows back and forth', () => {
  interface Device extends LocalData {
    id: string;
    lastRev: number;
    pending: Map<string, SyncOp>;
  }
  const device = (id: string): Device => ({ id, lastRev: 0, pending: new Map(), ...local() });

  /** 电视上的写法：起播写一条记录，同名的其他线路记录删掉（这一步只在本机，不产生同步改动） */
  function play(d: Device, title: string, sourceKey: string, vodId: string, ep: number, at: number) {
    const r = row(title, sourceKey, vodId, at, { episodeIndex: ep, sourceUrl: `https://${sourceKey}.example/api.php/provide/vod` });
    d.rows = [...d.rows.filter((x) => historyKey(x.title) !== historyKey(title)), r];
    const { id: _id, timestamp: _ts, ...v } = r;
    void _id;
    void _ts;
    const op: SyncOp = { kind: 'h', k: historyKey(title), v, base: d.lastRev, ts: at, seq: ++seqCounter };
    d.pending.set(pendingId('h', op.k), op);
  }

  function sync(s: Store, d: Device, now: number) {
    const ops = [...d.pending.values()];
    const res = applyBatch(s, { device: d.id, now, ops }, { now });
    for (const o of ops) if (d.pending.get(pendingId(o.kind, o.k))?.seq === o.seq) d.pending.delete(pendingId(o.kind, o.k));
    const p = pull(s, d.lastRev, s.epoch);
    const plan = planApply(d, p, { me: d.id, pending: d.pending, remapKey: (k) => k, classify: () => 'shared', truth: res.truth });
    const gone = new Set(plan.rowsDelete);
    d.rows = d.rows.filter((x) => !gone.has(x.id));
    for (const r of plan.rowsPut) d.rows = [...d.rows.filter((x) => x.id !== r.id), r];
    d.titleMap = plan.titleMap;
    d.fav = plan.fav;
    d.recent = plan.recent;
    d.lastRev = p.rev;
  }

  it('ends with one row per title on both, the same line, and no further revisions', () => {
    const s = emptyStore('e1');
    const a = device('A');
    const b = device('B');
    play(a, '繁花', 'lineA', '1', 1, T0);
    sync(s, a, T0);
    sync(s, b, T0 + 1000);
    expect(b.rows.map((r) => r.id)).toEqual(['lineA_1']);
    play(b, '繁花', 'lineB', '9', 2, T0 + 2000); // B 的抢线挑了另一条线路
    sync(s, b, T0 + 3000);
    sync(s, a, T0 + 4000);
    expect(a.rows.map((r) => [r.id, r.episodeIndex])).toEqual([['lineB_9', 2]]);
    const rev = s.rev;
    for (let i = 0; i < 4; i++) {
      sync(s, a, T0 + 10_000 + i);
      sync(s, b, T0 + 20_000 + i);
    }
    expect(s.rev).toBe(rev);
    expect(a.rows).toEqual(b.rows);
    expect(alive(s, 'h')).toEqual([historyKey('繁花')]);
  });
});
