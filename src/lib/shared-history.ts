import { normalizeTitle } from './cms-parser';

/**
 * 共享观看历史：合并规则（纯函数；服务端的 /api/sync 和客户端的同步引擎共用，单元测试覆盖）。
 *
 * 共享什么（同一台服务器上登录过的所有设备，电视和浏览器一样）：
 * - 观看记录 `h`：按「规范化片名」一部片一条（电视上本来就是一部片只留一条）；
 * - 续播进度 `p`：电视的「片名 + 集」进度表（换了线路也能接着播的那份），键 `<规范化片名>#<集序号>`；
 * - 直播「收藏」`f`（频道 id 的集合）与「最近看」`r`（最多 30 个，新的在前）。
 *
 * 顺序由服务端决定，不看设备时钟：
 * - 每条被接受的改动拿到下一个修订号 rev；设备只拉「比自己上次看到的 rev 新」的改动；
 * - 每条改动带 base：做这个改动时设备已经看到的 rev。
 * - 删除优先：删一条 / 清空 / 取消收藏总是生效；别的设备在「还没看到这次删除」时做的改动一律不收
 *   （离线设备手里的旧副本、攒着没发出去的改动，都不能把删掉的东西带回来）。设备自己删了再看，不受影响。
 * - 两台设备互相没看到对方就改了同一部片：按「换算到服务端时钟后的时间」新的为准
 *   （每次请求都带设备时钟，服务端按差值换算，时钟不准的电视不会总赢或总输）。
 * - 首次同步（seed）：设备原有的记录按换算后的时间并进来：比服务端的记录、比这部片被删的时间、
 *   比最近一次「清空」都新才收。
 * - 上限：记录 100、进度 300、收藏 500、最近看 30；挤出去的以「上限删除」发给各设备（不是用户删的，不挡后来的改动）。
 * - 删除记录保留 180 天后清理；落后于清理范围的设备拿到完整列表重新对齐。
 */

export const HISTORY_CAP = 100;
export const PROGRESS_CAP = 300;
export const FAV_CAP = 500;
export const RECENT_CAP = 30;
/** 删除记录（墓碑）保留多久 */
export const TOMBSTONE_TTL_MS = 180 * 24 * 3600_000;
/** 多久没出现的设备，忘掉它的 seq 记录 */
export const DEVICE_TTL_MS = 365 * 24 * 3600_000;
/** 片尾这么多秒内算看完（和电视进度表一致：看完的那集不留进度） */
export const FINISHED_TAIL_S = 30;
/**
 * 旧进度表里的条目只按片名记、不知道是从哪个源播的：首次同步时只有「同名观看记录」作证的才共享，
 * 而且不能比那条记录新太多（再新的可能是 18+ 专区里同名的片：专区不写观看记录）
 */
export const ATTRIBUTE_SLACK_MS = 15 * 60_000;
/** 一次请求最多处理多少条改动 / 首次同步每类最多多少条 */
export const MAX_OPS = 500;
export const MAX_SEED = 2000;
/** 设备改动序号的上限（每次改动加一：一天几万次也要几百年才到） */
export const MAX_SEQ = 2 ** 31 - 1;
/** 换算成服务端时间后最早算到这一天（设备时钟错得离谱时，它的东西算最旧的，但照样收） */
const EARLIEST_TS = Date.UTC(2000, 0, 1);

export type Kind = 'h' | 'p' | 'f' | 'r';

export interface HistoryValue {
  title: string;
  sourceKey: string;
  sourceUrl?: string;
  vodId: string;
  pic?: string;
  episodeIndex: number;
  totalEpisodes: number;
  playbackPosition: number;
  duration: number;
}

export type ProgressValue = [position: number, duration: number];
/** 电视进度表里的一条：[位置秒, 时长秒, 更新时间] */
export type TitleProgressEntry = [position: number, duration: number, updatedAt: number];
export type TitleProgressMap = Record<string, TitleProgressEntry>;

/** 设备发给服务端的一条改动（同一个键只留最新的一条） */
export interface SyncOp {
  /** c = 清空观看记录（和进度） */
  kind: Kind | 'c';
  k: string;
  del?: boolean;
  v?: HistoryValue | ProgressValue;
  /** 进度所在线路的源地址：服务端据此再挡一次 18+（不存） */
  u?: string;
  /** 设备时钟：改动发生的时间 */
  ts: number;
  /** 改动发生时，设备已经看到的服务端修订号 */
  base: number;
  /** 设备本地序号：回执用 */
  seq: number;
  /**
   * 只在本机，发之前去掉：做这条观看记录改动的那一行——它的源地址（u）、那时它的内容上没上过服务端（synced）。
   * 同步引擎发之前按它再判断一次（记下改动时可能还不知道哪些源是 18+）
   */
  row?: { u?: string; synced?: boolean };
}

export interface SeedItem {
  k: string;
  v: HistoryValue | ProgressValue;
  ts: number;
}

/** 首次同步：设备原有的数据（已去掉 18+ 和来历不明的） */
export interface Seed {
  h: SeedItem[];
  p: SeedItem[];
  f: string[];
  /** 新的在前 */
  r: string[];
}

export interface StoreRecord {
  rev: number;
  /** 改动时间（服务端时钟） */
  ts: number;
  /** 写进来的时间（服务端时钟；墓碑按它过期） */
  at: number;
  /** 哪台设备改的（'' = 服务端自己，比如上限淘汰） */
  by: string;
  v?: HistoryValue | ProgressValue;
  del?: boolean;
  /** 因为上限被挤出去的（不是用户删的） */
  cap?: boolean;
  /** 最近一次被用户删除：修订号、设备、时间（重新出现后也保留，用来挡旧改动） */
  delRev?: number;
  delBy?: string;
  delTs?: number;
  /** 最近看：排序值（大的在前） */
  ord?: number;
}

export interface Store {
  version: 1;
  /** 这份数据的身份：服务端数据被删掉重来时会变，设备据此重新做首次同步 */
  epoch: string;
  rev: number;
  /** 最近一次「清空观看记录」 */
  clear?: { rev: number; ts: number; by: string };
  /** 已清理掉的墓碑里最大的修订号 / 最晚的删除时间 */
  prunedRev: number;
  prunedTs: number;
  h: Record<string, StoreRecord>;
  p: Record<string, StoreRecord>;
  f: Record<string, StoreRecord>;
  r: Record<string, StoreRecord>;
  /** 每台设备处理到的最大 seq：回执丢了重发的同一批改动只算一次（比如重发的「清空」不能再清一遍） */
  devices?: Record<string, { seq: number; at: number }>;
}

export interface PullRecord {
  kind: 'h' | 'p';
  k: string;
  rev: number;
  ts: number;
  by: string;
  v?: HistoryValue | ProgressValue;
  del?: boolean;
  cap?: boolean;
}

export interface Pull {
  epoch: string;
  rev: number;
  /** true：records 是完整的现有列表（设备以它为准），不是增量 */
  full: boolean;
  /** 设备上次之后有人清空过（增量时） */
  clear?: { rev: number; by: string };
  /** 观看记录和进度：增量时含删除，按 rev 排好 */
  records: PullRecord[];
  /** 收藏 / 最近看：有变化（或完整列表）时给整份 */
  fav?: string[];
  recent?: string[];
}

export interface Batch {
  device: string;
  /** 设备时钟（请求发出时） */
  now: number;
  ops?: SyncOp[];
  seed?: Seed;
}

export interface BatchResult {
  /** seq → 收了没有 */
  acks: Record<number, boolean>;
  /** 没收的改动：这个键在服务端现在的样子（设备据此改回来） */
  truth: PullRecord[];
  changed: boolean;
}

/** 设备上的一条观看记录（IndexedDB history 表的一行） */
export interface HistoryRow extends HistoryValue {
  id: string;
  timestamp: number;
  /**
   * 这一行的内容上过服务端：同步写进来的、本机改动被收进队列的、首次同步带上去的（服务端回给本机时也写上）。
   * 有它的行同步可以改、可以删；没有它、这台设备又不能共享的（共享之前本机就有的、源已经不在列表里的）同步从不动
   */
  synced?: boolean;
}

export interface LocalData {
  rows: HistoryRow[];
  titleMap: TitleProgressMap;
  fav: string[];
  recent: string[];
}

/** 这个源能不能共享：shared 普通源；adult 18+ 源；unknown 本机认不出来（比如已经从片源文件里删掉的） */
export type SourceClass = 'shared' | 'adult' | 'unknown';

export interface SeedResult {
  seed: Seed;
  /** 进度表里留在共享表的（有观看记录作证） */
  shared: TitleProgressMap;
  /** 进度表里只留在本机的（说不清是不是 18+） */
  keepLocal: TitleProgressMap;
  /** 备份用：能共享的原始观看记录（同名多条也都在） */
  backupRows: HistoryRow[];
  /** 没上传的有多少：观看记录（18+ 的和认不出来源的合成一个数，不单记 18+ 有几条）、只留本机的进度 */
  excluded: { rows: number; titleProgress: number };
}

export interface ApplyPlan {
  rowsPut: HistoryRow[];
  rowsDelete: string[];
  titleMap: TitleProgressMap;
  fav: string[];
  recent: string[];
  /**
   * 别的设备清空了：这些（被清掉的共享记录的）id 下按线路记的进度也删掉（和本机点「清空」一样，
   * 只是不碰本机留着的那些——18+ 专区的、认不出来源又没上过服务端的）
   */
  progressOf: string[];
  /** 别的设备清空了（按线路记的进度：这台设备知道是普通源的线路上的也都删，见 sync-engine applyRemote） */
  cleared: boolean;
  changed: { h: boolean; p: boolean; f: boolean; r: boolean };
}

export interface ApplyOptions {
  /** 本机设备 id */
  me: string;
  /** 本机还没发出去 / 没收到回执的改动（键 pendingId） */
  pending: ReadonlyMap<string, SyncOp>;
  /** 别的设备记的源 key 换成本机的 key（按源地址对上） */
  remapKey: (sourceKey: string, sourceUrl?: string) => string;
  classify: (sourceKey: string, sourceUrl?: string) => SourceClass;
  /** 这次推送里没被收的改动的服务端现状 */
  truth?: PullRecord[];
}

export const historyKey = (title: string): string => normalizeTitle(title);
export const progressKey = (title: string, episode: number): string => `${normalizeTitle(title)}#${episode}`;
export const pendingId = (kind: Kind | 'c', k: string): string => `${kind}:${k}`;

// —— 校验（设备发来的东西都不直接信）——

const MAX_TITLE = 200;
const MAX_KEY = 300;
const MAX_URL = 2048;

function cleanStr(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s && s.length <= max ? s : undefined;
}

function cleanNum(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** 比较用：去掉末尾的斜杠 */
export function normalizeSourceUrl(u: string | undefined): string {
  return (u || '').trim().replace(/\/+$/, '');
}

/**
 * 一个源地址在这些源里算什么：普通源 shared；18+ 源 adult；不在里面（或者没有地址）unknown——说不清是不是 18+，
 * 和 18+ 一样不共享。只按地址认，不按源 key：预置采集站的 key（env_<n>）跟着地址走（服务端编号，见 source-keys.ts），
 * 可订阅里的源 key（sub_<hash>_<i>）还是它在订阅列表里的位置，订阅一更新就可能换站；自定义源的 key 各设备各挑
 */
export function classifySourceUrl(sourceUrl: string | undefined, lists: readonly { url: string; isAdult?: boolean }[]): SourceClass {
  const url = normalizeSourceUrl(sourceUrl);
  if (!url) return 'unknown';
  const matches = lists.filter((s) => normalizeSourceUrl(s.url) === url);
  if (matches.length === 0) return 'unknown';
  return matches.some((s) => s.isAdult) ? 'adult' : 'shared';
}

export function cleanHistoryValue(v: unknown): HistoryValue | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const title = cleanStr(o.title, MAX_TITLE);
  const sourceKey = cleanStr(o.sourceKey, 120);
  const vodId = cleanStr(o.vodId, MAX_URL);
  // 没有源地址的（很早以前的记录）只剩源 key：认不出是不是 18+，不收
  const sourceUrl = cleanStr(o.sourceUrl, MAX_URL);
  if (!title || !sourceKey || !vodId || !historyKey(title) || !sourceUrl || !/^https?:\/\//i.test(sourceUrl)) return null;
  const out: HistoryValue = {
    title,
    sourceKey,
    sourceUrl,
    vodId,
    episodeIndex: Math.floor(cleanNum(o.episodeIndex)),
    totalEpisodes: Math.floor(cleanNum(o.totalEpisodes)),
    playbackPosition: cleanNum(o.playbackPosition),
    duration: cleanNum(o.duration),
  };
  const pic = cleanStr(o.pic, MAX_URL);
  if (pic) out.pic = pic;
  return out;
}

function cleanProgressValue(v: unknown): ProgressValue | null {
  if (!Array.isArray(v) || v.length < 2) return null;
  const [pos, dur] = v;
  if (typeof pos !== 'number' || typeof dur !== 'number' || !Number.isFinite(pos) || !Number.isFinite(dur)) return null;
  if (pos < 0 || dur <= 0) return null;
  return [pos, dur];
}

/** 进度键：`<规范化片名>#<集序号>`（片名部分必须已经规范化） */
export function splitProgressKey(k: unknown): { title: string; episode: number } | null {
  if (typeof k !== 'string' || k.length > MAX_KEY) return null;
  const m = /^(.+)#(\d{1,5})$/.exec(k);
  if (!m || normalizeTitle(m[1]) !== m[1]) return null;
  return { title: m[1], episode: Number(m[2]) };
}

function cleanChannelId(k: unknown): string | null {
  return typeof k === 'string' && k.length > 0 && k.length <= 200 && !/[\u0000-\u001f]/.test(k) ? k : null;
}

function cleanHistoryKey(k: unknown): string | null {
  return typeof k === 'string' && k.length > 0 && k.length <= MAX_KEY && normalizeTitle(k) === k ? k : null;
}

// —— 服务端 ——

export function emptyStore(epoch: string): Store {
  return { version: 1, epoch, rev: 0, prunedRev: 0, prunedTs: 0, h: {}, p: {}, f: {}, r: {} };
}

/** 最近一次删除了这个键的用户操作（单删或清空，取后发生的那次） */
function lastDeletion(store: Store, kind: Kind, rec: StoreRecord | undefined): { rev: number; by: string } | undefined {
  let d = rec?.delRev ? { rev: rec.delRev, by: rec.delBy ?? '' } : undefined;
  if ((kind === 'h' || kind === 'p') && store.clear && (!d || store.clear.rev > d.rev)) {
    d = { rev: store.clear.rev, by: store.clear.by };
  }
  return d;
}

function keepDeletion(rec: StoreRecord | undefined, next: StoreRecord): StoreRecord {
  if (rec?.delRev) {
    next.delRev = rec.delRev;
    next.delBy = rec.delBy;
    next.delTs = rec.delTs;
  }
  return next;
}

type Verdict = 'ok' | 'stale' | 'adult' | 'invalid';

function applyOp(store: Store, device: string, op: SyncOp, ts: number, now: number, isAdult: (u?: string) => boolean): { verdict: Verdict; key?: string } {
  if (op.kind === 'c') {
    store.rev += 1;
    store.clear = { rev: store.rev, ts, by: device };
    store.h = {};
    store.p = {};
    return { verdict: 'ok' };
  }
  const kind = op.kind;
  if (kind !== 'h' && kind !== 'p' && kind !== 'f' && kind !== 'r') return { verdict: 'invalid' };
  const base = typeof op.base === 'number' && Number.isFinite(op.base) ? op.base : 0;

  if (op.del === true) {
    const key = kind === 'h' ? cleanHistoryKey(op.k) : kind === 'p' ? (splitProgressKey(op.k) ? op.k : null) : kind === 'f' ? cleanChannelId(op.k) : null;
    if (!key) return { verdict: 'invalid' };
    store.rev += 1;
    store[kind][key] = { rev: store.rev, ts, at: now, by: device, del: true, delRev: store.rev, delBy: device, delTs: ts };
    return { verdict: 'ok', key };
  }

  let key: string | null;
  let v: HistoryValue | ProgressValue | undefined;
  if (kind === 'h') {
    const hv = cleanHistoryValue(op.v);
    if (!hv) return { verdict: 'invalid' };
    key = historyKey(hv.title);
    if (isAdult(hv.sourceUrl)) return { verdict: 'adult', key };
    v = hv;
  } else if (kind === 'p') {
    key = splitProgressKey(op.k) ? op.k : null;
    const pv = cleanProgressValue(op.v);
    if (!key || !pv) return { verdict: 'invalid' };
    if (isAdult(op.u)) return { verdict: 'adult', key };
    v = pv;
  } else {
    key = cleanChannelId(op.k);
    if (!key) return { verdict: 'invalid' };
  }

  // 落后于墓碑清理范围的改动：说不清当时删没删，不收（设备会拿到完整列表重新对齐）
  if (base < store.prunedRev) return { verdict: 'stale', key };
  const rec = store[kind][key];
  const del = lastDeletion(store, kind, rec);
  if (del && del.rev > base && del.by !== device) return { verdict: 'stale', key };
  if (rec && !rec.del && rec.rev > base && rec.by !== device && rec.ts > ts) return { verdict: 'stale', key };
  // 已经收藏的再收藏一次：不算改动
  if (kind === 'f' && rec && !rec.del) return { verdict: 'ok', key };

  store.rev += 1;
  const next: StoreRecord = { rev: store.rev, ts, at: now, by: device };
  if (v) next.v = v;
  if (kind === 'r') next.ord = store.rev;
  store[kind][key] = keepDeletion(rec, next);
  return { verdict: 'ok', key };
}

function applySeed(store: Store, device: string, seed: Seed, at: (ts: unknown) => number, now: number, isAdult: (u?: string) => boolean): boolean {
  let changed = false;
  const clearTs = store.clear ? store.clear.ts : -Infinity;
  const put = (kind: 'h' | 'p', key: string, v: HistoryValue | ProgressValue, ts: number) => {
    if (ts <= clearTs || ts <= store.prunedTs) return;
    const rec = store[kind][key];
    if (rec) {
      if (!rec.del && rec.ts >= ts) return;
      if (rec.del && !rec.cap && rec.ts >= ts) return;
      if (rec.delTs !== undefined && rec.delTs >= ts) return;
    }
    store.rev += 1;
    store[kind][key] = keepDeletion(rec, { rev: store.rev, ts, at: now, by: device, v });
    changed = true;
  };
  for (const item of (Array.isArray(seed.h) ? seed.h : []).slice(0, MAX_SEED)) {
    const v = cleanHistoryValue(item?.v);
    if (!v || isAdult(v.sourceUrl)) continue;
    put('h', historyKey(v.title), v, at(item.ts));
  }
  for (const item of (Array.isArray(seed.p) ? seed.p : []).slice(0, MAX_SEED)) {
    const v = cleanProgressValue(item?.v);
    if (!v || !splitProgressKey(item.k)) continue;
    put('p', item.k, v, at(item.ts));
  }
  for (const raw of (Array.isArray(seed.f) ? seed.f : []).slice(0, MAX_SEED)) {
    const key = cleanChannelId(raw);
    if (!key) continue;
    const rec = store.f[key];
    // 已经在收藏里，或者有人取消过：不动（删除优先）
    if (rec && (!rec.del || rec.delRev)) continue;
    store.rev += 1;
    store.f[key] = { rev: store.rev, ts: now, at: now, by: device };
    changed = true;
  }
  // 最近看：已有的在前（按服务端顺序），新设备带来的按它自己的顺序排在后面
  const recentSeed = (Array.isArray(seed.r) ? seed.r : []).map(cleanChannelId).filter((x): x is string => !!x).slice(0, RECENT_CAP);
  const ords = Object.values(store.r)
    .filter((r) => !r.del)
    .map((r) => r.ord ?? r.rev);
  let ord = ords.length > 0 ? Math.min(...ords) : 0;
  for (const key of recentSeed) {
    const rec = store.r[key];
    if (rec && !rec.del) continue;
    ord -= 1;
    store.rev += 1;
    store.r[key] = { rev: store.rev, ts: now, at: now, by: device, ord };
    changed = true;
  }
  return changed;
}

function capKind(store: Store, kind: Kind, cap: number, now: number): boolean {
  const live = Object.entries(store[kind]).filter(([, r]) => !r.del);
  if (live.length <= cap) return false;
  const score = (r: StoreRecord) => (kind === 'r' ? (r.ord ?? r.rev) : kind === 'f' ? r.rev : r.ts);
  live.sort(([, a], [, b]) => score(b) - score(a) || b.rev - a.rev);
  for (const [key, r] of live.slice(cap)) {
    store.rev += 1;
    store[kind][key] = keepDeletion(r, { rev: store.rev, ts: r.ts, at: now, by: '', del: true, cap: true });
  }
  return true;
}

function enforceCaps(store: Store, now: number): boolean {
  const a = capKind(store, 'h', HISTORY_CAP, now);
  const b = capKind(store, 'p', PROGRESS_CAP, now);
  const c = capKind(store, 'f', FAV_CAP, now);
  const d = capKind(store, 'r', RECENT_CAP, now);
  return a || b || c || d;
}

function toPull(kind: 'h' | 'p', k: string, rec: StoreRecord): PullRecord {
  const out: PullRecord = { kind, k, rev: rec.rev, ts: rec.ts, by: rec.by };
  if (rec.v) out.v = rec.v;
  if (rec.del) out.del = true;
  if (rec.cap) out.cap = true;
  return out;
}

/** 观看记录 / 进度改动落在哪个键上（其他种类不用） */
function recordKey(op: SyncOp): string | null {
  if (op.kind === 'h') {
    if (op.del === true) return cleanHistoryKey(op.k);
    const v = cleanHistoryValue(op.v);
    return v ? historyKey(v.title) : null;
  }
  if (op.kind === 'p') return splitProgressKey(op.k) ? op.k : null;
  return null;
}

/** 一台设备的一次请求：先并首次同步的数据，再按 seq 顺序处理改动，最后执行上限 */
export function applyBatch(
  store: Store,
  batch: Batch,
  ctx: { now: number; isAdultUrl?: (url: string) => boolean }
): BatchResult {
  const now = ctx.now;
  const device = batch.device;
  // 设备时钟只要是个正数就拿来换算（电视开机还没对上网络时间时停在 1970 年，它记的时间照样能比）；
  // 换算后夹在 2000 年到现在之间（时钟坏得离谱的，东西照样收，只是算最旧的）
  const clockOk = typeof batch.now === 'number' && Number.isFinite(batch.now) && batch.now > 0;
  const skew = clockOk ? now - batch.now : 0;
  const at = (ts: unknown) => {
    const t = typeof ts === 'number' && Number.isFinite(ts) ? ts + skew : now;
    return Math.max(EARLIEST_TS, Math.min(now, Math.round(t)));
  };
  const isAdult = (u?: string) => !!u && !!ctx.isAdultUrl && ctx.isAdultUrl(normalizeSourceUrl(u));
  const result: BatchResult = { acks: {}, truth: [], changed: false };
  if (batch.seed && typeof batch.seed === 'object') {
    if (applySeed(store, device, batch.seed, at, now, isAdult)) result.changed = true;
  }
  const ops = (Array.isArray(batch.ops) ? batch.ops : [])
    .filter((o): o is SyncOp => !!o && typeof o === 'object' && typeof o.seq === 'number' && Number.isFinite(o.seq))
    .slice(0, MAX_OPS)
    .sort((a, b) => a.seq - b.seq);
  const devices = (store.devices ??= {});
  const seen = devices[device]?.seq ?? 0;
  let maxSeq = seen;
  for (const op of ops) {
    if (!Number.isSafeInteger(op.seq) || op.seq < 1 || op.seq > MAX_SEQ) {
      // 序号不像真的（坏掉的客户端）：不收，也不记——否则服务端会把这台设备以后的改动都当成重发的
      result.acks[op.seq] = false;
      continue;
    }
    if (op.seq <= seen) {
      // 处理过的（回执丢了又发了一遍）：不再执行，回给它这个键现在的样子
      result.acks[op.seq] = true;
      const key = recordKey(op);
      const rec = key && (op.kind === 'h' || op.kind === 'p') ? store[op.kind][key] : undefined;
      if (rec && key && (op.kind === 'h' || op.kind === 'p')) result.truth.push(toPull(op.kind, key, rec));
      continue;
    }
    maxSeq = Math.max(maxSeq, op.seq);
    const { verdict, key } = applyOp(store, device, op, at(op.ts), now, isAdult);
    result.acks[op.seq] = verdict === 'ok';
    if (verdict === 'ok') result.changed = true;
    if (verdict === 'stale' && key && (op.kind === 'h' || op.kind === 'p')) {
      const rec = store[op.kind][key];
      result.truth.push(rec ? toPull(op.kind, key, rec) : { kind: op.kind, k: key, rev: store.rev, ts: now, by: '', del: true });
    }
  }
  if (maxSeq > seen) {
    devices[device] = { seq: maxSeq, at: now };
    result.changed = true;
  }
  if (enforceCaps(store, now)) result.changed = true;
  return result;
}

function maxRev(map: Record<string, StoreRecord>): number {
  let m = 0;
  for (const r of Object.values(map)) if (r.rev > m) m = r.rev;
  return m;
}

/**
 * 设备拉取：since 之后的改动（按 rev 排好）。
 * since 为 0、数据身份（epoch）不对、since 比现在还大（服务端数据被重置）、或早于墓碑清理范围：给完整列表。
 * 比 since 新的那次清空也带上：增量里一直带；完整列表只在设备说了同一个数据身份时带（它的 since 才是这份数据里的
 * 位置——入场时服务端还是空的、一直是 0，或者落后到墓碑清理范围之外），首次同步的回执不带。
 * lists：这次请求里有收藏 / 最近看的改动，回执时把整份带上（设备据此对齐）。
 */
export function pull(store: Store, since: number, epoch?: string, lists = false): Pull {
  const full =
    !(since > 0) || (epoch !== undefined && epoch !== store.epoch) || since > store.rev || since < store.prunedRev;
  const records: PullRecord[] = [];
  for (const kind of ['h', 'p'] as const) {
    for (const [k, rec] of Object.entries(store[kind])) {
      if (full ? rec.del : rec.rev <= since) continue;
      records.push(toPull(kind, k, rec));
    }
  }
  records.sort((a, b) => a.rev - b.rev);
  const out: Pull = { epoch: store.epoch, rev: store.rev, full, records };
  if (store.clear && store.clear.rev > since && (!full || (epoch !== undefined && epoch === store.epoch))) {
    out.clear = { rev: store.clear.rev, by: store.clear.by };
  }
  if (full || lists || maxRev(store.f) > since) {
    out.fav = Object.entries(store.f)
      .filter(([, r]) => !r.del)
      .sort(([, a], [, b]) => a.rev - b.rev)
      .map(([k]) => k);
  }
  if (full || lists || maxRev(store.r) > since) {
    out.recent = Object.entries(store.r)
      .filter(([, r]) => !r.del)
      .sort(([, a], [, b]) => (b.ord ?? b.rev) - (a.ord ?? a.rev))
      .map(([k]) => k);
  }
  return out;
}

/** 清理过期墓碑（删除超过 TOMBSTONE_TTL_MS 的）；返回有没有清 */
export function prune(store: Store, now: number): boolean {
  let changed = false;
  for (const kind of ['h', 'p', 'f', 'r'] as const) {
    for (const [k, rec] of Object.entries(store[kind])) {
      if (!rec.del || now - rec.at < TOMBSTONE_TTL_MS) continue;
      delete store[kind][k];
      store.prunedRev = Math.max(store.prunedRev, rec.rev);
      const delTs = rec.cap ? rec.delTs : rec.ts;
      if (delTs !== undefined) store.prunedTs = Math.max(store.prunedTs, delTs);
      changed = true;
    }
  }
  // 一年没出现过的设备：忘掉它处理到哪了（它再来就是一台新设备，seq 从头算也不会被当成重发）
  for (const [id, d] of Object.entries(store.devices ?? {})) {
    if (now - d.at > DEVICE_TTL_MS) {
      delete store.devices![id];
      changed = true;
    }
  }
  return changed;
}

// —— 客户端 ——

function toValue(r: HistoryRow): HistoryValue {
  const v: HistoryValue = {
    title: r.title,
    sourceKey: r.sourceKey,
    vodId: r.vodId,
    episodeIndex: r.episodeIndex,
    totalEpisodes: r.totalEpisodes,
    playbackPosition: r.playbackPosition,
    duration: r.duration,
  };
  if (r.sourceUrl) v.sourceUrl = r.sourceUrl;
  if (r.pic) v.pic = r.pic;
  return v;
}

function validEntry(e: unknown): e is TitleProgressEntry {
  return Array.isArray(e) && e.length >= 3 && e.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/**
 * 首次同步要上传的数据（在应用服务端的任何东西之前算）。
 * - 观看记录：普通源上的，加上内容上过服务端的（synced，比如别的设备在这台不认得的源上看的——重新做首次同步时
 *   不带上，完整列表回来就会把它删掉）；同名多条取本机最新的一条；18+ 源上的从不上传，本机认不出的源上、
 *   又从没上过服务端的（本机留着的）也不上传；
 * - 进度表（只按片名记）：有同名普通观看记录作证、且不比那条记录新太多的才共享，其余留在本机；
 *   这部片有一条不在普通源上的记录（18+、认不出来的，上没上过服务端都一样）就整部只留在本机；
 *   进度表里没有、普通源上的观看记录里有位置的（当前这集），用记录里的位置补上；
 * - 收藏、最近看原样。
 */
export function buildSeed(local: LocalData, classify: (sourceKey: string, sourceUrl?: string) => SourceClass): SeedResult {
  const sharedRows: HistoryRow[] = [];
  /** 普通源上的记录（只有它们的位置能补进进度表） */
  const normal = new Set<string>();
  /** 进度只留本机的片名：有记录不在这台知道的普通源上 */
  const blocked = new Set<string>();
  let leftOut = 0;
  for (const r of local.rows) {
    const c = classify(r.sourceKey, r.sourceUrl);
    if (c !== 'shared') blocked.add(historyKey(r.title));
    if (c === 'shared' || (c === 'unknown' && r.synced === true)) {
      sharedRows.push(r);
      if (c === 'shared') normal.add(r.id);
      continue;
    }
    leftOut += 1;
  }
  const best = new Map<string, HistoryRow>();
  for (const r of sharedRows) {
    const k = historyKey(r.title);
    if (!k) continue;
    const b = best.get(k);
    if (!b || r.timestamp > b.timestamp) best.set(k, r);
  }
  const h: SeedItem[] = [...best.entries()].map(([k, r]) => ({ k, v: toValue(r), ts: r.timestamp }));

  const shared: TitleProgressMap = {};
  const keepLocal: TitleProgressMap = {};
  for (const [key, e] of Object.entries(local.titleMap)) {
    if (!validEntry(e)) continue;
    const parts = splitProgressKey(key);
    const r = parts ? best.get(parts.title) : undefined;
    if (parts && r && !blocked.has(parts.title) && e[2] <= r.timestamp + ATTRIBUTE_SLACK_MS) shared[key] = e;
    else keepLocal[key] = e;
  }
  const p: SeedItem[] = Object.entries(shared).map(([k, e]) => ({ k, v: [e[0], e[1]] as ProgressValue, ts: e[2] }));
  for (const [k, r] of best) {
    const pk = `${k}#${Math.max(0, Math.floor(r.episodeIndex || 0))}`;
    if (!normal.has(r.id) || shared[pk] || keepLocal[pk]) continue;
    if (r.playbackPosition > 5 && r.duration > 0 && r.playbackPosition < r.duration - FINISHED_TAIL_S) {
      p.push({ k: pk, v: [r.playbackPosition, r.duration], ts: r.timestamp });
    }
  }
  return {
    seed: { h, p, f: [...local.fav], r: [...local.recent] },
    shared,
    keepLocal,
    backupRows: sharedRows,
    excluded: { rows: leftOut, titleProgress: Object.keys(keepLocal).length },
  };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 把服务端的改动落到本机（只算要做什么，不产生任何同步改动——所以两台设备不会互相删来删去）：
 * - 观看记录：远端的一条替换本机同名的共享记录（源 key 按源地址换成本机的）；删除按片名；
 * - 本机不能共享、内容也从没上过服务端的记录（共享之前本机就有的 18+ 源的、本机认不出来源的——比如已经从
 *   片源文件里删掉的源）别的设备看不到：同步从不删、从不覆盖它们（首次同步、增量、删除、清空、完整列表都一样）；
 *   上过服务端的（带 synced：同步写进来的、本机发出去的），哪怕这台设备不认得它的源，也照样跟着服务端改、删；
 * - 本机还没发出去的改动不被远端的旧值覆盖；别的设备的删除 / 清空照样生效（那些改动发上去也不会被收）；
 * - 完整列表：以它为准，本机同步过的条目不在里面的删掉；本机留着的记录和未发出的改动保留。
 */
export function planApply(local: LocalData, remote: Pull, opts: ApplyOptions): ApplyPlan {
  const { me, pending, remapKey, classify } = opts;
  const isPending = (kind: Kind, k: string) => pending.has(pendingId(kind, k));
  const rows = new Map(local.rows.map((r) => [r.id, r] as const));
  let titleMap: TitleProgressMap = { ...local.titleMap };
  const progressOf: string[] = [];
  let cleared = false;
  // 同步能改、能删的：这台设备能共享的，或者内容上过服务端的（比如别的设备在这台不认得的源上看的，同步写进来的）
  const syncOwns = (r: HistoryRow) => r.synced === true || classify(r.sourceKey, r.sourceUrl) === 'shared';

  const deleteTitle = (k: string) => {
    for (const r of [...rows.values()]) if (historyKey(r.title) === k && syncOwns(r)) rows.delete(r.id);
  };
  const putRecord = (k: string, v: HistoryValue, ts: number) => {
    const sourceKey = remapKey(v.sourceKey, v.sourceUrl);
    const id = `${sourceKey}_${v.vodId}`;
    deleteTitle(k);
    const mine = rows.get(id);
    // 正好和本机一条留着的记录（不能共享、没上过服务端）同一个 id：留本机的
    if (mine && !syncOwns(mine)) return;
    rows.set(id, { ...v, sourceKey, id, timestamp: ts, synced: true });
  };

  if (remote.full) {
    // 完整列表里也可能带着别的设备的清空（比这台上次拉取新）：和增量里的清空一样，按线路记的进度也删（见 sync-engine）
    cleared = !!remote.clear && remote.clear.by !== me;
    const serverH = new Map<string, PullRecord>();
    const serverP: TitleProgressMap = {};
    for (const rec of remote.records) {
      if (rec.del) continue;
      if (rec.kind === 'h') serverH.set(rec.k, rec);
      else if (Array.isArray(rec.v)) serverP[rec.k] = [rec.v[0], rec.v[1], rec.ts];
    }
    for (const r of [...rows.values()]) {
      const k = historyKey(r.title);
      if (isPending('h', k) || serverH.has(k)) continue;
      if (!syncOwns(r)) continue;
      rows.delete(r.id);
      // 单删的（不是清空）按线路记的进度留着，和增量里一样
      if (cleared) progressOf.push(r.id);
    }
    for (const [k, rec] of serverH) if (!isPending('h', k) && rec.v && !Array.isArray(rec.v)) putRecord(k, rec.v, rec.ts);
    const next: TitleProgressMap = {};
    for (const [k, e] of Object.entries(serverP)) if (!isPending('p', k)) next[k] = e;
    for (const [k, e] of Object.entries(local.titleMap)) {
      const op = pending.get(pendingId('p', k));
      if (op && !op.del) next[k] = e;
    }
    titleMap = next;
  } else {
    if (remote.clear && remote.clear.by !== me) {
      cleared = true;
      for (const r of [...rows.values()]) {
        if (!syncOwns(r)) continue;
        rows.delete(r.id);
        progressOf.push(r.id);
      }
      titleMap = {};
    }
    for (const rec of [...(opts.truth ?? []), ...remote.records]) {
      if (rec.del) {
        // 自己删的本机早就删了（之后可能又看了，别删掉新的）；上限挤掉的输给本机还没发出去的改动
        if (rec.by === me && !rec.cap) continue;
        if (rec.cap && isPending(rec.kind, rec.k)) continue;
        if (rec.kind === 'h') deleteTitle(rec.k);
        else delete titleMap[rec.k];
        continue;
      }
      if (isPending(rec.kind, rec.k) || !rec.v) continue;
      if (rec.kind === 'h' && !Array.isArray(rec.v)) putRecord(rec.k, rec.v, rec.ts);
      else if (rec.kind === 'p' && Array.isArray(rec.v)) titleMap[rec.k] = [rec.v[0], rec.v[1], rec.ts];
    }
  }

  let fav = local.fav;
  if (remote.fav) {
    const set = new Set(remote.fav);
    for (const op of pending.values()) {
      if (op.kind !== 'f') continue;
      if (op.del) set.delete(op.k);
      else set.add(op.k);
    }
    const next = local.fav.filter((x) => set.has(x));
    for (const x of set) if (!next.includes(x)) next.push(x);
    fav = next;
  }
  let recent = local.recent;
  if (remote.recent) {
    const top = local.recent.filter((x) => isPending('r', x));
    recent = [...top, ...remote.recent.filter((x) => !top.includes(x))].slice(0, RECENT_CAP);
  }

  const before = new Map(local.rows.map((r) => [r.id, r] as const));
  const rowsDelete = local.rows.filter((r) => !rows.has(r.id)).map((r) => r.id);
  const rowsPut = [...rows.values()].filter((r) => !sameJson(before.get(r.id), r));
  return {
    rowsPut,
    rowsDelete,
    titleMap,
    fav,
    recent,
    progressOf,
    cleared,
    changed: {
      h: rowsPut.length > 0 || rowsDelete.length > 0,
      p: !sameJson(local.titleMap, titleMap),
      f: !sameJson(local.fav, fav),
      r: !sameJson(local.recent, recent),
    },
  };
}
