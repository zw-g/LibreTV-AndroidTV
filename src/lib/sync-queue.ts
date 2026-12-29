import { RECENT_CAP, historyKey, pendingId, type HistoryValue, type SourceClass, type SyncOp } from './shared-history';

/**
 * 共享观看历史：本机改动队列（共享规则见 lib/shared-history.ts，网络部分见 lib/sync-engine.ts）。
 *
 * 写观看记录 / 续播进度 / 直播收藏和最近看的地方调 note*()：同一个键只留最新的一条，
 * 带着「做这个改动时本机已经看到的服务端修订号」；同步引擎把它们发出去。
 * 队列和设备标识存在 localStorage（libretv-sync），App 重启、断网都不丢。
 * 服务端关了共享（SHARED_HISTORY=0）：什么都不记，和以前一样。
 * 本模块不引用 db / store（db.ts 引用它），18+ 的判断由同步引擎注册进来（classifier）。
 */

export const SYNC_STATE_KEY = 'libretv-sync';
/** 同步引擎把服务端的改动写进本机后发出的事件（detail：哪几类变了），页面据此刷新 */
export const SYNC_EVENT = 'libretv:shared-history';
/** 服务端关了共享（同步收到 404 停下了）：过一会儿再问它开没开 */
export const SYNC_OFF_EVENT = 'libretv:shared-history-off';

const DEVICE_RE = /^[A-Za-z0-9_-]{6,64}$/;

export interface SyncState {
  /** 本机标识（随机，只用来区分设备、给备份文件起名） */
  device: string;
  /** 服务端数据的身份（服务端数据重置后会变） */
  epoch?: string;
  /** 本机已经应用到的服务端修订号 */
  rev: number;
  /** 做过首次同步（本机原有数据已经上传备份并合并） */
  seeded: boolean;
  /** 本机改动序号（只增不减；服务端据此认出重发的改动） */
  seq: number;
  ops: SyncOp[];
}

/** 观看记录的一行（db.ts 的 HistoryEntry 也是这个形状） */
export interface HistoryLike extends HistoryValue {
  timestamp: number;
  /** 内容上过服务端（见 shared-history.ts HistoryRow.synced） */
  synced?: boolean;
}

/**
 * 本页面手里的同步状态。localStorage 里那份才算数：同一台设备可能同时有几个页面（两个标签页、从往返缓存
 * 里恢复的旧页面），各自一份内存副本。所以每次用之前看一眼存着的原文，变了就重新读；每次改动都马上写回。
 * 不这样的话，旧副本会把用过的改动序号再发一次（服务端当成重发的、不执行），还会把别的页面新记的改动盖掉。
 */
const Q: {
  state: SyncState | null;
  ops: Map<string, SyncOp>;
  /** 这个页面上次从 localStorage 读到 / 写进去的原文 */
  raw: string | null;
  /** null：还不知道服务端开没开（照样先记着） */
  enabled: boolean | null;
  classify: ((sourceKey: string, sourceUrl?: string) => SourceClass) | null;
  listener: ((urgent: boolean) => void) | null;
} = { state: null, ops: new Map(), raw: null, enabled: null, classify: null, listener: null };

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function newDeviceId(): string {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 16);
}

function validOp(o: unknown): o is SyncOp {
  if (!o || typeof o !== 'object') return false;
  const op = o as SyncOp;
  return typeof op.kind === 'string' && typeof op.k === 'string' && typeof op.seq === 'number' && typeof op.base === 'number';
}

function readRaw(): string | null {
  try {
    return storage()?.getItem(SYNC_STATE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function syncState(): SyncState {
  const raw = readRaw();
  // 存着的和本页面上次读写的一样：手里的就是最新的（新设备还没写过时两边都是 null，用内存里的标识）
  if (Q.state && raw === Q.raw) return Q.state;
  let s: Partial<SyncState> = {};
  try {
    s = JSON.parse(raw || '{}') as Partial<SyncState>;
  } catch {
    s = {};
  }
  const state: SyncState = {
    device: typeof s.device === 'string' && DEVICE_RE.test(s.device) ? s.device : Q.state?.device ?? newDeviceId(),
    epoch: typeof s.epoch === 'string' ? s.epoch : undefined,
    rev: typeof s.rev === 'number' && Number.isFinite(s.rev) ? s.rev : 0,
    seeded: s.seeded === true,
    seq: typeof s.seq === 'number' && Number.isFinite(s.seq) ? s.seq : 0,
    ops: [],
  };
  Q.state = state;
  Q.ops = new Map((Array.isArray(s.ops) ? s.ops.filter(validOp) : []).map((o) => [pendingId(o.kind, o.k), o] as const));
  Q.raw = raw;
  // 新设备标识先只放在内存：第一次真有东西要记（或做完首次同步）时才写进 localStorage
  return state;
}

function write(): void {
  const s = Q.state;
  if (!s) return;
  s.ops = [...Q.ops.values()].sort((a, b) => a.seq - b.seq);
  const raw = JSON.stringify(s);
  try {
    storage()?.setItem(SYNC_STATE_KEY, raw);
    Q.raw = raw;
  } catch {
    /* 存不下也不影响播放 */
  }
}

/** 写进 localStorage（页面隐藏 / 离开时调；平时每次改动已经马上写了） */
export function saveSyncState(): void {
  syncState();
  write();
}

/** 记住同步到哪了（修订号 / 数据身份 / 首次同步做没做） */
export function setSyncPosition(p: Partial<Pick<SyncState, 'rev' | 'epoch' | 'seeded'>>): void {
  const s = syncState();
  if (p.rev !== undefined) s.rev = p.rev;
  if ('epoch' in p) s.epoch = p.epoch;
  if (p.seeded !== undefined) s.seeded = p.seeded;
  write();
}

/**
 * 服务端开没开共享。关着：本机不留任何同步状态（队列、同步进度、设备标识都删掉），和没有这个功能时一样；
 * 以后再打开时重新做首次同步（本机数据照常在，会再传一次备份）。
 */
export function setSyncEnabled(on: boolean): void {
  const was = Q.enabled;
  Q.enabled = on;
  if (on || was === false) return;
  Q.ops.clear();
  Q.state = null;
  Q.raw = null;
  try {
    storage()?.removeItem(SYNC_STATE_KEY);
  } catch {
    /* 删不掉也不影响 */
  }
}

export const syncEnabled = (): boolean | null => Q.enabled;

export function setSyncClassifier(fn: ((sourceKey: string, sourceUrl?: string) => SourceClass) | null): void {
  Q.classify = fn;
}

export function setSyncListener(fn: ((urgent: boolean) => void) | null): void {
  Q.listener = fn;
}

/** 记一条改动；记下了返回 true（服务端关了共享、没有 localStorage 时什么都不记） */
function note(op: Pick<SyncOp, 'kind' | 'k'> & Partial<Pick<SyncOp, 'del' | 'v' | 'u' | 'ts' | 'row'>>, urgent: boolean): boolean {
  if (Q.enabled === false || !storage()) return false;
  const s = syncState();
  if (op.kind === 'c') {
    // 清空盖过之前攒下的观看记录 / 进度改动
    for (const id of [...Q.ops.keys()]) if (id.startsWith('h:') || id.startsWith('p:')) Q.ops.delete(id);
  }
  s.seq += 1;
  const full: SyncOp = { kind: op.kind, k: op.k, ts: op.ts ?? Date.now(), base: s.rev, seq: s.seq };
  if (op.del) full.del = true;
  if (op.v) full.v = op.v;
  if (op.u) full.u = op.u;
  if (op.row) full.row = op.row;
  Q.ops.set(pendingId(op.kind, op.k), full);
  if (op.kind === 'r') {
    // 最近看只留 30 个：攒着的「看了哪个台」也只留最新的 30 条（连不上服务器时一直换台，队列不跟着涨）
    const recent = [...Q.ops.entries()].filter(([, o]) => o.kind === 'r').sort(([, a], [, b]) => a.seq - b.seq);
    for (const [id] of recent.slice(0, Math.max(0, recent.length - RECENT_CAP))) Q.ops.delete(id);
  }
  write();
  Q.listener?.(urgent);
  return true;
}

function toValue(row: HistoryLike): HistoryValue {
  const v: HistoryValue = {
    title: row.title,
    sourceKey: row.sourceKey,
    vodId: row.vodId,
    episodeIndex: row.episodeIndex,
    totalEpisodes: row.totalEpisodes,
    playbackPosition: row.playbackPosition,
    duration: row.duration,
  };
  if (row.sourceUrl) v.sourceUrl = row.sourceUrl;
  if (row.pic) v.pic = row.pic;
  return v;
}

/**
 * 这一行的改动能不能从这台设备发出去：普通源上的；或者内容上过服务端（synced）、这台只是不认得它的源的
 * （别的设备在别处的源上看的，同步写进来的）。18+ 源上的、认不出来源又没上过服务端的（这台留着的）不发。
 */
export function rowMayLeave(c: SourceClass, synced: boolean | undefined): boolean {
  return c === 'shared' || (c === 'unknown' && synced === true);
}

/**
 * 观看记录写入 / 更新（18+ 源上的、本机认不出来源又没上过服务端的：只留在本机）。
 * 返回 true：这条改动进了队列，而且这台设备知道它能发——它的内容要上服务端了（db.ts 给这一行标上 synced）。
 * 同步引擎还没起来（还不知道哪些源是 18+）时也先记着、发之前再判断，但不算数（返回 false）。
 */
export function noteHistory(row: HistoryLike, urgent = false): boolean {
  const k = historyKey(row.title);
  if (!k) return false;
  if (Q.classify && !rowMayLeave(Q.classify(row.sourceKey, row.sourceUrl), row.synced)) return false;
  return note({ kind: 'h', k, v: toValue(row), ts: row.timestamp, row: row.synced ? { synced: true } : undefined }, urgent) && !!Q.classify;
}

/**
 * 删掉一部片的观看记录（✕）。row：被删的那一行——它是这台留着的（没上过服务端、这台又不能共享：共享之前
 * 本机就有的、源已经不在列表里的）就只删这台的，什么都不发；别的行照旧，这部片在各设备一起删。
 */
export function noteHistoryDelete(title: string, row?: HistoryLike): void {
  const k = historyKey(title);
  if (!k) return;
  if (row && row.synced !== true) {
    if (Q.classify && Q.classify(row.sourceKey, row.sourceUrl) !== 'shared') return;
    // 还不知道哪些源是 18+：带上源地址先记着，同步引擎发之前再判断
    if (!Q.classify) {
      note({ kind: 'h', k, del: true, row: { u: row.sourceUrl ?? '' } }, true);
      return;
    }
  }
  note({ kind: 'h', k, del: true }, true);
}

/** 清空观看记录（连同续播进度） */
export function noteHistoryClear(): void {
  note({ kind: 'c', k: '' }, true);
}

/** 共享进度表的一条（键 `<规范化片名>#<集>`）；sourceUrl：在播线路的源地址，服务端再挡一次 18+ */
export function noteTitleProgress(key: string, position: number, duration: number, sourceUrl?: string): void {
  note({ kind: 'p', k: key, v: [Math.floor(position), Math.floor(duration)], u: sourceUrl }, false);
}

export function noteTitleProgressDelete(key: string): void {
  note({ kind: 'p', k: key, del: true }, false);
}

/** 直播收藏 / 取消收藏 */
export function noteLiveFav(id: string, on: boolean): void {
  note({ kind: 'f', k: id, del: on ? undefined : true }, true);
}

/** 直播最近看（看了这个台） */
export function noteLiveRecent(id: string): void {
  note({ kind: 'r', k: id }, false);
}

/** 暂停、换集、离开播放页时：有攒着的改动就马上发（不等 12 秒的节流） */
export function requestSyncFlush(): void {
  if (pendingOps().size > 0) Q.listener?.(true);
}

export function pendingOps(): ReadonlyMap<string, SyncOp> {
  syncState();
  return Q.ops;
}

/** 收到回执：发出去的那条还是最新的才从队列里拿掉（发送途中又改了的留着下次发） */
export function ackOps(sent: readonly SyncOp[], acks: Record<number, boolean> | undefined): void {
  syncState();
  for (const o of sent) {
    const id = pendingId(o.kind, o.k);
    if (acks && acks[o.seq] !== undefined && Q.ops.get(id)?.seq === o.seq) Q.ops.delete(id);
  }
  write();
}

export function dropOps(pred: (op: SyncOp) => boolean): void {
  syncState();
  let n = 0;
  for (const [id, op] of [...Q.ops]) {
    if (!pred(op)) continue;
    Q.ops.delete(id);
    n += 1;
  }
  if (n > 0) write();
}
