import { FINISHED_TAIL_S, PROGRESS_CAP, progressKey, type TitleProgressEntry, type TitleProgressMap } from './shared-history';
import { noteTitleProgress, noteTitleProgressDelete } from './sync-queue';

/**
 * 续播进度（按「片名 + 集」记）：换了线路也能接着播。以前在 tv-watch.tsx 里，现在电视和电脑浏览器共用。
 *
 * - 共享表 libretv-tv-progress：普通片子，开着共享观看历史时各设备共用（键名沿用电视上原来的，老数据还在）；
 * - 本机表 libretv-tv-progress-local：18+（专区里播的、或在播线路是 18+ 源）和首次同步时说不清来历的旧条目，
 *   只留在这台设备上、从不上传。在写入时就分开，所以共享开不开、以后开，18+ 都不会进共享表。
 */

export const SHARED_PROGRESS_KEY = 'libretv-tv-progress';
export const LOCAL_PROGRESS_KEY = 'libretv-tv-progress-local';

export interface TitleProgressOptions {
  /** 18+：专区里播的，或在播线路是 18+ 源 */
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

const entryPosition = (e: TitleProgressEntry | undefined): number | undefined =>
  Array.isArray(e) && typeof e[0] === 'number' ? e[0] : undefined;

/**
 * 续播从哪开始。shared：开着共享观看历史时，按片名记的是各设备里最新的一次（哪怕比这条线路自己记的靠前，
 * 比如别的电视从头重看了），以它为准；没开时和以前一样取两者较大的。
 */
export function resumePosition(byTitle: number, byLine: number, shared: boolean): number {
  if (shared) return byTitle > 0 ? byTitle : byLine;
  return Math.max(byTitle, byLine);
}

/** 这部片这一集上次看到哪（秒）；没有记录返回 0。18+ 只看本机表 */
export function readTitleProgress(title: string, index: number, opts: Pick<TitleProgressOptions, 'adult'>): number {
  const id = progressKey(title, index);
  if (opts.adult) return entryPosition(readProgressMap(LOCAL_PROGRESS_KEY)[id]) ?? 0;
  return entryPosition(readProgressMap(SHARED_PROGRESS_KEY)[id]) ?? entryPosition(readProgressMap(LOCAL_PROGRESS_KEY)[id]) ?? 0;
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
