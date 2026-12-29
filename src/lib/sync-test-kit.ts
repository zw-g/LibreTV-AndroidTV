/**
 * 共享观看历史的测试工具（只给 *.test.ts 用，App 不引用）：
 * - 内存版 localStorage / document / window（vitest 跑在 node 里，没有浏览器）；
 * - 内存版 Dexie 表（只有同步引擎和 db.ts 用到的那几个方法）；
 * - 进程内的服务端：真的 /api/sync 路由 + 存储，数据放在临时目录，fetch 直接调路由。
 *
 * 用法（每个测试文件自己 mock db，工具只负责造数据）：
 *   const fake = vi.hoisted(() => ({ db: null as unknown }));
 *   vi.mock('@/lib/db', async (orig) => ({ ...(await orig<typeof import('@/lib/db')>()), db: fakeDbProxy(() => fake.db) }));
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';

export class MemoryStorage {
  m = new Map<string, string>();
  /** 模拟存不下：超过这么多字符（键 + 值，按 UTF-16 计）就抛 QuotaExceededError */
  quotaChars = Infinity;
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    const s = String(v);
    let used = 0;
    for (const [key, val] of this.m) if (key !== k) used += key.length + val.length;
    if (used + k.length + s.length > this.quotaChars) throw new DOMException('quota', 'QuotaExceededError');
    this.m.set(k, s);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  get length() {
    return this.m.size;
  }
}

type Row = Record<string, unknown>;

export interface FakeTable {
  m: Map<string, Row>;
  toArray(): Promise<Row[]>;
  bulkDelete(ids: string[]): Promise<void>;
  bulkPut(rows: Row[]): Promise<void>;
  clear(): Promise<void>;
  get(id: string): Promise<Row | undefined>;
  put(r: Row): Promise<void>;
  delete(id: string): Promise<void>;
  count(): Promise<number>;
  update(id: string, patch: Row): Promise<void>;
  orderBy(field: string): { reverse(): ReturnType<FakeTable['orderBy']>; limit(n: number): ReturnType<FakeTable['orderBy']>; toArray(): Promise<Row[]> };
}

/** 内存版 Dexie 表（主键 id 或 key） */
export function fakeTable(keyField: 'id' | 'key'): FakeTable {
  const m = new Map<string, Row>();
  const copy = (x: Row) => ({ ...x });
  const t: FakeTable = {
    m,
    toArray: async () => [...m.values()].map(copy),
    bulkDelete: async (ids) => {
      for (const id of ids) m.delete(id);
    },
    bulkPut: async (rows) => {
      for (const r of rows) m.set(String(r[keyField]), copy(r));
    },
    clear: async () => m.clear(),
    get: async (id) => (m.has(id) ? copy(m.get(id)!) : undefined),
    put: async (r) => {
      m.set(String(r[keyField]), copy(r));
    },
    delete: async (id) => {
      m.delete(id);
    },
    count: async () => m.size,
    update: async (id, patch) => {
      const x = m.get(id);
      if (x) m.set(id, { ...x, ...patch });
    },
    orderBy: (field) => {
      let rev = false;
      let lim = Infinity;
      const q = {
        reverse() {
          rev = true;
          return q;
        },
        limit(n: number) {
          lim = n;
          return q;
        },
        toArray: async () => {
          const rows = [...m.values()].sort((a, b) => (a[field] as number) - (b[field] as number));
          if (rev) rows.reverse();
          return rows.slice(0, lim).map(copy);
        },
      };
      return q;
    },
  };
  return t;
}

export interface FakeDb {
  history: FakeTable;
  progress: FakeTable;
  transaction: (...args: unknown[]) => Promise<unknown>;
}

/** 一台设备的 IndexedDB：观看记录表 + 按线路记的进度表 */
export function fakeDb(): FakeDb {
  return {
    history: fakeTable('id'),
    progress: fakeTable('key'),
    // Dexie: transaction(mode, table1, table2, fn)
    transaction: async (...args: unknown[]) => (args[args.length - 1] as () => Promise<unknown>)(),
  };
}

/** vi.mock('@/lib/db') 里用：db 的每次访问都转到当前这台设备的内存表 */
export function fakeDbProxy(current: () => unknown): unknown {
  return new Proxy({}, { get: (_t, k) => (current() as Record<string | symbol, unknown>)[k] });
}

/** 浏览器里同步引擎要用的全局对象：localStorage、document（可见性 + 事件）、window（事件）、navigator */
export function browserGlobals(ua = 'Mozilla/5.0 LibreTV-TV/1.0') {
  const storage = new MemoryStorage();
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as 'visible' | 'hidden' });
  const win = new EventTarget();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.stubGlobal('navigator', { userAgent: ua, onLine: true });
  const setHidden = (hidden: boolean) => {
    doc.visibilityState = hidden ? 'hidden' : 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  return { storage, doc, win, setHidden };
}

export function tmpDataDir(tag: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ltv-${tag}-`));
}

export const URL_N1 = 'https://normal-one.example/api.php/provide/vod';
export const URL_N2 = 'https://normal-two.example/api.php/provide/vod';
export const URL_ADULT = 'https://adult-site.example/api.php/provide/vod';
export const URL_GONE = 'https://removed-later.example/api.php/provide/vod';

export interface SourceSpec {
  name: string;
  url: string;
  isAdult?: boolean;
}

/** 预置源列表在浏览器里的样子（/api/status 的 defaultSources：key 是列表里的位置） */
export const envSourcesOf = (list: SourceSpec[]) =>
  list.map((s, i) => ({ key: `env_${i}`, name: s.name, url: s.url, isAdult: s.isAdult === true }));

export interface RecordedCall {
  method: string;
  url: string;
  body?: string;
  keepalive?: boolean;
  status?: number;
}

/**
 * 进程内的服务端：真的 /api/sync 路由（要登录）+ 真的存储（数据在 dir 下）。
 * 返回的 fetchImpl 带着登录 cookie 直接调路由，calls 记下每个请求。
 */
export async function inProcessServer(dir: string, sources: SourceSpec[]) {
  process.env.PASSWORD = '246810';
  process.env.LIBRETV_DATA_DIR = dir;
  process.env.DEFAULT_SOURCES = JSON.stringify(sources);
  delete process.env.SHARED_HISTORY;
  delete (globalThis as Record<string, unknown>).__libretvSharedHistory;
  const { signSession } = await import('@/lib/auth');
  const route = await import('@/app/api/sync/route');
  const cookie = `ltv_session=${signSession().token}`;
  const calls: RecordedCall[] = [];
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const u = new URL(url, 'http://127.0.0.1:8099');
    const headers = new Headers(init.headers as HeadersInit | undefined);
    headers.set('cookie', cookie);
    const method = init.method ?? 'GET';
    const req = new Request(u, { method, headers, body: init.body as BodyInit | undefined });
    const rec: RecordedCall = { method, url: u.pathname + u.search, body: init.body as string | undefined, keepalive: init.keepalive };
    calls.push(rec);
    const res = method === 'POST' ? await route.POST(req) : await route.GET(req);
    rec.status = res.status;
    return res;
  };
  /** 另一台设备直接发一个请求（不经过引擎） */
  const post = async (body: unknown) => {
    const res = await fetchImpl('/api/sync', { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> & { epoch: string; rev: number } };
  };
  const snapshotsDir = path.join(dir, 'shared-history', 'snapshots');
  const snapshots = (): Array<Record<string, unknown>> =>
    fs.existsSync(snapshotsDir)
      ? fs
          .readdirSync(snapshotsDir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => JSON.parse(fs.readFileSync(path.join(snapshotsDir, f), 'utf8')) as Record<string, unknown>)
      : [];
  const storeFile = path.join(dir, 'shared-history', 'store.json');
  const store = () => JSON.parse(fs.readFileSync(storeFile, 'utf8')) as Record<string, unknown> & { rev: number; epoch: string; h: Record<string, Row> };
  return { route, cookie, calls, fetchImpl, post, snapshots, store, storeFile };
}

/** 让引擎把手头的事做完（假时钟往前走一点点，好几轮） */
export async function settle(ms = 50, rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await vi.advanceTimersByTimeAsync(ms);
}
