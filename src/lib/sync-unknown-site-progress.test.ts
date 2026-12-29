import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { URL_ADULT, URL_N1, URL_N2, browserGlobals, envSourcesOf, fakeDb, fakeDbProxy, inProcessServer, settle, tmpDataDir } from './sync-test-kit';
import { resolveSource } from './store';

/**
 * 在这台设备不知道是普通源的线路上播（已经从片源文件里删掉的源、只有别的设备上才有的源：说不清是不是 18+），
 * 续播进度只留在这台设备上（SF3、F7）：
 * (a) 同步引擎不发这样的进度改动（认不出来的和 18+ 一样对待）；
 * (b) 两个播放页把这样的线路的进度记进只在本机的表（libretv-tv-progress-local），这台设备照样能续播。
 */

const fake = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/db', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));

/** 原来标了 [18+]、后来从片源文件里删掉的源 */
const URL_OLD_ADULT = 'https://was-adult-now-removed.example/api.php/provide/vod';
/** 只有电脑上有的源 */
const URL_X = 'https://only-on-the-desktop.example/api.php/provide/vod';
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
  dir = tmpDataDir('unknown-site-progress');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** TV A 有一条留着的 某成人片丁（源原来是 18+、已经删掉了）和一条普通的 繁花，做完首次同步 */
async function setup() {
  browserGlobals();
  const now = Date.now();
  const srv = await inProcessServer(dir, SOURCES);
  const db = fakeDb();
  fake.db = db;
  db.history.m.set('env_7_31', { id: 'env_7_31', title: '某成人片丁', sourceKey: 'env_7', sourceUrl: URL_OLD_ADULT, vodId: '31', episodeIndex: 3, totalEpisodes: 10, playbackPosition: 600, duration: 1800, timestamp: now - 3600_000 });
  db.history.m.set('env_0_101', { id: 'env_0_101', title: '繁花', sourceKey: 'env_0', sourceUrl: URL_N1, vodId: '101', episodeIndex: 1, totalEpisodes: 30, playbackPosition: 60, duration: 2400, timestamp: now - 7200_000 });
  vi.stubGlobal('fetch', vi.fn(srv.fetchImpl));
  const engine = await import('./sync-engine');
  engine.startSync(envSourcesOf(SOURCES));
  await settle();
  const tp = await import('./title-progress');
  const finish = async () => {
    await vi.advanceTimersByTimeAsync(13_000);
    await settle();
    engine.stopSync();
    const storeText = fs.readFileSync(srv.storeFile, 'utf8');
    const b = await srv.post({ device: 'tvBdevice01', since: 0, now: Date.now(), seed: { h: [], p: [], f: [], r: [] } });
    return { storeText, bKeys: (b.json.records as Array<{ k: string }>).map((r) => r.k) };
  };
  return { srv, tp, finish };
}

describe('resume points of a line on a site this device does not know as normal stay on it (SF3, F7)', () => {
  it('(a) the engine sends no resume point whose site this device does not know as normal, even when the page wrote it to the shared map', async () => {
    const t = await setup();
    // what a watch page that still calls such a line normal does (7b610b7: tv-watch.tsx:200, watch/page.tsx:168-174)
    t.tp.writeTitleProgress('某成人片丁', 3, 700, 1800, { adult: false, sourceUrl: URL_OLD_ADULT });
    t.tp.writeTitleProgress('人世间', 2, 800, 2700, { adult: false, sourceUrl: URL_X });
    t.tp.writeTitleProgress('狂飙', 5, 900, 2600, { adult: false });
    t.tp.writeTitleProgress('繁花', 1, 120, 2400, { adult: false, sourceUrl: URL_N1 });
    const out = await t.finish();
    expect(out.storeText).not.toContain('某成人片丁');
    expect(out.storeText).not.toContain('人世间');
    expect(out.storeText).not.toContain('狂飙');
    expect(out.bKeys.filter((k) => k.includes('#')).sort()).toEqual(['繁花#1']);
  });

  it('(b) both watch pages keep the point of such a line on the device: nothing of the title reaches store.json or TV B, and the TV still resumes it', async () => {
    const t = await setup();
    const lists = envSourcesOf(SOURCES);
    // 观看历史 opens the kept row by its own address (N9); its key is not in this device's lists
    const line = resolveSource({ customAPIs: [], envSources: lists }, 'env_7', { url: URL_OLD_ADULT });
    const local = {
      keptRow: t.tp.progressStaysLocal(false, line, lists),
      desktopOnlySite: t.tp.progressStaysLocal(false, { url: URL_X }, lists),
      normal: t.tp.progressStaysLocal(false, { url: URL_N1 + '/' }, lists),
      adultSite: t.tp.progressStaysLocal(false, { url: URL_ADULT }, lists),
      adultZone: t.tp.progressStaysLocal(true, { url: URL_N1 }, lists),
    };
    t.tp.writeTitleProgress('某成人片丁', 3, 700, 1800, { adult: local.keptRow, sourceUrl: line?.url });
    const out = await t.finish();
    expect(local).toEqual({ keptRow: true, desktopOnlySite: true, normal: false, adultSite: true, adultZone: true });
    expect(out.storeText).not.toContain('某成人片丁');
    expect(out.bKeys.filter((k) => k.includes('某成人片丁'))).toEqual([]);
    expect(JSON.parse(localStorage.getItem('libretv-tv-progress-local') || '{}')['某成人片丁#3']?.[0]).toBe(700);
    // the TV resumes it on that line (read as 18+: this device's map only) and on any other line of the title
    expect(t.tp.readTitleProgress('某成人片丁', 3, { adult: true })).toBe(700);
    expect(t.tp.readTitleProgress('某成人片丁', 3, { adult: false })).toBe(700);
  });

  it('later on a known line the TV resumes the newer of the shared point and the one it kept', async () => {
    const t = await setup();
    const tp = t.tp;
    // B shared 繁花 episode 6 at 5:00 two days ago; this TV watched episode 6 to 20:00 on a desktop-only site an hour ago
    localStorage.setItem('libretv-tv-progress', JSON.stringify({ '繁花#5': [300, 2400, Date.now() - 2 * 86_400_000] }));
    localStorage.setItem('libretv-tv-progress-local', JSON.stringify({ '繁花#5': [1200, 2400, Date.now() - 3600_000] }));
    const kept = tp.readTitleProgress('繁花', 5, { adult: false });
    // and the other way round: the shared point is the newer one
    localStorage.setItem('libretv-tv-progress', JSON.stringify({ '繁花#5': [1500, 2400, Date.now() - 60_000] }));
    const shared = tp.readTitleProgress('繁花', 5, { adult: false });
    await t.finish();
    expect({ kept, shared }).toEqual({ kept: 1200, shared: 1500 });
  });
});
