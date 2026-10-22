import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchDoubanBrowse, type BrowseKind, type BrowseSort } from '@/lib/douban-browse';

export const runtime = 'nodejs';

const KINDS: BrowseKind[] = ['movie', 'tv', 'show', 'anime', 'doc'];
const SORTS: BrowseSort[] = ['U', 'T', 'S', 'R'];

/** 豆瓣筛选浏览：类型 / 地区 / 年代 / 平台 / 评分 / 排序，start 翻页 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const sp = new URL(req.url).searchParams;
  const kind = (KINDS as string[]).includes(sp.get('kind') || '') ? (sp.get('kind') as BrowseKind) : 'movie';
  const sort = (SORTS as string[]).includes(sp.get('sort') || '') ? (sp.get('sort') as BrowseSort) : 'U';
  try {
    const result = await fetchDoubanBrowse({
      kind,
      sort,
      genre: sp.get('genre') || '',
      region: sp.get('region') || '',
      year: sp.get('year') || '',
      platform: sp.get('platform') || '',
      minScore: parseInt(sp.get('score') || '0', 10) || 0,
      start: parseInt(sp.get('start') || '0', 10) || 0,
      count: parseInt(sp.get('count') || '30', 10) || 30,
    });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : '豆瓣筛选获取失败' }, { status: 502 });
  }
}
