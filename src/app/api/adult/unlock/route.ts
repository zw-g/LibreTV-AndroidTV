import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { checkPassword, checkRateLimit, clearRateLimit } from '@/lib/auth';

export const runtime = 'nodejs';

/**
 * 18+ 专区的密码确认：和登录同一个访问密码，同一套限流（10 分钟最多试 10 次）。
 * 只回答对不对，不发新凭证——解锁状态由页面自己在本次会话里记 30 分钟。
 */
export async function POST(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip') || 'unknown';
  const bucket = `adult:${ip}`;
  if (!checkRateLimit(bucket)) {
    return NextResponse.json({ ok: false, error: '试了太多次，10 分钟后再试' }, { status: 429 });
  }
  let pin = '';
  try {
    pin = String(((await req.json()) as { pin?: unknown }).pin ?? '');
  } catch {
    return NextResponse.json({ ok: false, error: '请求格式错误' }, { status: 400 });
  }
  if (!checkPassword(pin)) return NextResponse.json({ ok: false });
  clearRateLimit(bucket);
  return NextResponse.json({ ok: true });
}
