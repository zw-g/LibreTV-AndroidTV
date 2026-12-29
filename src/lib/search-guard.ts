import { normalizeSourceUrl } from './shared-history';

/** 标了 18+ 的预置站地址（规范化），从设备手上的预置采集站列表算 */
export function adultUrlsOf(list: readonly { url?: string; isAdult?: boolean }[]): Set<string> {
  return new Set(list.filter((s) => s.isAdult === true).map((s) => normalizeSourceUrl(s.url)));
}

/** 一个源算不算 18+：它自己标了，或者它的地址是标了 18+ 的预置站 */
export function isAdultSource(s: { url?: string; isAdult?: boolean }, adultUrls?: ReadonlySet<string>): boolean {
  return s.isAdult === true || (!!adultUrls && adultUrls.size > 0 && adultUrls.has(normalizeSourceUrl(s.url)));
}

/**
 * 普通搜索（首页搜索、电视上抢线、换源）在「成人内容过滤」开着时不问 18+ 的源，不管设备勾没勾：
 * 以前设备按 key 记勾选、片源文件一改 key 就整体移位，勾着的普通站会指向排在后面的 18+ 站，而「成人内容过滤」
 * 只按分类名过滤结果。filterAdult 为 false（过滤关着，或者 18+ 专区里抢线）时原样不动。
 * skipped：没问的那些（服务端照样给每个回一条空结果，「已就绪 x/y 个源」能走到头）。
 */
export function splitAdultSources<T extends { url?: string; isAdult?: boolean }>(
  sources: readonly T[],
  filterAdult: boolean,
  adultUrls?: ReadonlySet<string>
): { keep: T[]; skipped: T[] } {
  if (!filterAdult) return { keep: [...sources], skipped: [] };
  const keep: T[] = [];
  const skipped: T[] = [];
  for (const s of sources) (isAdultSource(s, adultUrls) ? skipped : keep).push(s);
  return { keep, skipped };
}
