import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { getCatalog, getCatalogStatus, refreshCatalog, reportBadLines, startLiveCatalog } from '@/lib/live-catalog';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 直播频道库：服务端整理好、测过能播的频道（见 lib/live-catalog.ts）。
 *
 * GET  /api/live/catalog            → 整个频道库（gzip，带 ETag；客户端缓存 + If-None-Match）
 * GET  /api/live/catalog?status=1   → 只要状态（检测进度、频道数）
 * POST /api/live/catalog  { bad: [url…] }   → 电视上播不了的线路，让后台优先复测
 * POST /api/live/catalog  { refresh: true } → 马上重新拉列表（平时 24 小时一次）
 */

let cache: { version: number; etag: string; gz: Buffer } | null = null;

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  startLiveCatalog();

  if (new URL(req.url).searchParams.get('status') === '1') {
    return NextResponse.json(getCatalogStatus(), { headers: { 'Cache-Control': 'no-store' } });
  }

  const catalog = getCatalog();
  if (!cache || cache.version !== catalog.version) {
    const body = Buffer.from(JSON.stringify(catalog));
    cache = {
      version: catalog.version,
      etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 20)}"`,
      gz: gzipSync(body, { level: 6 }),
    };
  }
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Encoding': 'gzip',
    ETag: cache.etag,
    // 允许电视缓存，但每次都来问一下有没有更新（没更新回 304，几十字节）
    'Cache-Control': 'no-cache',
    Vary: 'Accept-Encoding',
  };
  if (req.headers.get('if-none-match') === cache.etag) {
    return new Response(null, { status: 304, headers: { ETag: cache.etag, 'Cache-Control': 'no-cache' } });
  }
  return new Response(new Uint8Array(cache.gz), { headers });
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  let body: { bad?: unknown; refresh?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return jsonError('无效请求体', 400);
  }
  if (Array.isArray(body.bad)) {
    const urls = body.bad.filter((u): u is string => typeof u === 'string').slice(0, 50);
    return NextResponse.json({ marked: reportBadLines(urls) });
  }
  if (body.refresh === true) {
    void refreshCatalog(true);
    return NextResponse.json({ ok: true });
  }
  return jsonError('不支持的操作', 400);
}
