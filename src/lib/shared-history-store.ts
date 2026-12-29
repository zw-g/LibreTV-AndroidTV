import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getEnvSources } from './env-sources';
import {
  applyBatch,
  emptyStore,
  normalizeSourceUrl,
  prune,
  pull,
  type BatchResult,
  type Pull,
  type Seed,
  type Store,
  type SyncOp,
} from './shared-history';

/**
 * 共享观看历史（服务端存储）。合并规则在 lib/shared-history.ts（纯函数），这里只管：
 * - 开关：SHARED_HISTORY=0（或 off / false / no）关掉，客户端就和以前一样各记各的；
 * - 存储：data/shared-history/store.json，每批改动处理完同步写盘（先写临时文件再改名，断电不会写坏）；
 *   进程级单例挂在 globalThis 上（Next.js 各路由分别打包，模块级变量可能有好几份）；
 * - 首次同步的备份：每台设备第一次同步前的本机数据，写到 data/shared-history/snapshots/ 下各自的文件，
 *   程序从不删除（家里各台电视原有观看记录的备份）；
 * - 18+：DEFAULT_SOURCES 里标了 [18+] 的源，它们的观看记录和进度一律不收（客户端本来就不发，这里再挡一次）；
 *   只认源地址：没有地址的观看记录、按线路记的进度（键是源 key 不是地址，订阅里的源 key 订阅一更新就可能换站）都不收、不进备份。
 */

const DATA_DIR = process.env.LIBRETV_DATA_DIR || path.join(process.cwd(), 'data');
const DIR = path.join(DATA_DIR, 'shared-history');
const STORE_FILE = path.join(DIR, 'store.json');
const SNAPSHOT_DIR = path.join(DIR, 'snapshots');
/**
 * 服务端修订号只增不减：最高到过多少记在 shared-history 目录外面（放回备份时一般不会跟着放回去）。
 * store.json 的修订号比它小、数据身份又一样，就是从备份放回来的（见 load）
 */
const MARK_FILE = path.join(DATA_DIR, 'shared-history.rev.json');

export function isSharedHistoryEnabled(): boolean {
  const v = (process.env.SHARED_HISTORY ?? '').trim().toLowerCase();
  return !['0', 'off', 'false', 'no'].includes(v);
}

interface Runtime {
  store: Store | null;
  adult: { raw: string; urls: Set<string> } | null;
}

const G = globalThis as unknown as { __libretvSharedHistory?: Runtime };
const R: Runtime = (G.__libretvSharedHistory ??= { store: null, adult: null });

function isStore(v: unknown): v is Store {
  if (!v || typeof v !== 'object') return false;
  const s = v as Partial<Store>;
  return (
    s.version === 1 &&
    typeof s.epoch === 'string' &&
    typeof s.rev === 'number' &&
    ['h', 'p', 'f', 'r'].every((k) => !!s[k as 'h'] && typeof s[k as 'h'] === 'object')
  );
}

function load(): Store {
  if (R.store) return R.store;
  let text: string | null = null;
  try {
    text = fs.readFileSync(STORE_FILE, 'utf8');
  } catch (err) {
    // 读不了、但不是没有这个文件（没权限、句柄用完、磁盘出错）：这次请求失败，下次再读。
    // 不能另起一份：那样每台设备都会把本机数据重新导入一遍，在别处删掉的又回来了
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  let stored: Store | null = null;
  if (text !== null) {
    let bad: unknown = null;
    try {
      const raw = JSON.parse(text) as unknown;
      if (isStore(raw)) stored = raw;
      else bad = new Error('格式不对');
    } catch (err) {
      bad = err;
    }
    if (bad !== null) {
      // 文件坏了（不是 JSON、形状不对）：原文件挪开留着备查，从空的开始（各设备会用本机数据重新做一次首次同步，记录不丢）。
      // 挪不开（目录写不了）：这次请求失败，文件原样留着，下次请求再试——不能拿一份空的在内存里用，之后一写就盖掉它
      try {
        fs.renameSync(STORE_FILE, `${STORE_FILE}.unreadable-${Date.now()}`);
      } catch (err) {
        /* 文件刚好没了：没东西要留 */
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
          throw new Error(`共享观看历史文件读不懂（${why(bad)}），也挪不开（${why(err)}）：这次请求失败，文件原样留着`);
        }
      }
      console.warn('[LibreTV] 共享观看历史文件损坏，已另存原文件并重新开始：', bad instanceof Error ? bad.message : bad);
    }
  }
  if (stored) {
    const mark = readMark();
    if (mark && mark.epoch === stored.epoch && stored.rev < mark.rev) {
      // 从备份放回来的（修订号比以前到过的小）：换一个数据身份。每台设备下次连上都用本机数据重新做一次首次同步，
      // 不管它当时看到哪儿——别的设备可能已经把修订号推过它了，按修订号增量拉会漏掉中间的改动。
      // 先存盘再用：存不下（磁盘满、只读、没权限）就让这次请求失败，放回来的文件原样留着，下次请求再试
      const renewed: Store = { ...stored, epoch: crypto.randomUUID() };
      save(renewed);
      console.warn('[LibreTV] 共享观看历史是从备份放回来的：换了数据身份，各设备会用本机数据重新做一次首次同步');
      stored = renewed;
    }
    R.store = stored;
    return stored;
  }
  R.store = emptyStore(crypto.randomUUID());
  return R.store;
}

function save(store: Store): void {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = `${STORE_FILE}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(store));
    // 先落盘再改名：断电后要么是旧的一份，要么是新的一份
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, STORE_FILE);
  writeMark(store);
}

function readMark(): { epoch: string; rev: number } | null {
  try {
    const m = JSON.parse(fs.readFileSync(MARK_FILE, 'utf8')) as { epoch?: unknown; rev?: unknown };
    return typeof m.epoch === 'string' && typeof m.rev === 'number' && Number.isFinite(m.rev) ? { epoch: m.epoch, rev: m.rev } : null;
  } catch {
    return null;
  }
}

function writeMark(store: Store): void {
  try {
    fs.writeFileSync(MARK_FILE, JSON.stringify({ epoch: store.epoch, rev: store.rev }));
  } catch {
    /* 记不下来：之后放回备份时认不出来（和以前一样，只有看到过更新修订号的设备会重新同步），不影响同步 */
  }
}

/**
 * 设备看到的修订号比服务端现在的还大：服务端的数据是从备份放回来的（同一份数据、旧一些）。
 * 不给完整列表（设备会删掉备份之后才有的记录），让它像数据重置一样用本机数据重新做一次首次同步。
 * （一般在 load 时就按 shared-history.rev.json 认出来、换了数据身份；这里兜底：那个文件没了、或者跟着备份一起放回来了）
 */
const restoredUnder = (store: Store, since: number, epoch?: string) => (epoch === undefined || epoch === store.epoch) && since > store.rev;

/** 预置源里的 18+ 源地址：随环境变量变化重算 */
function adultSources(): { urls: Set<string> } {
  const raw = process.env.DEFAULT_SOURCES || '';
  if (R.adult?.raw === raw) return R.adult;
  const list = getEnvSources().filter((s) => s.isAdult);
  R.adult = { raw, urls: new Set(list.map((s) => normalizeSourceUrl(s.url))) };
  return R.adult;
}

const isAdultUrl = (u: string) => adultSources().urls.has(normalizeSourceUrl(u));

/**
 * 首次同步时设备带来的备份（原样存档，只再挡一次 18+）。旧版客户端还会带 progress（按线路记的进度），不存。
 */
export interface Backup {
  history?: Array<Record<string, unknown>>;
  titleProgress?: Record<string, unknown>;
  fav?: unknown[];
  recent?: unknown[];
  /** 旧版客户端会带（按线路记的进度）：不存 */
  progress?: unknown;
}

function filterBackup(b: Backup | undefined): Backup {
  const { urls } = adultSources();
  const httpUrl = (u: unknown) => typeof u === 'string' && /^https?:\/\//i.test(u);
  return {
    history: (Array.isArray(b?.history) ? b.history : []).filter(
      (r) => r && typeof r === 'object' && httpUrl(r.sourceUrl) && !urls.has(normalizeSourceUrl(String(r.sourceUrl)))
    ),
    titleProgress: b?.titleProgress && typeof b.titleProgress === 'object' ? b.titleProgress : {},
    fav: Array.isArray(b?.fav) ? b.fav : [],
    recent: Array.isArray(b?.recent) ? b.recent : [],
  };
}

/** 备份里记的「没上传的有多少」：只留两个数（18+ 的不单独记）；旧版客户端分开报的合起来 */
function cleanExcluded(x: unknown): { rows: number; titleProgress: number } {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 1e6) : 0);
  return {
    rows: 'rows' in o ? n(o.rows) : n(o.adultRows) + n(o.unknownRows),
    titleProgress: 'titleProgress' in o ? n(o.titleProgress) : n(o.localProgress),
  };
}

function writeSnapshot(device: string, tv: boolean, epoch: string, backup: Backup, excluded: unknown): string | undefined {
  const data = filterBackup(backup);
  const empty = !data.history?.length && !Object.keys(data.titleProgress ?? {}).length && !data.fav?.length && !data.recent?.length;
  if (empty) return undefined;
  fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${device}.json`;
  const file = path.join(SNAPSHOT_DIR, name);
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify({ version: 1, device, tv, savedAt: new Date().toISOString(), epoch, excluded: cleanExcluded(excluded), ...data }, null, 1));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  return name;
}

export interface SyncRequest {
  device: string;
  epoch?: string;
  since: number;
  now: number;
  tv?: boolean;
  ops?: SyncOp[];
  seed?: Seed;
  backup?: Backup;
  excluded?: unknown;
}

export type SyncResponse = Pull & Partial<Pick<BatchResult, 'acks' | 'truth'>> & { snapshot?: string; reseed?: boolean };

/** 拉取：since 之后的改动 */
export function pullChanges(since: number, epoch?: string): Pull & { reseed?: boolean } {
  const store = load();
  if (restoredUnder(store, since, epoch)) return { epoch: store.epoch, rev: store.rev, full: false, records: [], reseed: true };
  return pull(store, since, epoch);
}

/**
 * 一次推送（也顺带拉取）。首次同步（带 seed）先把备份写进自己的文件——写不成就整批不收（抛错），
 * 然后在副本上合并，写盘成功才换上，写盘失败设备会重发。
 */
export function syncBatch(req: SyncRequest): SyncResponse {
  const store = load();
  if (!req.seed && (req.epoch !== store.epoch || restoredUnder(store, req.since, req.epoch))) {
    // 设备记的是另一份数据（服务端数据删了重来），或者服务端数据是从备份放回来的：让它用本机数据重新做首次同步
    return { ...pull(store, 0), reseed: true };
  }
  let snapshot: string | undefined;
  if (req.seed) snapshot = writeSnapshot(req.device, !!req.tv, store.epoch, req.backup ?? {}, req.excluded);
  const next = structuredClone(store);
  const now = Date.now();
  const res = applyBatch(next, { device: req.device, now: req.now, ops: req.ops, seed: req.seed }, { now, isAdultUrl });
  const pruned = prune(next, now);
  if (res.changed || pruned) save(next);
  R.store = next;
  const lists = !!req.seed || (req.ops ?? []).some((o) => o && (o.kind === 'f' || o.kind === 'r'));
  return { ...pull(next, req.seed ? 0 : req.since, req.seed ? undefined : req.epoch, lists), acks: res.acks, truth: res.truth, snapshot };
}
