import { fetchUpstream, getCache, setCache } from './fetch-utils';
import type { DoubanItem } from './types';

/**
 * 豆瓣移动版「选影视」筛选接口（rexxar），服务端直连 + 缓存。
 * 类型 × 地区 × 年代 × 平台 × 评分 × 排序 任意组合，每个组合最多约 500 条，按 start 翻页。
 */
const REXXAR = 'https://m.douban.com/rexxar/api/v2';
const CACHE_TTL = 30 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

export type BrowseKind = 'movie' | 'tv' | 'show' | 'anime' | 'doc';
export type BrowseSort = 'U' | 'T' | 'S' | 'R';

export interface BrowseParams {
  kind: BrowseKind;
  genre?: string;
  region?: string;
  year?: string;
  platform?: string;
  /** 最低评分 0-9（0 = 不限） */
  minScore?: number;
  sort: BrowseSort;
  start: number;
  count: number;
}

export interface BrowseResult {
  items: DoubanItem[];
  total: number;
  start: number;
  hasMore: boolean;
}

interface RexxarItem {
  id?: string;
  type?: string;
  title?: string;
  pic?: { normal?: string; large?: string };
  rating?: { value?: number } | null;
  card_subtitle?: string;
  year?: string;
  episodes_info?: string;
}

/** 剧集类（综艺 / 动漫 / 纪录片）在豆瓣里都是带固定「类型」的 tv 条目；电影的类型由用户选 */
const KIND_BASE: Record<BrowseKind, { endpoint: 'movie' | 'tv'; type?: string }> = {
  movie: { endpoint: 'movie' },
  tv: { endpoint: 'tv', type: '电视剧' },
  show: { endpoint: 'tv', type: '综艺' },
  anime: { endpoint: 'tv', type: '动画' },
  doc: { endpoint: 'tv', type: '纪录片' },
};

const clean = (v?: string) => {
  const s = (v || '').trim();
  return s && s !== '全部' ? s.slice(0, 20) : '';
};

/** "2026 / 中国大陆 / 剧情 犯罪 / 导演 / 主演" → "2026 · 中国大陆" */
function shortSubtitle(s?: string): string | undefined {
  if (!s) return undefined;
  const parts = s.split(' / ').map((x) => x.trim()).filter(Boolean);
  const out = parts.slice(0, 2).join(' · ');
  return out || undefined;
}

export async function fetchDoubanBrowse(p: BrowseParams): Promise<BrowseResult> {
  const base = KIND_BASE[p.kind];
  const genre = clean(p.genre);
  const region = clean(p.region);
  const year = clean(p.year);
  const platform = base.endpoint === 'tv' ? clean(p.platform) : '';
  const minScore = Math.max(0, Math.min(9, Math.floor(p.minScore || 0)));

  const selected: Record<string, string> = {};
  const tags: string[] = [];
  if (base.type) {
    selected['类型'] = base.type;
    tags.push(base.type);
    if (genre && genre !== base.type) tags.push(genre);
  } else if (genre) {
    selected['类型'] = genre;
    tags.push(genre);
  }
  if (region) {
    selected['地区'] = region;
    tags.push(region);
  }
  if (year) tags.push(year);
  if (platform) tags.push(platform);
  // 豆瓣的「综合排序」在 tags 为空时只返回几条杂项（歌单 / 广告），用「电影」占位
  if (!tags.length) tags.push('电影');

  const start = Math.max(0, Math.min(p.start, 980));
  const count = Math.max(1, Math.min(p.count, 50));
  const cacheKey = `douban-browse:${base.endpoint}:${JSON.stringify(selected)}:${tags.join(',')}:${minScore}:${p.sort}:${start}:${count}`;
  const cached = getCache<BrowseResult>(cacheKey);
  if (cached) return cached;

  const sp = new URLSearchParams({
    refresh: '0',
    start: String(start),
    count: String(count),
    selected_categories: JSON.stringify(selected),
    uncollect: 'false',
    score_range: `${minScore},10`,
    tags: tags.join(','),
    sort: p.sort,
  });
  const res = await fetchUpstream(`${REXXAR}/${base.endpoint}/recommend?${sp.toString()}`, {
    timeoutMs: 10000,
    retries: 1,
    headers: { 'User-Agent': UA, Referer: 'https://m.douban.com/movie/', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`豆瓣筛选请求失败 (HTTP ${res.status})`);
  const data = (await res.json()) as { items?: RexxarItem[]; total?: number; msg?: string };
  if (!Array.isArray(data.items)) throw new Error(data.msg || '豆瓣筛选返回格式异常');

  const isTv = base.endpoint === 'tv';
  const items: DoubanItem[] = data.items
    .filter((it) => it.type === base.endpoint && it.id && it.title)
    .map((it) => ({
      id: String(it.id),
      title: String(it.title),
      cover: it.pic?.large || it.pic?.normal || '',
      rating:
        it.rating && typeof it.rating.value === 'number' && it.rating.value > 0 ? it.rating.value.toFixed(1) : undefined,
      isTv,
      subtitle: shortSubtitle(it.card_subtitle),
      badge: isTv && it.episodes_info ? String(it.episodes_info).slice(0, 12) : undefined,
    }));
  const total = Number(data.total) || 0;
  const result: BrowseResult = {
    items,
    total,
    start,
    // 豆瓣偶尔在页里插入非影视条目（榜单 / 广告），按原始条数判断是否还有下一页
    hasMore: data.items.length > 0 && start + count < total,
  };
  setCache(cacheKey, result, CACHE_TTL);
  return result;
}
