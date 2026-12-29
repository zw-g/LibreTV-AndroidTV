import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// 发请求前做 SSRF 检查会解析域名：测试里不出网，一律当成公网地址
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => [{ address: '93.184.215.14', family: 4 }]) },
}));

import { POST } from './route';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import type { SearchStreamEvent, SourceConfig } from '@/lib/types';

/**
 * 普通搜索的 18+ 守卫（服务端这一道）：「成人内容过滤」开着（filterAdult 不是 false）时，标了 18+ 的源不问——
 * 设备自己标的，或者地址是预置的 18+ 站（设备按 key 记勾选，key 指错站时发来的就是这样一个源）。
 * 没问的照样各回一条结果事件，「已就绪 x/y 个源」能走到头。18+ 专区里抢线发的是 filterAdult: false，照旧都问。
 */

let dataDir: string;

beforeAll(() => {
  process.env.PASSWORD = 'test-password-123';
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-guard-'));
  process.env.LIBRETV_DATA_DIR = dataDir;
  process.env.DEFAULT_SOURCES = JSON.stringify([
    { name: '普通', url: 'https://plain.example.com/api.php/provide/vod' },
    { name: '成人', url: 'https://adult.example.net/api.php/provide/vod', isAdult: true },
  ]);
});

afterAll(() => {
  delete process.env.LIBRETV_DATA_DIR;
  delete process.env.DEFAULT_SOURCES;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 上游 mock：每个站都回一部和搜索词同名的片（分类是普通的「国产剧」，光按分类名过滤挡不住），记下问了哪些站 */
function upstream(): string[] {
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(url.hostname);
      const name = url.searchParams.get('wd') || '';
      return new Response(
        JSON.stringify({ code: 1, pagecount: 1, list: [{ vod_id: 7, vod_name: name, type_name: '国产剧' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    })
  );
  return asked;
}

function request(body: unknown, stream: boolean): Request {
  const { token } = signSession();
  return new Request(`https://local.test/api/search${stream ? '?stream=1' : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify(body),
  });
}

const SENT: SourceConfig[] = [
  { key: 'env_0', name: '普通', url: 'https://plain.example.com/api.php/provide/vod' },
  // key 指错了站：设备以为是普通站（没标 18+），地址却是预置的 18+ 站
  { key: 'env_24', name: '以为是普通站', url: 'https://adult.example.net/api.php/provide/vod' },
  // 订阅 / 自定义里标了 18+ 的源
  { key: 'custom_0', name: '自定义成人', url: 'https://custom-adult.example.org/api.php/provide/vod', isAdult: true },
];

describe('POST /api/search：普通搜索不问 18+ 的源', () => {
  it('过滤开着：18+ 的源不问，每个源照样一条结果事件、最后 done，不算失败；一次性 JSON 和不传 filterAdult 也一样；过滤关着（18+ 专区）照旧都问', async () => {
    let asked = upstream();
    const res = await POST(request({ wd: '守卫测试', sources: SENT, filterAdult: true }, true));
    const events = (await res.text())
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as SearchStreamEvent);
    expect(asked).toEqual(['plain.example.com']);
    const perSource = events.filter((e): e is Extract<SearchStreamEvent, { type: 'source' }> => e.type === 'source');
    expect(perSource.map((e) => e.sourceKey).sort()).toEqual(['custom_0', 'env_0', 'env_24']);
    expect(perSource.filter((e) => e.skipped).map((e) => e.sourceKey).sort()).toEqual(['custom_0', 'env_24']);
    const done = events[events.length - 1];
    expect(done.type).toBe('done');
    if (done.type === 'done') {
      expect(done.list.map((i) => i.sourceKey)).toEqual(['env_0']);
      expect(done.failures).toEqual([]);
    }

    asked = upstream();
    const json = await (await POST(request({ wd: '守卫测试二', sources: SENT, filterAdult: true }, false))).json();
    expect(asked).toEqual(['plain.example.com']);
    expect(json.list.map((i: { sourceKey: string }) => i.sourceKey)).toEqual(['env_0']);
    expect(json.failures).toEqual([]);

    asked = upstream();
    await (await POST(request({ wd: '守卫测试三', sources: SENT }, false))).json();
    expect(asked).toEqual(['plain.example.com']);

    asked = upstream();
    await (await POST(request({ wd: '守卫测试四', sources: SENT, filterAdult: false }, true))).text();
    expect([...asked].sort()).toEqual(['adult.example.net', 'custom-adult.example.org', 'plain.example.com']);
  });
});
