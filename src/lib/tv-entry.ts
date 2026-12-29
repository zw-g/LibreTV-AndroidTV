import { normalizeTitle } from './cms-parser';

/**
 * 电视上在搜索结果卡片上按 OK：从观看记录里找这部片看到哪了（共享观看历史打开时，记录可能是别的电视播的）。
 */

/** 一张结果卡片（同名同年份的结果合成一张）：名字、年份、里面各条线路 */
export interface EntryGroup {
  name: string;
  year?: string;
  items: ReadonlyArray<{ sourceKey: string; vodId: string | number }>;
}

/** 观看记录的一行（db.ts 的 HistoryEntry 就是这个形状） */
export interface EntryRow {
  id: string;
  title: string;
  episodeIndex: number;
  totalEpisodes: number;
  playbackPosition: number;
  duration: number;
  timestamp: number;
}

/**
 * 这张卡片该接着哪条记录看（最新的一条）：
 * - 记录的线路在这张卡片里；
 * - 或者片名一样——除非记录的线路在另一张同名、年份不同的卡片里（真正的翻拍分开算，和播放页测速时的规则一样）。
 *   共享观看历史打开时记录常常是别的电视播的，它的线路未必在这台的结果里；同名卡片又常常只是各源标的年份不一样。
 * groups：这次搜索的全部卡片；history：本机的观看记录。没有就 undefined（从第 1 集开始）。
 */
export function pickEntryRow<R extends EntryRow>(groups: readonly EntryGroup[], group: EntryGroup, history: readonly R[]): R | undefined {
  const lineId = (i: { sourceKey: string; vodId: string | number }) => `${i.sourceKey}_${i.vodId}`;
  const ids = new Set(group.items.map(lineId));
  const norm = normalizeTitle(group.name);
  const otherYear = (h: R) =>
    groups.some(
      (g) => g !== group && normalizeTitle(g.name) === norm && !!g.year && !!group.year && g.year !== group.year && g.items.some((i) => lineId(i) === h.id)
    );
  return history.filter((h) => ids.has(h.id) || (normalizeTitle(h.title) === norm && !otherYear(h))).sort((a, b) => b.timestamp - a.timestamp)[0];
}

/** 从那条记录的哪一集进：上次那集看完了（离片尾不到 60 秒）就下一集 */
export function entryEpisode(row: EntryRow | undefined): number {
  if (!row) return 0;
  let index = Math.max(0, row.episodeIndex || 0);
  const finished = row.duration > 0 && row.playbackPosition >= row.duration - 60;
  if (finished && row.totalEpisodes > index + 1) index += 1;
  return index;
}
