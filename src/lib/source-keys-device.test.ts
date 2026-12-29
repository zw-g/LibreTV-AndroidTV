import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// store.ts 运行时引用 db.ts（IndexedDB），node 测试环境下 mock 掉
vi.mock('./db', () => ({
  db: {},
  clearLiveProbeResultsDb: vi.fn(async () => {}),
  loadLiveProbeResults: vi.fn(async () => ({})),
  saveLiveProbeResults: vi.fn(async () => {}),
}));
// 搜索接口发请求前做 SSRF 检查会解析域名：测试里不出网，一律当成公网地址
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => [{ address: '93.184.215.14', family: 4 }]) },
}));

import fs from 'node:fs';
import path from 'node:path';
import { POST } from '@/app/api/search/route';
import { SESSION_COOKIE, signSession } from './auth';
import { adultUrlsOf, splitAdultSources } from './search-guard';
import { envKeys, householdLines, makeServer, normalLine, urlOf, type TestServer } from './source-keys-test-kit';
import { isInDisabledSubscription, isSourceDisabled, resolveSource, useAppStore } from './store';
import type { SourceConfig } from './types';

/**
 * 设备上的勾选跟着站走：服务端按源地址给预置站编号（source-keys.json）之后，设备存的
 * selectedKeys / envKeysSeen / sourceHealth 不用改，片源文件怎么改都还指着原来的站。
 */

let srv: TestServer;

beforeAll(() => {
  process.env.PASSWORD = 'test-password-123';
});

beforeEach(() => {
  srv = makeServer();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  useAppStore.setState({
    customAPIs: [],
    subscriptions: [],
    envSources: [],
    selectedKeys: [],
    envKeysSeen: [],
    sourceHealth: {},
    yellowFilter: true,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  srv.cleanup();
});

const st = () => useAppStore.getState();
/** 设备打开首页：/api/status 把服务端的预置站给它 */
const load = (list: SourceConfig[]) => st().setEnvSources(list);
/** 设备勾着的、服务端现在还有的站 */
const tickedSites = () =>
  st()
    .selectedKeys.map((k) => resolveSource(st(), k))
    .filter((s): s is SourceConfig => !!s);

function searchRequest(body: unknown): Request {
  const { token } = signSession();
  return new Request('https://local.test/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie: `${SESSION_COOKIE}=${token}` },
    body: JSON.stringify(body),
  });
}

/** 首页搜索发出去的源，和 page.tsx 一样挑：勾着的、去重、没被停用、所属订阅没关，再过 18+ 守卫 */
function pageSearchSources(): SourceConfig[] {
  const seen = new Set<string>();
  const list = tickedSites()
    .filter((s) => !seen.has(s.key) && !!seen.add(s.key))
    .filter((s) => !isSourceDisabled(st(), s.key) && !isInDisabledSubscription(st(), s.key));
  return splitAdultSources(list, st().yellowFilter, adultUrlsOf(st().envSources)).keep;
}

let searchNo = 0;
/** 服务端实际问了哪些站：把这些源发给真的 POST /api/search（上游 fetch 换成记录主机名的假的） */
async function askedHosts(sources: SourceConfig[], filterAdult: boolean): Promise<string[]> {
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      asked.push(new URL(String(input)).hostname);
      return new Response(JSON.stringify({ code: 1, pagecount: 1, list: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    })
  );
  const res = await POST(searchRequest({ wd: `问了哪些站${searchNo++}`, sources, filterAdult }));
  expect(res.status).toBe(200);
  vi.unstubAllGlobals();
  return asked;
}

describe('设备上的勾选跟着站走', () => {
  it('一个站从片源文件里拿掉、期间又加了别的站、再放回来：拿回原来的 key 和勾选；中间也没有一个勾着的 key 换了站', () => {
    const lines = householdLines();
    load(srv.serve(lines));
    const before = new Map(tickedSites().map((s) => [s.key, s.url]));
    expect(before.size).toBe(25);
    const steps = [
      lines.filter((_, i) => i !== 20),
      [...lines.filter((_, i) => i !== 20), normalLine(90)],
      [...lines, normalLine(90)],
    ];
    for (const step of steps) {
      load(srv.serve(step));
      for (const s of tickedSites()) if (before.has(s.key)) expect(s.url).toBe(before.get(s.key));
      expect(tickedSites().filter((s) => s.isAdult)).toHaveLength(0);
    }
    expect(resolveSource(st(), 'env_20')?.url).toBe(urlOf(lines[20]));
    expect(st().selectedKeys).toContain('env_20');
    expect(tickedSites()).toHaveLength(26);
  });

  it('用户取消勾选的站，片源文件怎么改（删行、注释、加行、挪动）都还是不勾，别的普通站都还勾着', () => {
    const lines = householdLines();
    load(srv.serve(lines));
    st().toggleSourceSelected('env_5');
    const unticked = urlOf(lines[5]);
    const edits = [
      lines.filter((_, i) => i !== 2),
      lines.map((l, i) => (i === 2 ? `# ${l}` : l)),
      [normalLine(91), ...lines],
      [...lines].reverse(),
    ];
    for (const edit of edits) {
      load(srv.serve(edit));
      const ticked = new Set(st().selectedKeys);
      for (const s of st().envSources) {
        if (s.isAdult) expect(ticked.has(s.key)).toBe(false);
        else expect(ticked.has(s.key)).toBe(s.url !== unticked);
      }
    }
  });

  it('成人内容过滤开着时，勾着的站在片源文件里加了 [18+]：照旧勾着，但普通搜索不问它；过滤关着时照常问', async () => {
    const lines = householdLines();
    load(srv.serve(lines));
    const turned = lines.map((l, i) => (i === 3 ? `[18+] ${l}` : l));
    load(srv.serve(turned));
    expect(st().selectedKeys).toContain('env_3');
    expect(st().envSources.find((s) => s.key === 'env_3')?.isAdult).toBe(true);
    // 首页搜索不发它；就算发了（旧页面），服务端也不问它
    expect(pageSearchSources().map((s) => s.key)).not.toContain('env_3');
    expect(pageSearchSources()).toHaveLength(24);
    expect(await askedHosts(tickedSites(), true)).not.toContain('vod3.example.com');
    // 过滤关着：照常问
    useAppStore.setState({ yellowFilter: false });
    load(srv.serve(turned));
    expect(st().selectedKeys).toContain('env_3');
    expect(pageSearchSources().map((s) => s.key)).toContain('env_3');
  });

  it('服务端有一次读不了 source-keys.json（那一次按位置编号，普通站的 key 指着 18+ 站），成人内容过滤开着的电视那次打开了首页：普通搜索那一次不问 18+ 站；文件能读以后 24 个普通站都还勾着', async () => {
    const lines = householdLines();
    const without20 = lines.filter((_, i) => i !== 20);
    // 电视上 4540e2d 存下来的状态
    useAppStore.setState({ selectedKeys: envKeys(0, 24), envKeysSeen: envKeys(0, 35), yellowFilter: true });
    load(srv.serve(lines));
    load(srv.serve(without20));
    expect(tickedSites().filter((s) => !s.isAdult)).toHaveLength(24);
    // source-keys.json 读不了（坏了，或者 data/ 放回来时属主不对），服务端重启一次
    const file = path.join(srv.dataDir, 'source-keys.json');
    fs.chmodSync(file, 0o000);
    try {
      const fallback = srv.serve(without20);
      expect(fallback.find((s) => s.key === 'env_24')?.url).toBe(urlOf(lines[25]));
      expect(fallback.find((s) => s.key === 'env_24')?.isAdult).toBe(true);
      load(fallback);
      // 那一次：首页搜索不发 18+ 站，服务端也不问
      expect(pageSearchSources().filter((s) => s.isAdult)).toEqual([]);
      const asked = await askedHosts(tickedSites(), true);
      expect(asked.filter((h) => h.endsWith('.example.net'))).toEqual([]);
    } finally {
      fs.chmodSync(file, 0o644);
    }
    // 文件又能读了，服务端重启：24 个普通站都还勾着，env_24 还是原来那个普通站
    const back = srv.serve(without20);
    load(back);
    const normal = back.filter((s) => !s.isAdult);
    expect(normal).toHaveLength(24);
    expect(normal.filter((s) => !st().selectedKeys.includes(s.key))).toEqual([]);
    expect(back.find((s) => s.key === 'env_24')?.url).toBe(urlOf(lines[24]));
    expect(pageSearchSources()).toHaveLength(24);
  });

  it('家里的情形：电视存着 4540e2d 的状态（勾着 env_0…env_24、见过 env_0…env_35、成人内容过滤开着），服务端片源文件少了 18+ 那段上面的一行普通站、重启之后：勾着的和搜的都没有 18+ 站，剩下的普通站都还勾着，拿掉那个站的暂停不转给别的站', async () => {
    const lines = householdLines();
    // 换上这一版之后服务端第一次启动，片源文件还是 36 行：编号就是今天的位置
    srv.serve(lines);
    // 电视上 4540e2d 存下来的状态；拿掉的那个站（env_20）正被自动停用（24 小时那一档）
    const now = Date.now();
    useAppStore.setState({
      selectedKeys: envKeys(0, 24),
      envKeysSeen: envKeys(0, 35),
      yellowFilter: true,
      sourceHealth: { env_20: { ok: false, failStreak: 4, timestamp: now - 60_000, disabledUntil: now + 24 * 3600_000 } },
    });
    // 片源文件少了一行普通站（env_20），服务端重启，电视打开首页
    const list = srv.serve(lines.filter((_, i) => i !== 20));
    load(list);

    const ticked = tickedSites();
    expect(ticked.filter((s) => s.isAdult)).toHaveLength(0);
    const normal = list.filter((s) => !s.isAdult);
    expect(normal).toHaveLength(24);
    for (const s of normal) expect(st().selectedKeys).toContain(s.key);
    expect(ticked).toHaveLength(24);
    for (const s of list) expect(isSourceDisabled(st(), s.key, now)).toBe(false);

    // 首页搜索发出去的源（勾着的、没被停用的、所属订阅没关的），服务端那边记下实际问了哪些站
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        asked.push(new URL(String(input)).hostname);
        return new Response(JSON.stringify({ code: 1, pagecount: 1, list: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    const sources = ticked.filter((s) => !isSourceDisabled(st(), s.key, now) && !isInDisabledSubscription(st(), s.key));
    const res = await POST(searchRequest({ wd: '家里的情形', sources, filterAdult: true }));
    expect(res.status).toBe(200);
    expect(asked.filter((h) => h.endsWith('.example.net'))).toEqual([]);
    expect(new Set(asked).size).toBe(24);
  });
});
