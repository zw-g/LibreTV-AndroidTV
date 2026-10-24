/**
 * 直播频道搜索（电视遥控器用：拼音首字母 / 全拼 / 英文 / 台号）。
 *
 * 纯函数、零依赖：客户端（电视）用它在本地频道表里搜。
 * 中文台名的拼音由服务端（lib/live-pinyin.ts，用 pinyin-pro）算好放进频道表的 py 字段，
 * 电视端不用加载拼音库。
 *
 * 匹配优先级（越小越靠前）：
 *   0 台名或拼音完全一样（cnn = CNN，hnws = 湖南卫视）
 *   1 台名或拼音开头一样（cctv5 → CCTV-5 体育；hunan → 湖南卫视）
 *   2 英文台名里某个词开头一样（news → CBS News 24/7）
 *   3 台名里包含
 *   4 拼音里包含（tyss → CCTV-5+ 体育赛事）
 * 同一优先级里：收藏的在前 → 中文 / 地方台 / 英文 / 其他语言 → 频道表里的原顺序（央视按台号、卫视按人气）。
 */

export interface SearchableChannel {
  id: string;
  name: string;
  /** 拼音搜索键（小写，如 hnws / hunanweishi） */
  py?: string[];
}

export interface SearchEntry {
  id: string;
  /** 台名归一（小写、去空格标点；中文保留） */
  norm: string;
  /** 英文台名里每个词（小写） */
  words: string[];
  keys: string[];
  /** 排序用：分区（中文 0 / 地方台 1 / 英文 2 / 其他 3）*100000 + 频道表顺序 */
  rank: number;
}

/** 台名 / 查询归一：NFKC、小写，只留字母数字和汉字 */
export function normText(s: string): string {
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u3400-\u9fff\uf900-\ufaff]/g, '');
}

const SECTION_RANK: Record<string, number> = { zh: 0, local: 1, en: 2, other: 3 };

export function buildSearchIndex(
  channels: Array<SearchableChannel & { cat: string }>,
  sectionOf: (cat: string) => string
): SearchEntry[] {
  return channels.map((c, i) => ({
    id: c.id,
    norm: normText(c.name),
    words: c.name
      .normalize('NFKC')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
    keys: c.py ?? [],
    rank: (SECTION_RANK[sectionOf(c.cat)] ?? 3) * 100_000 + i,
  }));
}

function scoreOf(e: SearchEntry, q: string): number {
  if (e.norm === q || e.keys.includes(q)) return 0;
  // 台名开头和拼音开头算同一档：hunan 时「湖南卫视」（卫视，排得靠前）不会被英文名的「Hunan TV」压下去
  if (e.norm.startsWith(q) || e.keys.some((k) => k.startsWith(q))) return 1;
  if (e.words.some((w) => w.startsWith(q))) return 2;
  if (e.norm.includes(q)) return 3;
  if (e.keys.some((k) => k.includes(q))) return 4;
  return -1;
}

/** 搜台：返回排好序的频道 id（最多 limit 个）和总共找到几个 */
export function searchChannels(
  index: SearchEntry[],
  query: string,
  opts: { limit?: number; favorites?: ReadonlySet<string> } = {}
): { ids: string[]; total: number } {
  const q = normText(query);
  if (!q) return { ids: [], total: 0 };
  const fav = opts.favorites;
  const hits: Array<{ id: string; s: number; r: number; len: number }> = [];
  for (const e of index) {
    const s = scoreOf(e, q);
    if (s < 0) continue;
    hits.push({ id: e.id, s: s * 2 - (fav?.has(e.id) ? 1 : 0), r: e.rank, len: e.norm.length });
  }
  hits.sort((a, b) => a.s - b.s || a.r - b.r || a.len - b.len);
  return { ids: hits.slice(0, opts.limit ?? 80).map((h) => h.id), total: hits.length };
}
