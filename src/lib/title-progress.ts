import { FINISHED_TAIL_S, PROGRESS_CAP, classifySourceUrl, progressKey, type TitleProgressEntry, type TitleProgressMap } from './shared-history';
import { noteTitleProgress, noteTitleProgressDelete } from './sync-queue';

/**
 * 续播进度（按「片名 + 集」记）：换了线路也能接着播。以前在 tv-watch.tsx 里，现在电视和电脑浏览器共用。
 *
 * - 共享表 libretv-tv-progress：普通片子，开着共享观看历史时各设备共用（键名沿用电视上原来的，老数据还在）；
 * - 本机表 libretv-tv-progress-local：18+（专区里播的、或在播线路是 18+ 源）、在这台设备不知道是普通源的线路上
 *   播的（已经从片源文件里删掉的源、只有别的设备上才有的源）和首次同步时说不清来历的旧条目，只留在这台设备上、
 *   从不上传。在写入时就分开，所以共享开不开、以后开，18+ 都不会进共享表。
 */

export const SHARED_PROGRESS_KEY = 'libretv-tv-progress';
export const LOCAL_PROGRESS_KEY = 'libretv-tv-progress-local';

export interface TitleProgressOptions {
  /** 只记在本机表：18+（专区里播的，或在播线路是 18+ 源）、这台设备不知道是普通源的线路（见 progressStaysLocal） */
  adult: boolean;
  /** 在播线路的源地址（随进度一起发给服务端，服务端再挡一次 18+） */
  sourceUrl?: string;
}

export function readProgressMap(key: string): TitleProgressMap {
  try {
    const v = JSON.parse(localStorage.getItem(key) || '{}') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as TitleProgressMap) : {};
  } catch {
    return {};
  }
}

export function writeProgressMap(key: string, map: TitleProgressMap): void {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* 存储满了也不影响播放 */
  }
}

/** 超过上限：最久没更新的先丢 */
export function capProgressMap(map: TitleProgressMap): TitleProgressMap {
  const keys = Object.keys(map);
  if (keys.length > PROGRESS_CAP) {
    keys
      .sort((a, b) => (map[a]?.[2] ?? 0) - (map[b]?.[2] ?? 0))
      .slice(0, keys.length - PROGRESS_CAP)
      .forEach((k) => delete map[k]);
  }
  return map;
}

// —— 同一个位置不写第二遍 ——
// 暂停时播放器报一次位置，离开播放页时又报一次同一个位置。这中间别的设备可能已经改了它（看到了更后面、
// 换了一集）或者清空了：旧位置再写回去，就会盖掉别人更新的进度、把清掉的又带回来。所以这台设备为某个键
// 写过的位置，没变就不再写；真接着看了（位置变了）才算新的改动。
const lastWritten = new Map<string, number>();

function sameAsLastWrite(key: string, position: number): boolean {
  const prev = lastWritten.get(key);
  return prev !== undefined && Math.abs(prev - position) < 2;
}

/**
 * 这一行观看记录要不要更新进度（db.ts updateHistoryProgress 用）：这一行还在、集数和这个播放器在播的一致
 * （别的设备把这部片带到了另一集时，停在旧一集的播放器不该把自己的位置写上去），位置确实变了，
 * 也不是这台设备刚写过的同一个位置。返回 true 时记下这次的位置。
 */
export function historyProgressChanged(
  id: string,
  row: { episodeIndex: number; playbackPosition: number; duration: number } | undefined,
  episodeIndex: number,
  position: number,
  duration: number
): boolean {
  if (!row || row.episodeIndex !== episodeIndex) return false;
  if (Math.abs(row.playbackPosition - position) < 2 && Math.abs(row.duration - duration) < 2) return false;
  if (sameAsLastWrite(`h:${id}`, position)) return false;
  lastWritten.set(`h:${id}`, position);
  return true;
}

const entryPosition = (e: TitleProgressEntry | undefined): number | undefined =>
  Array.isArray(e) && typeof e[0] === 'number' ? e[0] : undefined;

/**
 * 在播的这条线路上记的续播进度只留在这台设备上（本机表，不进共享）：18+ 专区里播的、18+ 源，以及这台设备
 * 不知道是普通源的——已经从片源文件里删掉的源（可能原来标着 [18+]）、只有别的设备上才有的源（说不清是不是 18+）。
 * 两个播放页（电视、电脑）写进度、清进度都按它。lists：这台设备的源（预置的、订阅的、自己加的）
 */
export function progressStaysLocal(
  adultMode: boolean,
  line: { url?: string; isAdult?: boolean } | null | undefined,
  lists: readonly { url: string; isAdult?: boolean }[]
): boolean {
  return adultMode || !!line?.isAdult || classifySourceUrl(line?.url, lists) !== 'shared';
}

/**
 * 续播从哪开始。shared：开着共享观看历史时，按片名记的是各设备里最新的一次（哪怕比这条线路自己记的靠前，
 * 比如别的电视从头重看了），以它为准；没开时和以前一样取两者较大的。
 */
export function resumePosition(byTitle: number, byLine: number, shared: boolean): number {
  if (shared) return byTitle > 0 ? byTitle : byLine;
  return Math.max(byTitle, byLine);
}

/**
 * 这部片这一集上次看到哪（秒）；没有记录返回 0。18+ 只看本机表。
 * 别的线路：共享表和本机表（这台设备在别处的源上看的、首次同步时留下的旧条目）都有时取更新的那个
 */
export function readTitleProgress(title: string, index: number, opts: Pick<TitleProgressOptions, 'adult'>): number {
  const id = progressKey(title, index);
  const local = readProgressMap(LOCAL_PROGRESS_KEY)[id];
  if (opts.adult) return entryPosition(local) ?? 0;
  const shared = readProgressMap(SHARED_PROGRESS_KEY)[id];
  const newer = (a: TitleProgressEntry | undefined, b: TitleProgressEntry | undefined) =>
    entryPosition(a) === undefined ? b : entryPosition(b) === undefined ? a : (b?.[2] ?? 0) > (a?.[2] ?? 0) ? b : a;
  return entryPosition(newer(shared, local)) ?? 0;
}

/** 记进度：片尾 FINISHED_TAIL_S 秒内算看完（删掉这一条，下次从头播） */
export function writeTitleProgress(title: string, index: number, position: number, duration: number, opts: TitleProgressOptions): void {
  if (!Number.isFinite(duration) || duration <= 0 || position < 5) return;
  const key = opts.adult ? LOCAL_PROGRESS_KEY : SHARED_PROGRESS_KEY;
  const map = readProgressMap(key);
  const id = progressKey(title, index);
  if (position > duration - FINISHED_TAIL_S) {
    if (!(id in map)) return;
    delete map[id];
    writeProgressMap(key, map);
    if (!opts.adult) noteTitleProgressDelete(id);
    return;
  }
  map[id] = [Math.floor(position), Math.floor(duration), Date.now()];
  // 和这台设备上次为它写的是同一个位置（暂停后离开播放页）：不再写，免得盖掉别的设备新改的、带回清掉的
  if (sameAsLastWrite(`p:${key}:${id}`, position)) return;
  lastWritten.set(`p:${key}:${id}`, position);
  writeProgressMap(key, capProgressMap(map));
  if (!opts.adult) noteTitleProgress(id, position, duration, opts.sourceUrl);
}

/** 这一集播完了：删掉它的进度 */
export function clearTitleProgress(title: string, index: number, opts: Pick<TitleProgressOptions, 'adult'>): void {
  const key = opts.adult ? LOCAL_PROGRESS_KEY : SHARED_PROGRESS_KEY;
  const map = readProgressMap(key);
  const id = progressKey(title, index);
  if (!(id in map)) return;
  delete map[id];
  writeProgressMap(key, map);
  if (!opts.adult) noteTitleProgressDelete(id);
}
