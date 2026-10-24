import fs from 'node:fs';
import path from 'node:path';
import { fetchUpstream } from './fetch-utils';
import { getEnvLiveSources } from './env-live-sources';
import { getEnvSubscriptions } from './env-subscriptions';
import {
  GENERIC_CATS,
  SECTION_LABEL,
  categoryLabel,
  categoryOrder,
  categorySection,
  classifyChannel,
  nameKey,
  type ClassifyMeta,
  type Classified,
} from './live-classify';
import { pinyinKeys } from './live-pinyin';
import { probeOne, type ProbeOutcome } from './live-probe';
import { parseM3u } from './m3u-parser';
import { checkLiveUrlAllowed } from './ssrf';
import { parseSubscriptionJson, parseSubscriptionPayload } from './tvbox-parser';
import type { LiveCatalog, LiveCatalogCategory, LiveCatalogChannel, LiveCatalogStatus } from './types';

/**
 * 直播频道库（服务端）。
 *
 * 以前：电视每次打开直播页都去拉 40 多个 M3U（5 万多条、十几 MB），在电视上合并，
 * 要等好几秒；分组是各家列表自己写的（「General」「☘️浙江频道」「United States」……），几百个，很乱；
 * 两万个频道大半打不开，只能在电视上手动「测活」，一测一个小时。
 *
 * 现在：服务端把所有列表合成一个频道库，存在磁盘上，打开直播页直接读：
 * - 整理：同一个台的多个地址合成一个频道（地址互为备用线路），按「中文 / 地方台 / 英文 / 其他语言」
 *   分区、每区固定的几个分类（央视、卫视、港澳台…；新闻、体育、电影…）；
 * - 检测：后台把每条地址都测一遍（分片级，和手动测活同一套），只把能播的给电视；
 *   能播的每 7 天复测一次；播不了的 1 天后再测一次，再不行 7 天、30 天，之后每 90 天看一眼，
 *   一直播不了就一直不出现；
 * - 列表本身每 24 小时重新拉一次，新出现的地址马上排进检测队列（中文、英文优先）。
 *
 * 整个过程在服务端后台跑，电视不参与，也不用等。
 */

// —— 时间参数 ——

const DAY = 24 * 3600_000;
/** 列表重新拉取间隔 */
const REFRESH_MS = DAY;
/** 能播的地址：多久复测一次 */
const RECHECK_OK_MS = 7 * DAY;
/** 播不了的地址：第 1、2、3、4+ 次失败后，隔多久再测 */
const RECHECK_FAIL_MS = [DAY, 7 * DAY, 30 * DAY, 90 * DAY];
/** 连续这么多次播不了，算「已删除」（统计用；频道库本来就只收能播的） */
const DEAD_AFTER_FAILS = 3;
/** 测活并发（全局）；同一 host 另有 3 个在途上限（host-gate） */
const PROBE_CONCURRENCY = 32;
/** 不再出现在任何列表里的地址，记录保留多久（防止列表临时缺条目时丢掉测试结果） */
const FORGET_MS = 60 * DAY;
/** 后台调度间隔 */
const TICK_MS = 60_000;
/** 检测中途多久写一次盘 / 重建一次频道库 */
const FLUSH_EVERY = 400;
/** 测活时带的 Origin（判断能否直连）：服务端不知道电视用哪个地址打开，用一个固定值；回 * 或原样回显的都算能直连 */
const PROBE_ORIGIN = process.env.LIVE_PROBE_ORIGIN || 'http://libretv.local';
/** 吞吐采样：64KB 足够区分「流畅 / 限速」，比手动测活的 128KB 省一半流量 */
const SAMPLE_BYTES = 64 * 1024;

/** 数据目录（磁盘缓存），默认放在项目目录下的 data/ */
const DATA_DIR = process.env.LIBRETV_DATA_DIR || path.join(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'live-catalog.json');
/** 语言 / 类型元数据（iptv-org、Pluto、Samsung…）也落盘：服务重启后马上可用，不用等下次拉 */
const META_FILE = path.join(DATA_DIR, 'live-meta.json');
/** 元数据一个都没拉到：多久后重试 */
const META_RETRY_MS = 15 * 60_000;

// —— 频道元数据（语言 / 类型）——

const META_URLS = {
  iptvChannels: 'https://iptv-org.github.io/api/channels.json',
  iptvFeeds: 'https://iptv-org.github.io/api/feeds.json',
  pluto: 'https://i.mjh.nz/PlutoTV/.channels.json.gz',
  samsung: 'https://i.mjh.nz/SamsungTVPlus/.channels.json.gz',
  roku: 'https://i.mjh.nz/Roku/.channels.json.gz',
  plex: 'https://i.mjh.nz/Plex/.channels.json.gz',
};

// —— 状态 ——

interface UrlRecord {
  /** 上次测试时间（0 = 没测过） */
  t: number;
  ok: boolean;
  /** 连续失败次数 */
  fails: number;
  ms?: number;
  kbps?: number;
  cors?: boolean;
  level?: ProbeOutcome['level'];
  codec?: string;
  err?: string;
  /** 最近一次出现在列表里的时间 */
  seen: number;
}

interface RawEntry {
  name: string;
  group?: string;
  tvgId?: string;
  logo?: string;
  url: string;
  srcUrl: string;
}

interface PersistedState {
  version: 1;
  refreshedAt: number;
  sources: Array<{ name: string; url: string; ok: boolean; channels: number; err?: string }>;
  /** 列表里的条目（按地址去重，保留第一次出现的写法） */
  entries: RawEntry[];
  urls: Record<string, UrlRecord>;
}

interface Runtime {
  state: PersistedState | null;
  meta: ClassifyMeta;
  metaAt: number;
  /** 元数据拉取失败后，下次重试的时间 */
  metaRetryAt?: number;
  catalog: LiveCatalog | null;
  catalogDirty: boolean;
  refreshing: Promise<void> | null;
  probing: boolean;
  started: boolean;
  saveTimer: ReturnType<typeof setTimeout> | null;
  progress: { done: number; total: number; startedAt: number };
  /** 分类结果缓存（列表或元数据变了才重算） */
  classified: { stamp: string; map: Map<string, Classified> } | null;
}

/**
 * 进程级单例：Next.js 会把 instrumentation 和各个路由分别打包，模块级变量可能各有一份，
 * 挂在 globalThis 上保证后台任务和接口看到的是同一份频道库。
 */
const G = globalThis as unknown as { __libretvLiveCatalog?: Runtime };
const R: Runtime = (G.__libretvLiveCatalog ??= {
  state: null,
  meta: {},
  metaAt: 0,
  catalog: null,
  catalogDirty: true,
  refreshing: null,
  probing: false,
  started: false,
  saveTimer: null,
  progress: { done: 0, total: 0, startedAt: 0 },
  classified: null,
});

function loadState(): PersistedState {
  if (R.state) return R.state;
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as PersistedState;
    if (raw && raw.version === 1 && raw.urls && Array.isArray(raw.entries)) {
      R.state = raw;
      return raw;
    }
  } catch {
    /* 没有或损坏：从头来 */
  }
  R.state = { version: 1, refreshedAt: 0, sources: [], entries: [], urls: {} };
  return R.state;
}

/** 写盘：合并 3 秒内的多次修改；先写临时文件再改名，断电不会写坏 */
function scheduleSave(): void {
  if (R.saveTimer) return;
  R.saveTimer = setTimeout(() => {
    R.saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(R.state));
      fs.renameSync(tmp, STATE_FILE);
    } catch (err) {
      console.warn('[LibreTV] 频道库写盘失败：', err instanceof Error ? err.message : err);
    }
  }, 3000);
  R.saveTimer.unref?.();
}

// —— 元数据落盘 ——

interface PersistedMeta {
  version: 1;
  savedAt: number;
  iptvChannels?: Array<[string, { country: string; categories: string[]; nsfw: boolean }]>;
  iptvLangs?: Array<[string, string[]]>;
  fast?: Array<[string, { region?: string; genre?: string }]>;
  nameGenre?: Array<[string, string]>;
}

/** 服务启动时读上次存的元数据（以前没存：重启后要等 24 小时才重新拉，期间美国台全被当成「其他语言」） */
function loadMetaFromDisk(): void {
  if (R.metaAt > 0) return;
  try {
    const raw = JSON.parse(fs.readFileSync(META_FILE, 'utf8')) as PersistedMeta;
    if (!raw || raw.version !== 1 || !raw.savedAt) return;
    R.meta = {
      iptvChannels: raw.iptvChannels ? new Map(raw.iptvChannels) : undefined,
      iptvLangs: raw.iptvLangs ? new Map(raw.iptvLangs) : undefined,
      fast: raw.fast ? new Map(raw.fast) : undefined,
      nameGenre: raw.nameGenre ? new Map(raw.nameGenre) : undefined,
    };
    R.metaAt = raw.savedAt;
    R.catalogDirty = true;
  } catch {
    /* 没有：等后台拉 */
  }
}

function saveMetaToDisk(): void {
  const m = R.meta;
  const out: PersistedMeta = {
    version: 1,
    savedAt: R.metaAt,
    iptvChannels: m.iptvChannels && [...m.iptvChannels],
    iptvLangs: m.iptvLangs && [...m.iptvLangs],
    fast: m.fast && [...m.fast],
    nameGenre: m.nameGenre && [...m.nameGenre],
  };
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = META_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, META_FILE);
  } catch (err) {
    console.warn('[LibreTV] 频道元数据写盘失败：', err instanceof Error ? err.message : err);
  }
}

// —— 拉列表 ——

async function fetchText(url: string, timeoutMs = 20_000): Promise<string> {
  const res = await fetchUpstream(url, { timeoutMs, retries: 1, allowPrivate: true });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function fetchJsonMaybeGz(url: string): Promise<unknown> {
  const res = await fetchUpstream(url, { timeoutMs: 30_000, retries: 1 });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const gz = buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  const text = gz ? (await import('node:zlib')).gunzipSync(buf).toString('utf8') : buf.toString('utf8');
  return JSON.parse(text);
}

/** 直播源：预置的 + 预置订阅（TVBox / LibreTV 源列表）里带的 */
async function collectSources(): Promise<Array<{ name: string; url: string }>> {
  const list = getEnvLiveSources().map((s) => ({ name: s.name, url: s.url }));
  const seen = new Set(list.map((s) => s.url));
  for (const sub of getEnvSubscriptions()) {
    try {
      const payload = parseSubscriptionPayload(parseSubscriptionJson(await fetchText(sub.url, 10_000)));
      for (const l of payload.liveSources) {
        if (seen.has(l.url) || !(await checkLiveUrlAllowed(l.url)).ok) continue;
        seen.add(l.url);
        list.push({ name: l.name, url: l.url });
      }
    } catch {
      /* 订阅拉不到：这次跳过 */
    }
  }
  return list;
}

/** 语言 / 类型元数据（iptv-org + FAST 服务）：一天更新一次，拉不到就用上次的 */
async function refreshMeta(): Promise<void> {
  if (R.metaAt > 0 && Date.now() - R.metaAt < REFRESH_MS) return;
  if (Date.now() < (R.metaRetryAt ?? 0)) return;
  const next: ClassifyMeta = { ...R.meta };
  let fresh = 0;
  try {
    const channels = (await fetchJsonMaybeGz(META_URLS.iptvChannels)) as Array<{
      id: string;
      country: string;
      categories?: string[];
      is_nsfw?: boolean;
    }>;
    const map = new Map<string, { country: string; categories: string[]; nsfw: boolean }>();
    for (const c of channels) map.set(c.id, { country: c.country, categories: c.categories || [], nsfw: !!c.is_nsfw });
    next.iptvChannels = map;
    fresh++;
  } catch {
    /* 用旧的 */
  }
  try {
    const feeds = (await fetchJsonMaybeGz(META_URLS.iptvFeeds)) as Array<{
      channel: string;
      id: string;
      is_main?: boolean;
      languages?: string[];
    }>;
    const langs = new Map<string, string[]>();
    for (const f of feeds) {
      langs.set(`${f.channel}@${f.id}`, f.languages || []);
      if (f.is_main || !langs.has(f.channel)) langs.set(f.channel, f.languages || []);
    }
    next.iptvLangs = langs;
    fresh++;
  } catch {
    /* 用旧的 */
  }
  const fast = new Map<string, { region?: string; genre?: string }>();
  const nameGenre = new Map<string, string>();
  const english = ['us', 'gb', 'ca'];
  for (const key of ['pluto', 'samsung'] as const) {
    try {
      const j = (await fetchJsonMaybeGz(META_URLS[key])) as {
        regions: Record<string, { channels?: Record<string, { name: string; group?: string }> }>;
      };
      for (const [region, r] of Object.entries(j.regions || {})) {
        for (const [id, c] of Object.entries(r.channels || {})) {
          // 同一个 id 出现在多个地区（Pluto 的 cl / ca 共用）：英语地区优先
          const prev = fast.get(id);
          if (!prev || (!english.includes(prev.region || '') && english.includes(region))) fast.set(id, { region, genre: c.group });
          if (c.group && english.includes(region)) nameGenre.set(nameKey(c.name), c.group);
        }
      }
    } catch {
      /* 跳过 */
    }
  }
  try {
    const j = (await fetchJsonMaybeGz(META_URLS.roku)) as { channels: Record<string, { name: string; groups?: string[] }> };
    for (const [id, c] of Object.entries(j.channels || {})) {
      fast.set(id, { region: 'us', genre: (c.groups || []).join(';') });
      if (c.groups?.length) nameGenre.set(nameKey(c.name), c.groups.join(';'));
    }
  } catch {
    /* 跳过 */
  }
  try {
    const j = (await fetchJsonMaybeGz(META_URLS.plex)) as { channels: Record<string, { regions?: string[] }> };
    // Plex 的 M3U 里 tvg-id 是「地区id-频道id」，这里只有频道 id：按频道 id 存，取地区
    for (const [id, c] of Object.entries(j.channels || {})) fast.set(id.split('-').pop() || id, { region: (c.regions || [])[0] });
  } catch {
    /* 跳过 */
  }
  if (fast.size > 0) {
    next.fast = fast;
    fresh++;
  }
  if (nameGenre.size > 0) next.nameGenre = nameGenre;
  if (fresh === 0) {
    // 一个都没拉到（断网等）：用旧的，过一会儿再试
    R.metaRetryAt = Date.now() + META_RETRY_MS;
    return;
  }
  R.meta = next;
  R.metaAt = Date.now();
  R.metaRetryAt = 0;
  R.catalogDirty = true;
  saveMetaToDisk();
}

/** 重新拉所有列表（24 小时一次；没有数据时立刻拉） */
export async function refreshCatalog(force = false): Promise<void> {
  if (R.refreshing) return R.refreshing;
  const st = loadState();
  if (!force && st.entries.length > 0 && Date.now() - st.refreshedAt < REFRESH_MS) return;
  R.refreshing = (async () => {
    try {
      await refreshMeta();
      const sources = await collectSources();
      const results = await Promise.all(
        sources.map(async (s) => {
          try {
            return { s, channels: parseM3u(await fetchText(s.url), s.url), err: undefined as string | undefined };
          } catch (err) {
            return { s, channels: [], err: err instanceof Error ? err.message : '拉取失败' };
          }
        })
      );
      const now = Date.now();
      const entries: RawEntry[] = [];
      const seenUrl = new Set<string>();
      const sourcesOut: PersistedState['sources'] = [];
      const failedSrc = new Set<string>();
      const push = (e: RawEntry) => {
        if (seenUrl.has(e.url)) return;
        seenUrl.add(e.url);
        entries.push(e);
      };
      for (const { s, channels, err } of results) {
        sourcesOut.push({ name: s.name, url: s.url, ok: !err, channels: channels.length, err });
        if (err) failedSrc.add(s.url);
        for (const c of channels) push({ name: c.name, group: c.group, tvgId: c.tvgId, logo: c.logo, url: c.url, srcUrl: s.url });
      }
      // 某个列表这次拉失败：沿用上次它的条目，别让频道库因为一次网络抖动少一大块
      for (const e of st.entries) if (failedSrc.has(e.srcUrl)) push(e);
      for (const e of entries) {
        const rec = st.urls[e.url];
        if (rec) rec.seen = now;
        else st.urls[e.url] = { t: 0, ok: false, fails: 0, seen: now };
      }
      for (const [u, rec] of Object.entries(st.urls)) if (now - rec.seen > FORGET_MS) delete st.urls[u];
      st.entries = entries;
      st.sources = sourcesOut;
      st.refreshedAt = now;
      R.catalogDirty = true;
      scheduleSave();
    } finally {
      R.refreshing = null;
    }
  })();
  return R.refreshing;
}

// —— 分类（带缓存）——

function classifiedMap(): Map<string, Classified> {
  const st = loadState();
  const stamp = `${st.refreshedAt}:${R.metaAt}:${st.entries.length}`;
  if (R.classified?.stamp === stamp) return R.classified.map;
  const map = new Map<string, Classified>();
  for (const e of st.entries) {
    map.set(e.url, classifyChannel({ name: e.name, group: e.group, tvgId: e.tvgId, url: e.url, srcUrl: e.srcUrl }, R.meta));
  }
  R.classified = { stamp, map };
  return map;
}

// —— 检测 ——

/** 检测顺序：先中文、英文，再其他语言（家里主要看这两种） */
function langRank(c: Classified | undefined): number {
  if (!c) return 3;
  if (c.lang === 'zh') return 0;
  if (c.lang === 'en') return 1;
  return 2;
}

function failInterval(fails: number): number {
  return RECHECK_FAIL_MS[Math.min(Math.max(1, Math.ceil(fails)) - 1, RECHECK_FAIL_MS.length - 1)];
}

/** 要测的地址：没测过的最先（中文、英文优先），然后是到期复测的（越久没测越先） */
function dueUrls(now: number): string[] {
  const st = loadState();
  const cls = classifiedMap();
  const due: Array<[string, number, number]> = [];
  for (const e of st.entries) {
    const c = cls.get(e.url);
    if (!c || c.exclude) continue;
    const rec = st.urls[e.url];
    if (!rec) continue;
    if (rec.t === 0) due.push([e.url, 0, langRank(c)]);
    else if (now - rec.t > (rec.ok ? RECHECK_OK_MS : failInterval(rec.fails))) due.push([e.url, 1, rec.t]);
  }
  due.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
  return due.map(([u]) => u);
}

/** 同一个 host 最多同时测几条（别把人家服务器打挂，也别被封） */
const PER_HOST = 3;
/** 同一个 host 这一轮连续这么多次「连不上」（且一次都没通）：剩下的地址这一轮直接算连不上 */
const HOST_DEAD_AFTER = 4;

function hostKey(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return u;
  }
}

/** 连接层面的失败（整个服务器连不上），区别于某个地址 403 / 404 */
function isNetworkFailure(o: ProbeOutcome): boolean {
  if (o.ok || o.status) return false;
  return !!o.timedOut || /fetch failed|ECONN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EAI_AGAIN|socket|certificate|SSL|TLS|aborted|timeout|超时/i.test(o.error || '');
}

/**
 * 调度：按 host 分桶，worker 每次从「优先级最高、且这个 host 还有空位」的桶里取一条。
 * 以前是一条队列按顺序取：队列里连着一大串同一个 host 的地址时（某个慢服务器上几百个台），
 * 32 个 worker 全堵在这个 host 的 3 个名额上，别的 host 一条都测不了，每秒只能测 0.5 条。
 * 现在一个 host 最多占 3 个 worker，其余 worker 去测别的 host。
 */
async function runProbes(): Promise<void> {
  if (R.probing) return;
  const due = dueUrls(Date.now());
  if (due.length === 0) return;
  const st = loadState();
  const cls = classifiedMap();
  // 优先级：没测过的中文 → 英文 → 其他语言 → 到期复测（dueUrls 已按这个排好）
  const rank = (u: string) => ((st.urls[u]?.t ?? 0) === 0 ? langRank(cls.get(u)) : 3);
  interface Bucket {
    host: string;
    prio: number;
    urls: string[];
    active: number;
    oks: number;
    netFails: number;
    dead: boolean;
  }
  const buckets = new Map<string, Bucket>();
  for (const u of due) {
    const h = hostKey(u);
    let b = buckets.get(h);
    if (!b) buckets.set(h, (b = { host: h, prio: rank(u), urls: [], active: 0, oks: 0, netFails: 0, dead: false }));
    b.urls.push(u);
  }
  // 同优先级里，地址少的 host 先测（几千个小 host 很快就测完，大 host 慢慢来）
  const order = [...buckets.values()].sort((a, b) => a.prio - b.prio || a.urls.length - b.urls.length);
  for (const b of order) b.urls.reverse(); // 用 pop() 从队头取

  R.probing = true;
  R.progress = { done: 0, total: due.length, startedAt: Date.now() };
  let sinceFlush = 0;
  let waiters: Array<() => void> = [];
  const wake = () => {
    const w = waiters;
    waiters = [];
    for (const f of w) f();
  };
  const record = (url: string, outcome: ProbeOutcome) => {
    const prev = st.urls[url];
    st.urls[url] = {
      seen: prev?.seen ?? Date.now(),
      t: Date.now(),
      ok: outcome.ok,
      fails: outcome.ok ? 0 : (prev?.fails ?? 0) + 1,
      ms: outcome.ms,
      kbps: outcome.kbps,
      cors: outcome.cors,
      level: outcome.level,
      codec: outcome.codec,
      err: outcome.ok ? undefined : outcome.error,
    };
    R.progress.done++;
    // 边测边出结果：定期重建频道库、写盘，打开直播页就能看到已经测好的
    if (++sinceFlush >= FLUSH_EVERY) {
      sinceFlush = 0;
      R.catalogDirty = true;
      scheduleSave();
    }
  };
  /** 取下一条：返回 null 表示全部取完；undefined 表示暂时没有空位（等别的 worker 测完） */
  const take = (): { url: string; b: Bucket } | null | undefined => {
    let any = false;
    for (let i = 0; i < order.length; i++) {
      const b = order[i];
      if (b.urls.length === 0) {
        if (b.active === 0) {
          order.splice(i, 1);
          i--;
        }
        continue;
      }
      any = true;
      if (b.dead) {
        // 这个服务器这一轮已经确定连不上：剩下的地址直接记失败，不再一条条等超时
        while (b.urls.length > 0) record(b.urls.pop()!, { url: '', ok: false, error: '服务器连不上（同一服务器的其他地址也连不上）' });
        continue;
      }
      if (b.active < PER_HOST) {
        b.active++;
        return { url: b.urls.pop()!, b };
      }
    }
    return any || order.some((b) => b.active > 0) ? undefined : null;
  };
  const worker = async () => {
    for (;;) {
      const next = take();
      if (next === null) return;
      if (next === undefined) {
        await new Promise<void>((r) => waiters.push(r));
        continue;
      }
      const { url, b } = next;
      let outcome: ProbeOutcome;
      try {
        outcome = await probeOne(url, { origin: PROBE_ORIGIN, sampleBytes: SAMPLE_BYTES });
      } catch (err) {
        outcome = { url, ok: false, error: err instanceof Error ? err.message : '探测失败' };
      }
      b.active--;
      if (outcome.ok) b.oks++;
      else if (isNetworkFailure(outcome)) {
        b.netFails++;
        if (b.oks === 0 && b.netFails >= HOST_DEAD_AFTER) b.dead = true;
      }
      record(url, outcome);
      wake();
    }
  };
  try {
    await Promise.all(Array.from({ length: PROBE_CONCURRENCY }, worker));
  } finally {
    R.probing = false;
    R.catalogDirty = true;
    scheduleSave();
  }
}

// —— 构建频道库 ——

/**
 * 线路排序（越小越好）：
 * - 分片级验证过的 > 只验证到播放列表 > 只测到地址通；
 * - 下载速度跟不上（< 1Mbps，看着会卡）的往后放；
 * - 速度够的里面，下载越快越好（往往也是码率高、画质好的那条）；
 * - 能直连的稍微优先（不用走 Mac 中转，省一跳）；
 * - 没测过的垫底。
 */
function lineScore(rec: UrlRecord | undefined): number {
  if (!rec || rec.t === 0) return 100_000;
  const level = rec.level === 'segment' ? 0 : rec.level === 'manifest' ? 3000 : 6000;
  const kbps = rec.kbps ?? 1500;
  const slow = kbps < 1000 ? 4000 : 0;
  // 2Mbps 以上每多 1Mbps 减 150，封顶 1500（20Mbps 以上不再加分）
  const speed = Math.min(1500, Math.max(0, (kbps - 2000) / 1000) * 150);
  return level + slow - speed + (rec.cors ? 0 : 300) + Math.min(rec.ms ?? 3000, 3000) / 2;
}

/** 中文台名的拼音搜索键（电视上用遥控器按拼音首字母 / 全拼搜台） */
function pyField(name: string): { py?: string[] } {
  const py = pinyinKeys(name);
  return py && py.length > 0 ? { py } : {};
}

function buildCatalog(): LiveCatalog {
  const st = loadState();
  const cls = classifiedMap();
  interface Acc {
    key: string;
    name: string;
    lang: string;
    order: number;
    logo?: string;
    urls: string[];
    catVotes: Map<string, number>;
  }
  const byKey = new Map<string, Acc>();
  let tested = 0;
  let untested = 0;
  let dead = 0;
  let total = 0;
  for (const e of st.entries) {
    const c = cls.get(e.url);
    if (!c || c.exclude) continue;
    total++;
    if ((st.urls[e.url]?.t ?? 0) > 0) tested++;
    else untested++;
  }
  // 第一次检测还没跑到三成时，没测过的也先放进来（排在最后），频道表不至于空着；
  // 之后只给测过能播的——新出现的地址几分钟内就会测到
  const bootstrap = tested < total * 0.3;
  for (const e of st.entries) {
    const c = cls.get(e.url);
    if (!c || c.exclude) continue;
    const rec = st.urls[e.url];
    const fresh = !rec || rec.t === 0;
    if (fresh && !bootstrap) continue;
    if (!fresh && !rec.ok) {
      if (rec.fails >= DEAD_AFTER_FAILS) dead++;
      continue;
    }
    let acc = byKey.get(c.key);
    if (!acc) {
      acc = { key: c.key, name: c.name, lang: c.lang, order: c.order, logo: e.logo, urls: [], catVotes: new Map() };
      byKey.set(c.key, acc);
    }
    acc.urls.push(e.url);
    acc.catVotes.set(c.cat, (acc.catVotes.get(c.cat) ?? 0) + 1);
    if (!acc.logo && e.logo) acc.logo = e.logo;
    if (c.order < acc.order) acc.order = c.order;
    if (c.name.length < acc.name.length && c.name.length >= 2) acc.name = c.name;
  }

  const channels: LiveCatalogChannel[] = [];
  for (const acc of byKey.values()) {
    // 同一个台的几条线路分类不一致：具体分类优先（「综合 / 其他」最后才用），再看票数
    const votes = [...acc.catVotes].sort(
      (a, b) => Number(GENERIC_CATS.has(a[0])) - Number(GENERIC_CATS.has(b[0])) || b[1] - a[1]
    );
    const urls = acc.urls.sort((a, b) => lineScore(st.urls[a]) - lineScore(st.urls[b]));
    const best = st.urls[urls[0]];
    const verified = urls.filter((u) => (st.urls[u]?.t ?? 0) > 0).length;
    channels.push({
      id: acc.key,
      name: acc.name,
      cat: votes[0][0],
      lang: acc.lang,
      logo: acc.logo,
      order: acc.order,
      urls,
      direct: urls.map((u) => !!st.urls[u]?.cors),
      // 测速结果（Mbps，一位小数；0 = 没测出来）：电视上换线路时显示，让人知道这条线路多快
      mbps: urls.map((u) => Math.round((st.urls[u]?.kbps ?? 0) / 100) / 10),
      hevc: !!best?.codec && /hvc1|hev1|hevc/i.test(best.codec),
      ...(verified === 0 ? { untested: true } : {}),
      ...pyField(acc.name),
    });
  }

  // 频道太少的省份 / 语言并进「其他」，免得一长串只有一两个台的分类
  const merge = (prefix: string, min: number, into: string) => {
    const count = new Map<string, number>();
    for (const c of channels) if (c.cat.startsWith(prefix)) count.set(c.cat, (count.get(c.cat) ?? 0) + 1);
    for (const c of channels) if (c.cat.startsWith(prefix) && (count.get(c.cat) ?? 0) < min) c.cat = into;
  };
  merge('local:', 3, 'local:其他');
  merge('lang:', 5, 'lang:misc');

  // 分类内排序：固定顺序（央视按台号、卫视按人气）→ 测过的在前 → 线路多的（大台）→ 名字
  const collator = new Intl.Collator('zh-Hans-CN', { numeric: true });
  channels.sort(
    (a, b) =>
      a.order - b.order ||
      Number(!!a.untested) - Number(!!b.untested) ||
      b.urls.length - a.urls.length ||
      collator.compare(a.name, b.name)
  );

  const counts = new Map<string, number>();
  for (const c of channels) counts.set(c.cat, (counts.get(c.cat) ?? 0) + 1);
  const sectionOrder: Array<LiveCatalogCategory['section']> = ['zh', 'local', 'en', 'other'];
  const isMisc = (id: string) => Number(/:(其他|misc)$/.test(id));
  const categories: LiveCatalogCategory[] = [...counts]
    .map(([id, count]) => ({ id, label: categoryLabel(id), section: categorySection(id), count }))
    .sort(
      (a, b) =>
        sectionOrder.indexOf(a.section) - sectionOrder.indexOf(b.section) ||
        categoryOrder(a.id) - categoryOrder(b.id) ||
        isMisc(a.id) - isMisc(b.id) ||
        b.count - a.count
    );

  const status: LiveCatalogStatus = {
    refreshedAt: st.refreshedAt,
    sources: st.sources.length,
    sourcesFailed: st.sources.filter((s) => !s.ok).length,
    urls: total,
    tested,
    untested,
    dead,
    channels: channels.length,
    verified: channels.filter((c) => !c.untested).length,
    lines: channels.reduce((n, c) => n + c.urls.length, 0),
  };
  return {
    version: Date.now(),
    sections: sectionOrder.map((id) => ({ id, label: SECTION_LABEL[id] })),
    categories,
    channels,
    status,
  };
}

export function getCatalog(): LiveCatalog {
  if (!R.catalog || R.catalogDirty) {
    R.catalog = buildCatalog();
    R.catalogDirty = false;
  }
  return R.catalog;
}

export function getCatalogStatus(): LiveCatalogStatus {
  const s = getCatalog().status;
  return R.probing ? { ...s, probing: { ...R.progress } } : s;
}

/** 电视上某条线路实际播不了：让它下一轮就复测（测出来真不行就从频道库里拿掉） */
export function reportBadLines(urls: string[]): number {
  const st = loadState();
  let n = 0;
  for (const u of urls) {
    const rec = st.urls[u];
    if (!rec || !rec.ok) continue;
    rec.t = Math.min(rec.t, Date.now() - RECHECK_OK_MS - 1);
    n++;
  }
  return n;
}

// —— 后台调度 ——

async function tick(): Promise<void> {
  try {
    await refreshMeta();
    await refreshCatalog();
    await runProbes();
  } catch (err) {
    console.warn('[LibreTV] 频道库后台任务出错：', err instanceof Error ? err.message : err);
  }
}

/** 服务启动时调用：先读磁盘里的频道库（马上可用），再在后台拉列表、测活 */
export function startLiveCatalog(): void {
  if (R.started) return;
  R.started = true;
  loadState();
  loadMetaFromDisk();
  void tick();
  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref?.();
}
