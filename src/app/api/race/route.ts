import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { withHostLimit } from '@/lib/host-gate';
import { raceOne } from '@/lib/race-probe';
import type { RaceItem, RaceResult } from '@/lib/types';

export const runtime = 'nodejs';

/**
 * 抢线：同一部片的所有线路同时测「起播速度」，NDJSON 逐条推送（先测完的先到）。
 *
 * POST { items: [{ source, id }], index }  → 每行一个 RaceResult，首行是心跳 { ping: true }
 *
 * 播放页拿到第一条可播的结果就能起播；其余结果陆续到达，用来给线路分类排序（4K / 1080P / 720P…）。
 */

/** 一部片最多同时测这么多条线路（19 个采集站 × 同名多版本，40 足够） */
const MAX_ITEMS = 40;

/**
 * 同时在测的线路数。
 * 不同采集站各自独立，并发主要受本机出站连接限制；同一个源站 host 还另有 withHostLimit（3）兜底。
 */
const CONCURRENCY = 12;

function isRaceItem(v: unknown): v is RaceItem {
  if (!v || typeof v !== 'object') return false;
  const item = v as { source?: unknown; id?: unknown };
  if (!item.source || typeof item.source !== 'object') return false;
  const s = item.source as Record<string, unknown>;
  if (typeof s.key !== 'string' || typeof s.url !== 'string' || !/^https?:\/\//.test(s.url)) return false;
  return typeof item.id === 'string' && /^[\w-]{1,64}$/.test(item.id);
}

/** 本站对外 origin：电视里的页面地址（http://10.0.0.x:8080）。拿它测跨域头，结论才和真实播放一致 */
function requestOrigin(req: Request): string | undefined {
  const origin = req.headers.get('origin');
  if (origin && /^https?:\/\/[^/]+$/.test(origin)) return origin;
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  if (!host) return undefined;
  const proto = (req.headers.get('x-forwarded-proto') || new URL(req.url).protocol.replace(':', '')).split(',')[0].trim();
  return `${proto}://${host}`;
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  let body: { items?: unknown; index?: unknown };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: '请求格式错误' }, { status: 400 });
  }
  const items = Array.isArray(body.items) ? body.items.filter(isRaceItem).slice(0, MAX_ITEMS) : [];
  if (items.length === 0) return NextResponse.json({ error: '请提供要测的线路' }, { status: 400 });
  const index = Math.max(0, Math.min(9999, Math.floor(Number(body.index) || 0)));
  const origin = requestOrigin(req);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (payload: RaceResult | { ping: true }) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(payload) + '\n'));
        } catch {
          closed = true; // 客户端已断开
        }
      };
      send({ ping: true });

      let cursor = 0;
      const lane = async () => {
        for (;;) {
          if (closed || req.signal.aborted) return;
          const i = cursor++;
          if (i >= items.length) return;
          const item = items[i];
          try {
            // per-host 闸门：同一采集站的多个版本共用一个 host，不同时打满它
            send(await withHostLimit(item.source.url, () => raceOne(item, index, { signal: req.signal, origin })));
          } catch {
            // 客户端中止：不再推送
            if (req.signal.aborted) return;
            send({ sourceKey: item.source.key, vodId: item.id, ok: false, error: '测试失败', reason: 'network' });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, lane));
      closed = true;
      try {
        controller.close();
      } catch {
        /* 已断开 */
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  });
}
