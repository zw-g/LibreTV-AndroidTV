import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { adultCategories, browseAdult } from '@/lib/adult-catalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 18+ 专区（见 lib/adult-catalog.ts）。
 *
 * GET /api/adult?cats=1          → 有内容的分类
 * GET /api/adult?cat=latest&pg=1 → 某个分类的一页（各成人站合并、去重、过滤高风险内容）
 *
 * 只在电视 / 浏览器里开了「成人模式」并输对密码后才会请求；接口本身和其他接口一样要先过访问密码。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const sp = new URL(req.url).searchParams;
  try {
    if (sp.get('cats') === '1') {
      return NextResponse.json({ categories: await adultCategories() }, { headers: { 'Cache-Control': 'no-store' } });
    }
    const cat = (sp.get('cat') || 'latest').trim();
    if (!/^[\w-]{1,20}$/.test(cat)) return jsonError('无效的分类', 400);
    const pg = Math.min(Math.max(parseInt(sp.get('pg') || '1', 10) || 1, 1), 500);
    return NextResponse.json(await browseAdult(cat, pg), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    return jsonError(err instanceof Error ? err.message : '加载失败', 502);
  }
}
