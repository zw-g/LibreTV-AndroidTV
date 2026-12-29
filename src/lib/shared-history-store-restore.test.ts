import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryValue } from './shared-history';

/**
 * 服务端的那份共享观看历史：从备份放回来、文件读不懂的时候，存不下 / 挪不开就让这次请求失败，文件原样留着，
 * 下次请求再试——从不把一份好好的文件当成坏的挪开，也从不拿一份空的顶上（v4 R1）。
 * 真的存储模块（进程内，临时目录）。
 */

const URL_A = 'https://a.example/api.php/provide/vod';
const URL_ADULT = 'https://adult.example/api.php/provide/vod';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-shared-history-r1-'));
  process.env.LIBRETV_DATA_DIR = dir;
  process.env.DEFAULT_SOURCES = JSON.stringify([
    { name: '普通源', url: URL_A },
    { name: '成人源', url: URL_ADULT, isAdult: true },
  ]);
  delete (globalThis as Record<string, unknown>).__libretvSharedHistory;
  vi.resetModules();
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LIBRETV_DATA_DIR;
  delete process.env.DEFAULT_SOURCES;
});

const storeModule = () => import('./shared-history-store');
const restart = async () => {
  delete (globalThis as Record<string, unknown>).__libretvSharedHistory;
  vi.resetModules();
  return storeModule();
};
const hv = (title: string, ep = 0, vodId = '1'): HistoryValue => ({ title, sourceKey: 'env_0', sourceUrl: URL_A, vodId, episodeIndex: ep, totalEpisodes: 30, playbackPosition: 100, duration: 2400 });
const shDir = () => path.join(dir, 'shared-history');
const storeFile = () => path.join(shDir(), 'store.json');
const tmpFile = () => `${storeFile()}.tmp`;
const setAside = () => fs.readdirSync(shDir()).filter((f) => f.startsWith('store.json.unreadable-'));
/** 存盘失败（磁盘满、只读、没权限都一样）：store.json.tmp 的位置上是个目录，打不开 */
const blockSave = () => fs.mkdirSync(tmpFile());
const unblockSave = () => fs.rmdirSync(tmpFile());
const liveOnDisk = () => {
  const disk = JSON.parse(fs.readFileSync(storeFile(), 'utf8')) as { h: Record<string, { del?: boolean }> };
  return Object.entries(disk.h)
    .filter(([, r]) => !r.del)
    .map(([k]) => k)
    .sort();
};
const warnings = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => String(c[0]));

/** TV A 共享了繁花、狂飙，又删了狂飙；主人这时备份；之后 A 又看了人世间 */
async function household() {
  const mod = await storeModule();
  const now = Date.now();
  const a0 = mod.syncBatch({ device: 'tv-a-0001', since: 0, now, seed: { h: [{ k: '繁花', v: hv('繁花', 2), ts: now - 9000 }, { k: '狂飙', v: hv('狂飙', 3, '2'), ts: now - 9000 }], p: [], f: [], r: [] } });
  const d = mod.syncBatch({ device: 'tv-a-0001', epoch: a0.epoch, since: a0.rev, now, ops: [{ kind: 'h', k: '狂飙', del: true, ts: now - 8000, base: a0.rev, seq: 1 }] });
  const backup = fs.readFileSync(storeFile(), 'utf8');
  const a2 = mod.syncBatch({ device: 'tv-a-0001', epoch: a0.epoch, since: d.rev, now, ops: [{ kind: 'h', k: '人世间', v: hv('人世间', 0, '3'), ts: now - 7000, base: d.rev, seq: 2 }] });
  return { now, a0, backup, rev: a2.rev };
}

describe('a restore noticed while the store cannot be saved (v4 R1)', () => {
  it('R1-restore-save-fails: the request fails; the restored file stays as it is, nothing is set aside or called corrupt; the next request that can save notices the restore', async () => {
    const h = await household();
    fs.writeFileSync(storeFile(), h.backup);
    blockSave();
    const mod = await restart();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => mod.pullChanges(0)).toThrow();
    expect(() => mod.pullChanges(h.rev, h.a0.epoch)).toThrow();
    expect(() => mod.syncBatch({ device: 'tv-b-0001', epoch: h.a0.epoch, since: 1, now: h.now, ops: [] })).toThrow();
    expect(fs.readFileSync(storeFile(), 'utf8')).toBe(h.backup);
    expect(setAside()).toEqual([]);
    expect(warnings(warn).filter((m) => m.includes('损坏'))).toEqual([]);
    // the disk can be written again: the restore is noticed now (new epoch, the backup's records)
    unblockSave();
    const g = mod.pullChanges(h.rev, h.a0.epoch);
    expect({ newEpoch: g.epoch !== h.a0.epoch, full: g.full, live: g.records.filter((r) => !r.del).map((r) => r.k) }).toEqual({ newEpoch: true, full: true, live: ['繁花'] });
    expect(JSON.parse(fs.readFileSync(storeFile(), 'utf8')).epoch).toBe(g.epoch);
    expect(setAside()).toEqual([]);
  });

  it('R1-consequence: after the failed requests, TV C (off since before the delete) cannot bring 狂飙 back, and 繁花 is still served', async () => {
    const h = await household();
    fs.writeFileSync(storeFile(), h.backup);
    blockSave();
    const mod = await restart();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => mod.pullChanges(0)).toThrow();
    unblockSave();
    const c = mod.syncBatch({ device: 'tv-c-0001', since: 0, now: h.now, seed: { h: [{ k: '狂飙', v: hv('狂飙', 3, '2'), ts: h.now - 9500 }], p: [], f: [], r: [] } });
    expect(c.records.filter((r) => !r.del).map((r) => r.k)).toEqual(['繁花']);
    expect(liveOnDisk()).toEqual(['繁花']);
    expect((JSON.parse(fs.readFileSync(storeFile(), 'utf8')).h['狂飙'] as { del?: boolean }).del).toBe(true);
  });

  it('R1-control: the same restore with a writable folder keeps the backup’s delete of 狂飙 and serves 繁花', async () => {
    const h = await household();
    fs.writeFileSync(storeFile(), h.backup);
    const mod = await restart();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const served = mod.pullChanges(0);
    expect(served.records.filter((r) => !r.del).map((r) => r.k)).toEqual(['繁花']);
    const c = mod.syncBatch({ device: 'tv-c-0001', since: 0, now: h.now, seed: { h: [{ k: '狂飙', v: hv('狂飙', 3, '2'), ts: h.now - 9500 }], p: [], f: [], r: [] } });
    expect(c.records.filter((r) => !r.del).map((r) => r.k)).toEqual(['繁花']);
    expect(liveOnDisk()).toEqual(['繁花']);
    expect((JSON.parse(fs.readFileSync(storeFile(), 'utf8')).h['狂飙'] as { del?: boolean }).del).toBe(true);
  });
});

describe('a store file that cannot be read as a store and cannot be set aside (v4 R1, the rename fails)', () => {
  it('the request fails and the file stays; no empty store is kept that a later write would put over it; once it can be moved, it is set aside and the store starts empty', async () => {
    fs.mkdirSync(shDir(), { recursive: true });
    fs.writeFileSync(storeFile(), '{ not json');
    const mod = await storeModule();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realRename = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      // the folder cannot be written: setting the file aside fails (EACCES); so would a save
      if (String(from) === storeFile() || String(to) === storeFile()) throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
      realRename(from, to);
    });
    const now = Date.now();
    const seed = (title: string) => ({ device: 'tv-a-0001', since: 0, now, seed: { h: [{ k: title, v: hv(title), ts: now - 1000 }], p: [], f: [], r: [] } });
    expect(() => mod.pullChanges(0)).toThrow(/EACCES/);
    expect(() => mod.syncBatch(seed('繁花'))).toThrow(/EACCES/);
    // the folder can be written again, but nothing has read the file since: a write must not put an empty store over it
    rename.mockRestore();
    const res = mod.syncBatch(seed('狂飙'));
    expect(setAside()).toHaveLength(1);
    expect(fs.readFileSync(path.join(shDir(), setAside()[0]), 'utf8')).toBe('{ not json');
    expect(res.records.map((r) => r.k)).toEqual(['狂飙']);
    expect(liveOnDisk()).toEqual(['狂飙']);
    expect(warnings(warn).some((m) => m.includes('损坏'))).toBe(true);
  });

  it('a file that vanished between the read and the move: the store starts empty as before', async () => {
    fs.mkdirSync(shDir(), { recursive: true });
    fs.writeFileSync(storeFile(), '{ not json');
    const mod = await storeModule();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === storeFile() && String(to).includes('.unreadable-')) {
        fs.rmSync(storeFile());
        throw Object.assign(new Error('ENOENT: no such file or directory, rename'), { code: 'ENOENT' });
      }
      realRename(from, to);
    });
    const g = mod.pullChanges(0);
    expect({ full: g.full, records: g.records.length }).toEqual({ full: true, records: 0 });
  });
});
