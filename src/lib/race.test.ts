import { describe, expect, it } from 'vitest';
import {
  CLASS_STEP_MS,
  SETTLE_CAP_MS,
  SETTLE_GRACE_MS,
  classOf,
  isDefinitiveFailure,
  isSlow,
  parsePreference,
  rankLines,
  resultKey,
  settle,
  speedLabel,
  summarize,
} from './race';
import type { RaceResult } from './types';

const ok = (sourceKey: string, ms: number, height?: number, extra: Partial<RaceResult> = {}): RaceResult => ({
  sourceKey,
  vodId: '1',
  ok: true,
  ms,
  height,
  kbps: 20_000,
  ...extra,
});
const bad = (sourceKey: string, reason: RaceResult['reason']): RaceResult => ({ sourceKey, vodId: '1', ok: false, reason, error: 'x' });

describe('classOf', () => {
  it('按高度分档，裁边的片源也落在正确档位', () => {
    expect(classOf(2160)).toBe('4k');
    expect(classOf(1800)).toBe('4k');
    expect(classOf(1440)).toBe('1080');
    expect(classOf(1080)).toBe('1080');
    expect(classOf(960)).toBe('1080'); // 1920×960 裁边
    expect(classOf(720)).toBe('720');
    expect(classOf(608)).toBe('sd');
    expect(classOf(480)).toBe('sd');
    expect(classOf(undefined)).toBe('unknown');
    expect(classOf(0)).toBe('unknown');
  });
});

describe('rankLines', () => {
  it('自动：画质优先，档内按起播快慢', () => {
    const r = rankLines([ok('a', 3000, 720), ok('b', 2600, 1080), ok('c', 3400, 1080)]);
    expect(r.map((x) => x.sourceKey)).toEqual(['b', 'c', 'a']);
  });

  it('自动：高一档只值 CLASS_STEP_MS 的等待，慢太多就让给低一档', () => {
    const fast1080 = ok('fast1080', 2000, 1080);
    expect(rankLines([ok('k', 2000 + CLASS_STEP_MS - 100, 2160), fast1080])[0].sourceKey).toBe('k');
    expect(rankLines([ok('k', 2000 + CLASS_STEP_MS + 100, 2160), fast1080])[0].sourceKey).toBe('fast1080');
  });

  it('下载速度跟不上码率的线路往后排', () => {
    const slow = ok('slow', 1000, 1080, { kbps: 900 });
    expect(isSlow(slow)).toBe(true);
    expect(isSlow(ok('x', 1000, 1080, { kbps: 3000, bitrate: 2500 }))).toBe(true);
    expect(isSlow(ok('x', 1000, 1080, { kbps: 30_000, bitrate: 2500 }))).toBe(false);
    expect(rankLines([slow, ok('normal', 4000, 1080)])[0].sourceKey).toBe('normal');
  });

  it('指定档位：该档排最前，其余作为备选跟在后面', () => {
    const list = [ok('k', 2000, 2160), ok('h', 3000, 1080), ok('m', 1000, 720)];
    expect(rankLines(list, '720').map((x) => x.sourceKey)).toEqual(['m', 'k', 'h']);
    expect(rankLines(list, '1080')[0].sourceKey).toBe('h');
  });

  it('用户点进来的线路在差不多时优先', () => {
    const list = [ok('fast', 2000, 1080), ok('mine', 3000, 1080)];
    expect(rankLines(list)[0].sourceKey).toBe('fast');
    expect(rankLines(list, 'auto', { favor: 'mine:1' })[0].sourceKey).toBe('mine');
    // 差太多就不让了
    expect(rankLines([ok('fast', 1000, 1080), ok('mine', 4000, 1080)], 'auto', { favor: 'mine:1' })[0].sourceKey).toBe('fast');
  });

  it('失败的和已试过的线路不参与', () => {
    const a = ok('a', 1000, 1080);
    const list = [a, ok('b', 2000, 1080), bad('c', 'geo')];
    expect(rankLines(list, 'auto', { exclude: new Set([resultKey(a)]) }).map((x) => x.sourceKey)).toEqual(['b']);
  });
});

describe('settle', () => {
  const base = { total: 5, done: false, startedAt: 0 };

  it('还没有可播线路时继续等，全部失败后才给结论', () => {
    expect(settle({ ...base, results: [bad('a', 'geo')] }, 'auto', 5000)).toEqual({ settled: false });
    const all = settle({ ...base, done: true, results: [bad('a', 'geo')] }, 'auto', 5000);
    expect(all.settled).toBe(true);
    expect(all.pick).toBeUndefined();
  });

  it('自动：第一条可播线路到达后再等一小会儿看有没有更清晰的', () => {
    const p = { ...base, results: [ok('a', 2000, 720)], firstOkAt: 2000 };
    expect(settle(p, 'auto', 2000 + SETTLE_GRACE_MS - 1).settled).toBe(false);
    const s = settle(p, 'auto', 2000 + SETTLE_GRACE_MS);
    expect(s.settled).toBe(true);
    expect(s.pick?.sourceKey).toBe('a');
    // 宽限期内来了更清晰的，选它
    const better = settle({ ...p, results: [...p.results, ok('b', 3000, 1080)] }, 'auto', 2000 + SETTLE_GRACE_MS);
    expect(better.pick?.sourceKey).toBe('b');
  });

  it('自动：总时限到了就不再等', () => {
    const p = { ...base, startedAt: 0, results: [ok('a', 6800, 720)], firstOkAt: 6900 };
    expect(settle(p, 'auto', SETTLE_CAP_MS).settled).toBe(true);
  });

  it('全部回来了立刻给结论', () => {
    const s = settle({ ...base, total: 2, results: [ok('a', 3000, 720), ok('b', 2500, 1080)], firstOkAt: 2500 }, 'auto', 3001);
    expect(s).toMatchObject({ settled: true, pick: { sourceKey: 'b' } });
  });

  it('指定档位：该档第一条到达就开播，不等其余线路', () => {
    const s = settle({ ...base, results: [ok('a', 2000, 1080)], firstOkAt: 2000 }, '1080', 2001);
    expect(s).toMatchObject({ settled: true, pick: { sourceKey: 'a' } });
    // 该档还没出现：按自动规则等
    expect(settle({ ...base, results: [ok('a', 2000, 720)], firstOkAt: 2000 }, '1080', 2001).settled).toBe(false);
    // 全部回来了也没有该档：退回其它档最好的
    const fallback = settle({ ...base, done: true, results: [ok('a', 2000, 720)] }, '4k', 9000);
    expect(fallback.pick?.sourceKey).toBe('a');
  });
});

describe('summarize / labels', () => {
  it('按档位归类并统计失败原因', () => {
    const s = summarize([ok('a', 2000, 1080), ok('b', 1500, 1080), ok('c', 1000, 720), bad('d', 'geo'), bad('e', 'geo'), bad('f', 'network')]);
    expect(s.classes).toEqual(['1080', '720']);
    expect(s.byClass['1080']?.map((x) => x.sourceKey)).toEqual(['b', 'a']);
    expect(s.ok).toBe(3);
    expect(s.reasons).toEqual([
      { label: '地区限制', count: 2 },
      { label: '连不上', count: 1 },
    ]);
  });

  it('超时不算确定失败（可能只是慢），其它原因算', () => {
    expect(isDefinitiveFailure(bad('a', 'timeout'))).toBe(false);
    expect(isDefinitiveFailure(bad('a', 'geo'))).toBe(true);
    expect(isDefinitiveFailure(ok('a', 1000))).toBe(false);
  });

  it('文案', () => {
    expect(speedLabel(2634)).toBe('2.6 秒');
    expect(speedLabel(undefined)).toBe('');
    expect(parsePreference('1080')).toBe('1080');
    expect(parsePreference('auto')).toBe('auto');
    expect(parsePreference('xx')).toBeNull();
  });
});
