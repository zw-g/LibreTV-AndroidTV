'use client';

import { db } from './db';
import { useAppStore } from './store';
import type { SourceConfig } from './types';
import {
  buildSeed,
  classifySourceUrl,
  normalizeSourceUrl,
  planApply,
  type HistoryRow,
  type LocalData,
  type Pull,
  type PullRecord,
  type Seed,
  type SourceClass,
  type SyncOp,
  type TitleProgressMap,
} from './shared-history';
import {
  SYNC_EVENT,
  SYNC_OFF_EVENT,
  ackOps,
  dropOps,
  pendingOps,
  rowMayLeave,
  saveSyncState,
  setSyncClassifier,
  setSyncEnabled,
  setSyncListener,
  setSyncPosition,
  syncState,
} from './sync-queue';
import { LOCAL_PROGRESS_KEY, SHARED_PROGRESS_KEY, capProgressMap, readProgressMap, writeProgressMap } from './title-progress';

/**
 * 共享观看历史：同步引擎（浏览器端）。规则在 lib/shared-history.ts，本机改动队列在 lib/sync-queue.ts。
 *
 * 什么时候同步：
 * - 推送：有改动时，播放中最多每 12 秒一次；暂停、换集、离开播放页、删记录 / 清空、收藏、页面切到后台时马上发；
 * - 拉取：App 打开、回到前台时马上拉，开着时每 15 秒拉一次增量；页面在后台不拉；每次推送也顺带拉回来。
 * 服务器连不上：本机照常记（和以前一样），改动攒在队列里，连上了再发；失败按 15 秒起倍增、最长 2 分钟重试。
 * 第一次同步：先把本机原有数据整份传上去（服务端存成备份文件），再并进共享数据，然后才应用服务端的数据。
 */

export const LIVE_FAV_KEY = 'libretv-tv-live-fav';
export const LIVE_RECENT_KEY = 'libretv-tv-live-recent';

const PULL_MS = 15_000;
const PUSH_MIN_MS = 12_000;
const BACKOFF_MS = [15_000, 30_000, 60_000, 120_000];
/** 一个请求最多等多久（首次同步带着整台设备的备份，局域网里也远用不了这么久） */
const REQUEST_TIMEOUT_MS = 20_000;
/** 回到前台 / 窗口获得焦点时，距上次拉取不到这么久就不再拉 */
const FOCUS_PULL_MIN_MS = 5_000;
const BATCH_OPS = 200;
/** 页面关闭时用 keepalive 发：浏览器限制 64KB */
const KEEPALIVE_BYTES = 60_000;

class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

interface PushResponse extends Pull {
  acks?: Record<number, boolean>;
  truth?: PullRecord[];
  reseed?: boolean;
  snapshot?: string;
}

const E: {
  running: boolean;
  envSources: SourceConfig[];
  timer: ReturnType<typeof setTimeout> | null;
  timerAt: number;
  busy: boolean;
  again: 'urgent' | 'normal' | null;
  lastPush: number;
  lastPull: number;
  lastTry: number;
  failures: number;
  paused: boolean;
  cleanup: (() => void) | null;
} = {
  running: false,
  envSources: [],
  timer: null,
  timerAt: 0,
  busy: false,
  again: null,
  lastPush: 0,
  lastPull: 0,
  lastTry: 0,
  failures: 0,
  paused: false,
  cleanup: null,
};

// —— 源：认出 18+ / 换成本机的 key ——

function knownSources(): SourceConfig[] {
  const st = useAppStore.getState();
  return [...E.envSources, ...st.envSources, ...st.customAPIs];
}

/**
 * 普通源 shared；18+ 源 adult；本机认不出来（比如已经从片源文件里删掉）unknown——只有 shared 的才共享。
 * 只按源地址认，不按源 key：预置采集站的 key（env_<n>）跟着地址走（服务端编号，见 source-keys.ts），可订阅里的
 * 源 key（sub_<hash>_<i>）还是它在订阅列表里的位置，订阅一更新就可能换站，自定义源的 key 各设备各挑；
 * 没有地址的（很早以前的记录）一律算认不出来。
 */
export function classifySource(_sourceKey: string, sourceUrl?: string): SourceClass {
  return classifySourceUrl(sourceUrl, knownSources());
}

/** 这台设备知道是普通源的那些源：按线路记的进度键的开头（`${源 key}_`） */
function normalLinePrefixes(): string[] {
  const all = knownSources();
  return [...new Set(all.filter((s) => classifySourceUrl(s.url, all) === 'shared').map((s) => `${s.key}_`))];
}

/** 别的设备记的源 key 换成本机的（按源地址对上；对不上就原样） */
function remapKey(sourceKey: string, sourceUrl?: string): string {
  const url = normalizeSourceUrl(sourceUrl);
  if (!url) return sourceKey;
  const matches = knownSources().filter((s) => normalizeSourceUrl(s.url) === url);
  if (matches.length === 0) return sourceKey;
  return (matches.find((s) => s.key === sourceKey) ?? matches[0]).key;
}

// —— 本机数据 ——

function readStrings(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* 存不下也不影响看 */
  }
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

const isTv = () => typeof navigator !== 'undefined' && /LibreTV-TV/.test(navigator.userAgent);
const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';

async function call<T>(method: 'GET' | 'POST', body?: unknown, query = '', keepalive = false): Promise<T> {
  // 一次只发一个请求：挂住不回的（Wi-Fi 断了一半、服务器那台 Mac 睡着了）到时限就中断，按失败算——退避后重试，
  // 重发的那批改动服务端按设备序号认得出，不会再应用一遍
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`/api/sync${query}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
      keepalive,
      signal: controller.signal,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        msg = ((await res.json()) as { error?: string }).error || msg;
      } catch {
        /* 不是 JSON */
      }
      throw new SyncHttpError(res.status, msg);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

// —— 应用服务端的改动 ——

async function applyRemote(remote: Pull, truth?: PullRecord[]): Promise<void> {
  const s = syncState();
  const opts = () => ({ me: s.device, pending: pendingOps(), remapKey, classify: classifySource, truth });
  const rowsPlan = await db.transaction('rw', db.history, db.progress, async () => {
    const local: LocalData = { rows: (await db.history.toArray()) as HistoryRow[], titleMap: {}, fav: [], recent: [] };
    const p = planApply(local, remote, opts());
    if (p.rowsDelete.length > 0) await db.history.bulkDelete(p.rowsDelete);
    if (p.rowsPut.length > 0) await db.history.bulkPut(p.rowsPut);
    if (p.cleared || p.progressOf.length > 0) {
      // 别的设备清空了：按线路记的进度（键 `${源 key}_${影片 id}_${集}`）在这台设备知道是普通源的每条线路上都删——
      // 同一部片在别的线路、别的集看过的也算（不然从搜索卡片点进去会从旧位置接着播）；再加上被清掉的那些行自己线路上的
      // （键 `${记录 id}_`，比如别的设备在这台不认得的源上看的）。18+ 源上的、这台不认得的源上的（这台留着的）不动
      const prefixes = [...p.progressOf.map((id) => `${id}_`), ...(p.cleared ? normalLinePrefixes() : [])];
      const keys = (await db.progress.toArray()).map((e) => e.key).filter((k) => prefixes.some((px) => k.startsWith(px)));
      if (keys.length > 0) await db.progress.bulkDelete(keys);
    }
    return p;
  });
  // 进度表、收藏、最近看在 localStorage 里：上面等 IndexedDB 的时候本机可能又改了（播放器记了进度、点了收藏），
  // 所以到这里才读、算、写，中间不再等任何东西
  const lists = planApply(
    { rows: [], titleMap: readProgressMap(SHARED_PROGRESS_KEY), fav: readStrings(LIVE_FAV_KEY), recent: readStrings(LIVE_RECENT_KEY) },
    remote,
    opts()
  );
  if (lists.changed.p) writeProgressMap(SHARED_PROGRESS_KEY, lists.titleMap);
  if (lists.changed.f) writeJson(LIVE_FAV_KEY, lists.fav);
  if (lists.changed.r) writeJson(LIVE_RECENT_KEY, lists.recent);
  setSyncPosition({ rev: remote.rev, epoch: remote.epoch });
  E.lastPull = Date.now();
  const changed = { h: rowsPlan.changed.h, p: lists.changed.p, f: lists.changed.f, r: lists.changed.r };
  if (changed.h || changed.p || changed.f || changed.r) window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: changed }));
}

/** 服务端数据换了一份（被删掉重来）：忘掉同步进度，用本机数据重新做首次同步 */
function reseed(): void {
  setSyncPosition({ seeded: false, epoch: undefined, rev: 0 });
}

// —— 首次同步 ——

/**
 * 首次同步之前本机原有数据的副本：只在本机（localStorage 这一个键），从不上传，程序从不删除，只写一次
 * （之后服务端数据重置、再做首次同步时不覆盖）。电视上读它的办法见 INSTALL.md。
 */
export const BEFORE_KEY = 'libretv-sync-before';
/** 副本整份存不下时，按线路记的进度只带最新的这么多条，再存不下就不带（同步从不动它，它一直在设备上） */
const COPY_PROGRESS_MAX = 5000;

interface ProgressRow {
  key: string;
  position: number;
  duration: number;
  updatedAt: number;
}

export interface PreSyncData {
  rows: HistoryRow[];
  titleMap: unknown;
  titleMapLocal: unknown;
  progress: ProgressRow[];
  fav: unknown;
  recent: unknown;
}

export function preSyncCopy(d: PreSyncData, progressLimit = Infinity) {
  const kept = d.progress.length > progressLimit ? [...d.progress].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, progressLimit) : d.progress;
  return {
    version: 1,
    savedAt: new Date().toISOString(),
    history: d.rows,
    titleProgress: d.titleMap,
    titleProgressLocal: d.titleMapLocal,
    progress: kept.map((p) => [p.key, p.position, p.duration, p.updatedAt]),
    progressLeftOut: d.progress.length - kept.length,
    fav: d.fav,
    recent: d.recent,
  };
}

function savePreSyncCopy(d: PreSyncData): void {
  try {
    if (localStorage.getItem(BEFORE_KEY) !== null) return;
  } catch {
    return;
  }
  for (const limit of [Infinity, COPY_PROGRESS_MAX, 0]) {
    try {
      localStorage.setItem(BEFORE_KEY, JSON.stringify(preSyncCopy(d, limit)));
      return;
    } catch {
      /* 存不下：少带一点再试 */
    }
  }
}

/** localStorage 里一个键的原样内容（副本用：不过滤、不改形状） */
function readRaw(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  } catch {
    return null;
  }
}

async function firstSync(): Promise<void> {
  const s = syncState();
  // 先记下改动序号：读本机数据期间记下的改动（序号更大）留在队列里，首次同步之后照常发
  const seqAtSeed = s.seq;
  const rows = (await db.history.toArray()) as HistoryRow[];
  const progress = (await db.progress.toArray()) as ProgressRow[];
  // 动本机任何东西之前，先把原有的整份留一个副本在本机
  savePreSyncCopy({
    rows,
    titleMap: readRaw(SHARED_PROGRESS_KEY),
    titleMapLocal: readRaw(LOCAL_PROGRESS_KEY),
    progress,
    fav: readRaw(LIVE_FAV_KEY),
    recent: readRaw(LIVE_RECENT_KEY),
  });
  const local: LocalData = {
    rows,
    titleMap: readProgressMap(SHARED_PROGRESS_KEY),
    fav: readStrings(LIVE_FAV_KEY),
    recent: readStrings(LIVE_RECENT_KEY),
  };
  const r = buildSeed(local, classifySource);
  // 说不清来历的旧进度（可能是 18+ 专区里播的）挪到本机表：照样能续播，但不上传
  if (Object.keys(r.keepLocal).length > 0) {
    const localMap: TitleProgressMap = readProgressMap(LOCAL_PROGRESS_KEY);
    for (const [k, e] of Object.entries(r.keepLocal)) if (!localMap[k] || localMap[k][2] < e[2]) localMap[k] = e;
    writeProgressMap(LOCAL_PROGRESS_KEY, capProgressMap(localMap));
    writeProgressMap(SHARED_PROGRESS_KEY, r.shared);
  }
  const seed: Seed = r.seed;
  const res = await call<PushResponse>('POST', {
    device: s.device,
    since: 0,
    now: Date.now(),
    tv: isTv(),
    seed,
    // 按线路记的进度不上传（键是源 key 不是地址，订阅里的源 key 会换站，认不准是不是 18+；首次同步也不动它，它一直在设备上）
    backup: { history: r.backupRows, titleProgress: r.shared, fav: local.fav, recent: local.recent },
    excluded: r.excluded,
  });
  // 首次同步之前攒下的改动都已经在本机数据里了，跟着这次一起上去了。例外：先记了改动、记录在读完之后才写进去的
  // （这次没带上），照常发
  const seededTitles = new Set(seed.h.map((x) => x.k));
  dropOps((o) => o.seq <= seqAtSeed && !(o.kind === 'h' && !o.del && !seededTitles.has(o.k)));
  setSyncPosition({ seeded: true, epoch: res.epoch, rev: 0 });
  await applyRemote(res);
}

// —— 推送 / 拉取 ——

/** 发出去的样子：只在本机用的 row 去掉 */
function wire(op: SyncOp): SyncOp {
  if (!op.row) return op;
  const o = { ...op };
  delete o.row;
  return o;
}

/** 要发的改动（按顺序）；18+ 源上的、认不出来源又没上过服务端的观看记录在这里再拦一次 */
function outgoing(): SyncOp[] {
  const out: SyncOp[] = [];
  const drop = new Set<SyncOp>();
  for (const op of [...pendingOps().values()].sort((a, b) => a.seq - b.seq)) {
    if (op.kind === 'h' && op.v && !Array.isArray(op.v) && !rowMayLeave(classifySource(op.v.sourceKey, op.v.sourceUrl), op.row?.synced)) {
      drop.add(op);
      continue;
    }
    // ✕ 在还不知道哪些源是 18+ 时记下的：删的是这台留着的那一行（源不是普通源），只删这台的
    if (op.kind === 'h' && op.del && op.row?.u !== undefined && classifySource('', op.row.u) !== 'shared') {
      drop.add(op);
      continue;
    }
    // 续播进度：在播线路是这台设备知道的普通源才发（18+ 源、认不出来的源——已经从片源文件里删掉的、只有别的设备
    // 上才有的——说不清是不是 18+，都不发；播放页本来就把它们记在只在本机的表里，这里再拦一次）
    if (op.kind === 'p' && !op.del && classifySource('', op.u) !== 'shared') {
      drop.add(op);
      continue;
    }
    out.push(wire(op));
  }
  if (drop.size > 0) dropOps((o) => drop.has(o));
  return out;
}

async function push(keepalive = false): Promise<void> {
  const s = syncState();
  let ops = outgoing().slice(0, BATCH_OPS);
  if (ops.length === 0) return keepalive ? undefined : pullOnly();
  const body = (list: SyncOp[]) => ({ device: s.device, epoch: s.epoch, since: s.rev, now: Date.now(), tv: isTv(), ops: list });
  // 浏览器给 keepalive 请求的上限按字节算（中文一个字 3 字节）：超了就只发前一半，剩下的回到前台再发
  if (keepalive) while (ops.length > 1 && byteLength(JSON.stringify(body(ops))) > KEEPALIVE_BYTES) ops = ops.slice(0, Math.ceil(ops.length / 2));
  E.lastPush = Date.now();
  const res = await call<PushResponse>('POST', body(ops), '', keepalive);
  if (res.reseed) {
    reseed();
    return;
  }
  ackOps(ops, res.acks);
  await applyRemote(res, res.truth);
}

async function pullOnly(): Promise<void> {
  const s = syncState();
  const res = await call<Pull & { reseed?: boolean }>('GET', undefined, `?since=${s.rev}&epoch=${encodeURIComponent(s.epoch ?? '')}`);
  // 服务端数据换了一份，或者是从备份放回来的（比本机看到的还旧）：用本机数据重新做首次同步
  if ((s.epoch && res.epoch !== s.epoch) || res.reseed) {
    reseed();
    return;
  }
  await applyRemote(res);
}

// —— 调度 ——

function clearTimer(): void {
  if (E.timer) clearTimeout(E.timer);
  E.timer = null;
  E.timerAt = 0;
}

function setTimer(ms: number): void {
  clearTimer();
  E.timerAt = Date.now() + ms;
  E.timer = setTimeout(() => {
    E.timer = null;
    E.timerAt = 0;
    void cycle(false);
  }, ms);
}

/** 下一次该在多久之后：失败了按退避；有改动等节流到点；没改动 15 秒后拉一次 */
function nextDelay(): number {
  const now = Date.now();
  if (E.failures > 0) return Math.max(1000, E.lastTry + BACKOFF_MS[Math.min(E.failures - 1, BACKOFF_MS.length - 1)] - now);
  if (pendingOps().size > 0) return Math.max(1000, E.lastPush + PUSH_MIN_MS - now);
  return Math.max(1000, E.lastPull + PULL_MS - now);
}

/** 排下一次；页面在后台时只为攒着的改动排（只发不拉） */
function schedule(): void {
  if (!E.running || E.paused) return;
  if (hidden() && pendingOps().size === 0) {
    clearTimer();
    return;
  }
  const due = nextDelay();
  if (!E.timer || E.timerAt > Date.now() + due) setTimer(due);
}

async function cycle(urgent: boolean, keepalive = false): Promise<void> {
  if (!E.running || E.paused) return;
  if (E.busy) {
    E.again = urgent || E.again === 'urgent' ? 'urgent' : 'normal';
    return;
  }
  // 页面在后台：只把攒着的改动发出去（keepalive，照样守 12 秒的节流），不拉取
  const background = keepalive || hidden();
  E.busy = true;
  clearTimer();
  E.lastTry = Date.now();
  try {
    const s = syncState();
    if (!s.seeded || !s.epoch) {
      if (!background) await firstSync();
    } else if (pendingOps().size > 0 && (urgent || Date.now() - E.lastPush >= PUSH_MIN_MS)) {
      await push(background);
    } else if (!background) {
      await pullOnly();
    }
    E.failures = 0;
  } catch (err) {
    if (err instanceof SyncHttpError && err.status === 404) {
      // 服务端关了共享：以后和以前一样各记各的（页面过一会儿再问服务端开没开，见 sync-status-watch.ts）
      stopSync();
      setSyncEnabled(false);
      window.dispatchEvent(new CustomEvent(SYNC_OFF_EVENT));
      return;
    }
    if (err instanceof SyncHttpError && (err.status === 401 || err.status === 503)) {
      // 登录过期：不打扰（不弹登录框），等重新登录后再同步
      E.paused = true;
      return;
    }
    E.failures += 1;
  } finally {
    E.busy = false;
    if (E.running && !E.paused) {
      const again = E.again;
      E.again = null;
      if (again && E.failures === 0) void cycle(again === 'urgent');
      else schedule();
    }
  }
}

/** 队列里来了新改动 */
function onNote(urgent: boolean): void {
  if (!E.running || E.paused) return;
  if (urgent && E.failures === 0) {
    void cycle(true);
    return;
  }
  schedule();
}

/**
 * 开始同步（登录了、服务端开着共享时由 SharedHistorySync 调用）。
 * envSources：服务端预置的源（/api/status 的 defaultSources，带 18+ 标记）。
 */
export function startSync(envSources: SourceConfig[]): void {
  E.envSources = envSources;
  E.paused = false;
  setSyncEnabled(true);
  setSyncClassifier(classifySource);
  setSyncListener(onNote);
  if (E.running) {
    void cycle(true);
    return;
  }
  E.running = true;
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      saveSyncState();
      clearTimer();
      void cycle(true, true);
    } else {
      void cycle(true);
    }
  };
  const onPageHide = () => {
    saveSyncState();
    void cycle(true, true);
  };
  const onWake = () => {
    if (!hidden() && Date.now() - E.lastPull > FOCUS_PULL_MIN_MS) void cycle(false);
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onWake);
  window.addEventListener('focus', onWake);
  window.addEventListener('online', onWake);
  E.cleanup = () => {
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', onPageHide);
    window.removeEventListener('pageshow', onWake);
    window.removeEventListener('focus', onWake);
    window.removeEventListener('online', onWake);
  };
  void cycle(true);
}

export const syncRunning = (): boolean => E.running;

export function stopSync(): void {
  E.running = false;
  clearTimer();
  E.cleanup?.();
  E.cleanup = null;
  setSyncListener(null);
}
