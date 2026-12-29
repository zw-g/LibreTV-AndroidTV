import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { isSharedHistoryEnabled, pullChanges, syncBatch, type SyncRequest } from '@/lib/shared-history-store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 共享观看历史（各设备的观看记录、续播进度、直播收藏 / 最近看合成一份，见 lib/shared-history.ts）。
 *
 * GET  /api/sync?since=<rev>&epoch=<id>   → since 之后的改动（since=0 或对不上时给完整列表）
 * POST /api/sync { device, epoch, since, now, ops[], seed?, backup? }
 *      → 每条改动收了没有、没收的那几条在服务端的样子，以及 since 之后的改动
 *
 * 和其他接口一样要登录（没有会话 401，没设密码 503）；SHARED_HISTORY=0 时 404（客户端就不再同步）。
 */

/** 首次同步带全部本机数据，几百 KB；再大就不对劲了 */
const MAX_BODY = 4 * 1024 * 1024;
const DEVICE_RE = /^[A-Za-z0-9_-]{6,64}$/;

/** 读请求体，超过 max 字节就停（没带长度的分块请求也不整个读进来）；超了返回 null */
async function readBody(req: Request, max: number): Promise<string | null> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function disabled() {
  return NextResponse.json({ error: '共享观看历史已关闭', disabled: true }, { status: 404 });
}

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isSharedHistoryEnabled()) return disabled();
  const sp = new URL(req.url).searchParams;
  const since = Math.max(0, Math.floor(Number(sp.get('since')) || 0));
  const epoch = sp.get('epoch') || undefined;
  try {
    return NextResponse.json(pullChanges(since, epoch), { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.warn('[LibreTV] 共享观看历史读取失败：', err instanceof Error ? err.message : err);
    return jsonError('读取失败，稍后重试', 500);
  }
}

export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  if (!isSharedHistoryEnabled()) return disabled();
  if (Number(req.headers.get('content-length') || 0) > MAX_BODY) return jsonError('请求太大', 413);
  let body: Partial<SyncRequest>;
  try {
    const text = await readBody(req, MAX_BODY);
    if (text === null) return jsonError('请求太大', 413);
    body = JSON.parse(text) as Partial<SyncRequest>;
  } catch {
    return jsonError('无效请求体', 400);
  }
  if (!body || typeof body.device !== 'string' || !DEVICE_RE.test(body.device)) return jsonError('缺少设备标识', 400);
  try {
    const res = syncBatch({
      device: body.device,
      epoch: typeof body.epoch === 'string' ? body.epoch : undefined,
      since: Math.max(0, Math.floor(Number(body.since) || 0)),
      now: Number(body.now) || 0,
      tv: body.tv === true,
      ops: Array.isArray(body.ops) ? body.ops : [],
      seed: body.seed && typeof body.seed === 'object' ? body.seed : undefined,
      backup: body.backup && typeof body.backup === 'object' ? body.backup : undefined,
      excluded: body.excluded,
    });
    return NextResponse.json(res, { headers: { 'Cache-Control': 'no-store' } });
  } catch (err) {
    console.warn('[LibreTV] 共享观看历史写入失败：', err instanceof Error ? err.message : err);
    return jsonError('保存失败，稍后重试', 500);
  }
}
