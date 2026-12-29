import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HistoryValue } from './shared-history';

const URL_A = 'https://a.example/api.php/provide/vod';
const URL_ADULT = 'https://adult.example/api.php/provide/vod';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-shared-history-'));
  process.env.LIBRETV_DATA_DIR = dir;
  process.env.DEFAULT_SOURCES = JSON.stringify([
    { name: '普通源', url: URL_A },
    { name: '成人源', url: URL_ADULT, isAdult: true },
  ]);
  delete (globalThis as Record<string, unknown>).__libretvSharedHistory;
  vi.resetModules();
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.LIBRETV_DATA_DIR;
  delete process.env.DEFAULT_SOURCES;
  delete process.env.SHARED_HISTORY;
});

const storeModule = () => import('./shared-history-store');
const hv = (title: string, sourceUrl = URL_A): HistoryValue => ({
  title,
  sourceKey: 'env_0',
  sourceUrl,
  vodId: '1',
  episodeIndex: 1,
  totalEpisodes: 30,
  playbackPosition: 180,
  duration: 2400,
});
const files = (sub: string) => (fs.existsSync(path.join(dir, sub)) ? fs.readdirSync(path.join(dir, sub)) : []);

describe('shared history store on disk', () => {
  it('writes the first-sync backup to its own file (18+ rows left out) and the merged store atomically', async () => {
    const { syncBatch } = await storeModule();
    const now = Date.now();
    const res = syncBatch({
      device: 'tv-a',
      since: 0,
      now,
      tv: true,
      seed: { h: [{ k: '繁花', v: hv('繁花'), ts: now - 1000 }], p: [], f: ['zh:cctv-1'], r: [] },
      backup: {
        history: [
          { ...hv('繁花'), id: 'env_0_1', timestamp: now - 1000 },
          { ...hv('某成人片', `${URL_ADULT}/`), id: 'env_1_2', timestamp: now },
        ],
        fav: ['zh:cctv-1'],
      },
    });
    expect(res.snapshot).toMatch(/tv-a\.json$/);
    const snap = JSON.parse(fs.readFileSync(path.join(dir, 'shared-history', 'snapshots', res.snapshot!), 'utf8'));
    expect(snap).toMatchObject({ device: 'tv-a', tv: true, fav: ['zh:cctv-1'] });
    expect(snap.history.map((r: { title: string }) => r.title)).toEqual(['繁花']);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'shared-history', 'store.json'), 'utf8'));
    expect(Object.keys(stored.h)).toEqual(['繁花']);
    expect(files('shared-history').filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(res.full).toBe(true);
    expect(res.records.map((r) => r.k)).toEqual(['繁花']);
  });

  it('refuses an 18+ change that a device sends by mistake', async () => {
    const { syncBatch } = await storeModule();
    const first = syncBatch({ device: 'tv-a', since: 0, now: Date.now(), seed: { h: [], p: [], f: [], r: [] } });
    const res = syncBatch({
      device: 'tv-a',
      epoch: first.epoch,
      since: first.rev,
      now: Date.now(),
      ops: [{ kind: 'h', k: '某成人片', v: hv('某成人片', URL_ADULT), ts: Date.now(), base: first.rev, seq: 1 }],
    });
    expect(res.acks).toEqual({ 1: false });
    expect(fs.readFileSync(path.join(dir, 'shared-history', 'store.json'), 'utf8')).not.toContain('adult.example');
  });

  it('asks a device to seed again when the server copy was reset under it', async () => {
    let mod = await storeModule();
    const first = mod.syncBatch({ device: 'tv-b', since: 0, now: Date.now(), seed: { h: [{ k: '繁花', v: hv('繁花'), ts: Date.now() }], p: [], f: [], r: [] } });
    fs.rmSync(path.join(dir, 'shared-history', 'store.json'));
    delete (globalThis as Record<string, unknown>).__libretvSharedHistory;
    vi.resetModules();
    mod = await storeModule();
    const res = mod.syncBatch({
      device: 'tv-b',
      epoch: first.epoch,
      since: first.rev,
      now: Date.now(),
      ops: [{ kind: 'h', k: '狂飙', v: hv('狂飙'), ts: Date.now(), base: first.rev, seq: 2 }],
    });
    expect(res.reseed).toBe(true);
    expect(res.epoch).not.toBe(first.epoch);
    expect(fs.existsSync(path.join(dir, 'shared-history', 'store.json'))).toBe(false);
  });

  it('keeps an unreadable store file aside and starts a new copy', async () => {
    fs.mkdirSync(path.join(dir, 'shared-history'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'shared-history', 'store.json'), '{ not json');
    const { syncBatch } = await storeModule();
    const res = syncBatch({ device: 'tv-c', since: 0, now: Date.now(), seed: { h: [{ k: '繁花', v: hv('繁花'), ts: Date.now() }], p: [], f: [], r: [] } });
    expect(res.records).toHaveLength(1);
    expect(files('shared-history').some((f) => f.startsWith('store.json.unreadable-'))).toBe(true);
  });

  it('reads the off switch SHARED_HISTORY', async () => {
    const { isSharedHistoryEnabled } = await storeModule();
    expect(isSharedHistoryEnabled()).toBe(true);
    for (const v of ['0', 'off', 'false', 'OFF']) {
      process.env.SHARED_HISTORY = v;
      expect(isSharedHistoryEnabled()).toBe(false);
    }
    process.env.SHARED_HISTORY = '1';
    expect(isSharedHistoryEnabled()).toBe(true);
  });

  it("writes only what it can vouch for from an older client's backup: no per-line progress, no row without a source address, one count of rows left out (B2, N4, N13)", async () => {
    const { syncBatch } = await storeModule();
    const now = Date.now();
    const res = syncBatch({
      device: 'tv-a',
      since: 0,
      now,
      seed: { h: [{ k: '繁花', v: hv('繁花'), ts: now - 1000 }], p: [], f: [], r: [] },
      backup: {
        history: [
          { ...hv('繁花'), id: 'env_0_1', timestamp: now - 1000 },
          { title: '旧片', sourceKey: 'env_1', vodId: '2', episodeIndex: 0, totalEpisodes: 1, playbackPosition: 1, duration: 9, id: 'env_1_2', timestamp: now },
        ],
        progress: [{ key: 'env_0_1_0', position: 60, duration: 2400, updatedAt: now }],
        titleProgress: { '繁花#1': [180, 2400, now - 1000] },
      },
      excluded: { adultRows: 1, unknownRows: 2, localProgress: 3, progressRows: 4, anything: { titles: ['任意内容'] } },
    });
    const snap = JSON.parse(fs.readFileSync(path.join(dir, 'shared-history', 'snapshots', res.snapshot!), 'utf8'));
    expect(snap.history.map((r: { id: string }) => r.id)).toEqual(['env_0_1']);
    expect(snap.progress).toBeUndefined();
    expect(snap.titleProgress).toEqual({ '繁花#1': [180, 2400, now - 1000] });
    expect(snap.excluded).toEqual({ rows: 3, titleProgress: 3 });
  });

  it('refuses a history value without a source address: its 18+ flag cannot be checked (B2)', async () => {
    const { syncBatch } = await storeModule();
    const now = Date.now();
    const noUrl = { title: '旧片', sourceKey: 'env_1', vodId: '2', episodeIndex: 0, totalEpisodes: 1, playbackPosition: 1, duration: 9 };
    const first = syncBatch({ device: 'tv-a', since: 0, now, seed: { h: [{ k: '旧片', v: noUrl, ts: now - 1000 }], p: [], f: [], r: [] } });
    const res = syncBatch({ device: 'tv-b', epoch: first.epoch, since: first.rev, now, ops: [{ kind: 'h', k: '旧片', v: noUrl, ts: now, base: first.rev, seq: 1 }] });
    expect(res.acks).toEqual({ 1: false });
    expect(res.records).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'shared-history', 'store.json'), 'utf8')).h).toEqual({});
  });
});
