/**
 * 抢线服务端逻辑单测：上游一律 mock，不产生网络请求。
 * 关心的是：起播链路走对了（列表 → 子列表 → 密钥 → 分片）、失败原因归类正确、分辨率读得出。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceConfig } from './types';

const mocks = vi.hoisted(() => ({
  routes: new Map<string, () => Response | Promise<Response>>(),
  calls: [] as string[],
  detail: vi.fn(),
}));

vi.mock('./fetch-utils', () => ({
  fetchUpstreamWithMeta: vi.fn(async (url: string) => {
    mocks.calls.push(url);
    const route = mocks.routes.get(url);
    if (!route) {
      const err = new TypeError('fetch failed') as TypeError & { cause?: unknown };
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    }
    return { res: await route(), finalUrl: url };
  }),
}));
vi.mock('./vod-detail', async () => {
  const actual = await vi.importActual<typeof import('./vod-detail')>('./vod-detail');
  return { ...actual, fetchVodDetail: mocks.detail };
});

const { raceOne, classHeight } = await import('./race-probe');
const { VodDetailError } = await import('./vod-detail');

const SOURCE: SourceConfig = { key: 's1', name: 'demo', url: 'https://api.test/api.php/provide/vod' };
const EP = 'https://cdn.test/v/index.m3u8';

const text = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'access-control-allow-origin': '*', ...headers } });

beforeEach(() => {
  mocks.routes.clear();
  mocks.calls.length = 0;
  mocks.detail.mockReset();
  mocks.detail.mockResolvedValue({ episodes: [EP, 'https://cdn.test/v2/index.m3u8'], videoInfo: {} });
});

describe('classHeight', () => {
  it('宽银幕裁边按 16:9 折算回档位', () => {
    expect(classHeight(1920, 800)).toBe(1080);
    expect(classHeight(3840, 1600)).toBe(2160);
    expect(classHeight(1280, 720)).toBe(720);
    expect(classHeight(720, 1280)).toBe(720); // 宽高写反
    expect(classHeight(undefined, 1080)).toBe(1080);
  });
});

describe('raceOne', () => {
  it('master 列表：取最高档的分辨率，走到首分片才算能播', async () => {
    mocks.routes.set(EP, () =>
      text('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\n720/i.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n1080/i.m3u8\n')
    );
    mocks.routes.set('https://cdn.test/v/1080/i.m3u8', () => text('#EXTM3U\n#EXTINF:4.0,\nseg0.ts\n#EXT-X-ENDLIST\n'));
    mocks.routes.set('https://cdn.test/v/1080/seg0.ts', () => new Response(new Uint8Array(70_000), { headers: { 'content-length': '70000', 'access-control-allow-origin': '*' } }));
    const r = await raceOne({ source: SOURCE, id: '1' }, 0, { origin: 'http://tv.local:8080' });
    expect(r).toMatchObject({ ok: true, height: 1080, episodes: 2, index: 0, url: EP, cors: true });
    expect(r.ms).toBeGreaterThanOrEqual(0);
    expect(r.bitrate).toBe(Math.round((70_000 * 8) / 4 / 1000));
    expect(mocks.calls).toEqual([EP, 'https://cdn.test/v/1080/i.m3u8', 'https://cdn.test/v/1080/seg0.ts']);
  });

  it('403「region has been denied」归为地区限制', async () => {
    mocks.routes.set(EP, () => text('<html><title>403 Forbidden</title>The region has been denied.</html>', 403));
    const r = await raceOne({ source: SOURCE, id: '1' }, 0);
    expect(r).toMatchObject({ ok: false, reason: 'geo', error: '地区限制（海外 IP 被拒）', episodes: 2 });
  });

  it('普通 403 / 404 / 连接被拒分别归类', async () => {
    mocks.routes.set(EP, () => text('nope', 403));
    expect((await raceOne({ source: SOURCE, id: '1' }, 0)).reason).toBe('forbidden');
    mocks.routes.set(EP, () => text('gone', 404));
    expect((await raceOne({ source: SOURCE, id: '1' }, 0)).reason).toBe('notfound');
    mocks.routes.delete(EP);
    expect(await raceOne({ source: SOURCE, id: '1' }, 0)).toMatchObject({ ok: false, reason: 'network' });
  });

  it('播放地址返回网页、分片返回网页都算无效', async () => {
    mocks.routes.set(EP, () => text('<!DOCTYPE html><html>ad</html>'));
    expect((await raceOne({ source: SOURCE, id: '1' }, 0)).reason).toBe('invalid');
    mocks.routes.set(EP, () => text('#EXTM3U\n#EXTINF:4,\ns.ts\n'));
    mocks.routes.set('https://cdn.test/v/s.ts', () => text('<html>blocked</html>'));
    expect((await raceOne({ source: SOURCE, id: '1' }, 0)).reason).toBe('invalid');
  });

  it('请求的集数超出这条线路的集数：明确说没有这一集', async () => {
    const r = await raceOne({ source: SOURCE, id: '1' }, 5);
    expect(r).toMatchObject({ ok: false, reason: 'nores', episodes: 2 });
    expect(mocks.calls).toEqual([]);
  });

  it('详情拿不到播放地址', async () => {
    mocks.detail.mockRejectedValue(new VodDetailError('未找到播放资源', 404));
    expect(await raceOne({ source: SOURCE, id: '1' }, 0)).toMatchObject({ ok: false, reason: 'nores' });
  });

  it('缺跨域头时标记 cors=false（播放器应直接走代理）', async () => {
    mocks.routes.set(EP, () => new Response('#EXTM3U\n#EXTINF:4,\ns.ts\n'));
    mocks.routes.set('https://cdn.test/v/s.ts', () => new Response(new Uint8Array(1000)));
    const r = await raceOne({ source: SOURCE, id: '1' }, 0, { origin: 'http://tv.local:8080' });
    expect(r).toMatchObject({ ok: true, cors: false });
    // 样本太小不算速度
    expect(r.kbps).toBeUndefined();
  });

  it('AES-128 加密：先拿密钥（计入起播链路）', async () => {
    mocks.routes.set(EP, () => text('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:4,\ns.ts\n'));
    mocks.routes.set('https://cdn.test/v/k.key', () => new Response(new Uint8Array(16)));
    mocks.routes.set('https://cdn.test/v/s.ts', () => new Response(new Uint8Array(2048)));
    const r = await raceOne({ source: SOURCE, id: '1' }, 0);
    expect(r.ok).toBe(true);
    expect(mocks.calls).toEqual([EP, 'https://cdn.test/v/k.key', 'https://cdn.test/v/s.ts']);
  });

  it('密钥拿不到：失败', async () => {
    mocks.routes.set(EP, () => text('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:4,\ns.ts\n'));
    mocks.routes.set('https://cdn.test/v/k.key', () => text('x', 403));
    expect((await raceOne({ source: SOURCE, id: '1' }, 0)).ok).toBe(false);
  });
});
