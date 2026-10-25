import { cmsRequestHeaders, normalizeTitle } from './cms-parser';
import { getEnvSources } from './env-sources';
import { fetchUpstream } from './fetch-utils';
import type { AdultBrowseResponse, AdultCategory, AdultItem, SourceConfig } from './types';

/**
 * 18+ 专区（服务端）：直接用成人采集站自己的「分类 / 最新」接口当推荐页（豆瓣没有这类内容）。
 *
 * - 各站分类名五花八门（「无码专区」「日韩无码」「HEYZO」…），这里归到同一套分类；
 * - 高风险内容一律不收：涉及未成年、偷拍 / 盗摄 / 监控、强奸 / 迷奸、乱伦、人兽、换脸、
 *   网曝 / 黑料（多为未经同意的流出视频）、自拍（来源无法核实）、动漫（含大量未成年形象）——
 *   分类名命中的整类不要，单个片名命中的也剔掉；
 * - 镜像站（分类表和片库总数都一样的几个站）只取一份；
 * - 封面图服务器被家里网络（Xfinity CyberSecure）拦掉的，在服务端先测一下，电视上直接显示占位，不白等。
 */

// —— 分类 ——

/** 整类不要（分类名命中） */
const BLOCKED_CATEGORY =
  /萝莉|幼|童|少女|学生|学妹|校园|校服|破处|处女|福利姬|强奸|迷奸|强暴|凌辱|欺辱|暴力|偷拍|盗摄|偷窥|监控|摄像头|网曝|网爆|黑料|流出|吃瓜|门事件|头条|探花|嫖|裸聊|自拍|换脸|AI短剧|AI换脸|人兽|兽交|乱伦|重口|重咸|动漫|卡通|动画|漫画|禁漫|里番|同人|3D|抖音|海角|91视频|图片|贴图|小说|连载|公告/;

/** 单个片名命中就剔掉 */
const BLOCKED_TITLE =
  /萝莉|loli|幼女|幼齿|幼(?!师|稚|教)|未成年|儿童|女童|男童|童颜|小女孩|小妹妹|小学|初中|高中|中学|学生|学妹|校服|女高|(?<![A-Za-z])JK(?![A-Za-z])|少女|破处|处女|强奸|迷奸|强暴|轮奸|下药|迷药|迷晕|催眠|睡奸|偷拍|盗摄|偷窥|监控|摄像头|厕所|换脸|人兽|兽交|乱伦|母子|父女|兄妹|姐弟|继女|继母|公公|儿媳|福利姬|网曝|网爆|黑料|流出|吃瓜|门事件|schoolgirl|underage|jailbait|\bteen/i;

/** 统一分类：按顺序匹配分类名，第一个命中的为准；都不中归「精选 · 其他」 */
const CATEGORY_RULES: Array<{ id: string; label: string; re: RegExp }> = [
  { id: 'west', label: '欧美', re: /欧美|PsychoPorn/i },
  { id: 'studio', label: '国产传媒', re: /麻豆|传媒|制片|天美|蜜桃|皇家华人|星空|精东|乌鸦|兔子先生|杏吧|玩偶|大象|糖心|性视界|大制作|剧情故事|中文剧情/i },
  { id: 'lgbt', label: '同性 · 跨性别', re: /同性|女同|男同|人妖|跨性/ },
  { id: 'cat3', label: '三级 · 伦理', re: /三级|伦理/ },
  { id: 'cnsub', label: '中文字幕', re: /中文字幕|中字/ },
  { id: 'uncen', label: '无码', re: /无码|HEYZO|HEY诱惑/i },
  { id: 'jav', label: '日本 · 女优', re: /日本|有码|女优|AV明星|片商|DMM|GIGA|首次亮相|素人|番号/i },
  { id: 'cam', label: '主播 · 网红', re: /主播|网红|直播|秀色/ },
  { id: 'milf', label: '人妻 · 熟女', re: /人妻|熟女/ },
  { id: 'busty', label: '巨乳', re: /巨乳|美乳/ },
  { id: 'uniform', label: '制服 · 丝袜 · Cos', re: /制服|丝袜|OL|Cosplay|扮演|兽耳|护士|旗袍|瑜伽|过膝|恋腿|美腿/i },
  { id: 'group', label: '多人 · SM', re: /群交|多人|多P|SM|调教/i },
  { id: 'asia', label: '亚洲 · 其他', re: /亚洲|台湾|韩国|港姐|东南亚|泰国/ },
  { id: 'cn', label: '国产', re: /国产|华语/ },
];
const OTHER: AdultCategory = { id: 'other', label: '精选 · 其他' };
const LATEST: AdultCategory = { id: 'latest', label: '最新' };

export function isBlockedCategory(name: string | undefined): boolean {
  return !!name && BLOCKED_CATEGORY.test(name);
}

export function isBlockedTitle(text: string): boolean {
  return BLOCKED_TITLE.test(text);
}

/** 分类名 → 统一分类 id；高风险分类返回 null */
export function adultCategoryOf(typeName: string): string | null {
  if (isBlockedCategory(typeName)) return null;
  return CATEGORY_RULES.find((r) => r.re.test(typeName))?.id ?? OTHER.id;
}

// —— 状态（进程级单例，见 live-catalog.ts 的说明）——

interface ClassInfo {
  id: string;
  name: string;
  pid: string;
}

interface SourceInfo {
  source: SourceConfig;
  classes: ClassInfo[];
  /** 镜像站：和这个 key 的站内容一样，只取一份 */
  mirrorOf?: string;
}

interface Runtime {
  sources: { at: number; list: SourceInfo[] } | null;
  loading: Promise<SourceInfo[]> | null;
  /** 某个站的某个分类第一页是空的：一段时间内不再请求 */
  empty: Map<string, number>;
  pages: Map<string, { at: number; data: ListPage }>;
  /** 封面图服务器能不能连上 */
  coverHost: Map<string, { ok: boolean; at: number }>;
  /** 播放服务器能不能连上（按域名；家里网络会拦掉一部分站） */
  playHost: Map<string, { ok: boolean; at: number }>;
}

const G = globalThis as unknown as { __libretvAdult?: Runtime };
const R: Runtime = (G.__libretvAdult ??= {
  sources: null,
  loading: null,
  empty: new Map(),
  pages: new Map(),
  coverHost: new Map(),
  playHost: new Map(),
});

const SOURCES_TTL = 6 * 3600_000;
const PAGE_TTL = 10 * 60_000;
const EMPTY_TTL = 6 * 3600_000;
const COVER_TTL = 6 * 3600_000;
/** 一个分类最多同时拉几个站的列表 */
const MAX_LISTS = 16;

function adultSources(): SourceConfig[] {
  return getEnvSources().filter((s) => s.isAdult);
}

async function cmsJson(url: string, timeoutMs = 9000): Promise<Record<string, unknown>> {
  const res = await fetchUpstream(url, { timeoutMs, headers: cmsRequestHeaders() });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

function apiBase(s: SourceConfig): string {
  return s.url.replace(/\/+$/, '');
}

/** 各站的分类表（6 小时一次）；顺带认出镜像站 */
async function loadSources(): Promise<SourceInfo[]> {
  if (R.sources && Date.now() - R.sources.at < SOURCES_TTL) return R.sources.list;
  if (R.loading) return R.loading;
  R.loading = (async () => {
    const list = await Promise.all(
      adultSources().map(async (source): Promise<SourceInfo & { sig: string }> => {
        try {
          const j = await cmsJson(`${apiBase(source)}?ac=list`);
          const raw = Array.isArray(j.class) ? (j.class as Array<Record<string, unknown>>) : [];
          const classes = raw.map((c) => ({ id: String(c.type_id ?? ''), name: String(c.type_name ?? '').trim(), pid: String(c.type_pid ?? '0') }));
          return { source, classes, sig: `${String(j.total ?? '')}|${classes.map((c) => c.name).join(',')}` };
        } catch {
          return { source, classes: [], sig: '' };
        }
      })
    );
    const firstBySig = new Map<string, string>();
    const out: SourceInfo[] = list.map(({ sig, ...info }) => {
      if (!sig || info.classes.length === 0) return info;
      const first = firstBySig.get(sig);
      if (first) return { ...info, mirrorOf: first };
      firstBySig.set(sig, info.source.key);
      return info;
    });
    // 一个站都没拿到分类（断网）：不缓存，下次再试
    if (out.some((i) => i.classes.length > 0)) R.sources = { at: Date.now(), list: out };
    return out;
  })().finally(() => {
    R.loading = null;
  });
  return R.loading;
}

/** 叶子分类（有子分类的父分类不单独拉：MacCMS 的父分类常常是空壳） */
function leafClasses(classes: ClassInfo[]): ClassInfo[] {
  const parents = new Set(classes.map((c) => c.pid).filter((p) => p && p !== '0'));
  return classes.filter((c) => !parents.has(c.id));
}

function emptyKey(sourceKey: string, t: string): string {
  return `${sourceKey}|${t}`;
}

function isKnownEmpty(sourceKey: string, t: string): boolean {
  const at = R.empty.get(emptyKey(sourceKey, t));
  return at !== undefined && Date.now() - at < EMPTY_TTL;
}

/** 这个统一分类在各站对应哪些（站, 分类） */
function listsFor(cat: string, infos: SourceInfo[]): Array<{ info: SourceInfo; t?: string }> {
  const usable = infos.filter((i) => !i.mirrorOf && i.classes.length > 0);
  if (cat === LATEST.id) return usable.map((info) => ({ info }));
  const out: Array<{ info: SourceInfo; t: string }> = [];
  for (const info of usable) {
    for (const c of leafClasses(info.classes)) {
      if (adultCategoryOf(c.name) !== cat || isKnownEmpty(info.source.key, c.id)) continue;
      out.push({ info, t: c.id });
    }
  }
  return out.slice(0, MAX_LISTS);
}

/** 有内容的统一分类（按固定顺序；「最新」在最前） */
export async function adultCategories(): Promise<AdultCategory[]> {
  const infos = await loadSources();
  const present = new Set<string>();
  for (const info of infos) {
    if (info.mirrorOf) continue;
    for (const c of leafClasses(info.classes)) {
      if (isKnownEmpty(info.source.key, c.id)) continue;
      const id = adultCategoryOf(c.name);
      if (id) present.add(id);
    }
  }
  return [
    LATEST,
    ...CATEGORY_RULES.filter((r) => present.has(r.id)).map(({ id, label }) => ({ id, label })),
    ...(present.has(OTHER.id) ? [OTHER] : []),
  ];
}

// —— 封面图 ——

async function coverHostOk(url: string): Promise<boolean> {
  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    return false;
  }
  const hit = R.coverHost.get(host);
  if (hit && Date.now() - hit.at < COVER_TTL) return hit.ok;
  let ok = false;
  try {
    const res = await fetchUpstream(url, { method: 'HEAD', timeoutMs: 4000, headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] } });
    ok = res.status < 400 || res.status === 405;
  } catch {
    ok = false;
  }
  R.coverHost.set(host, { ok, at: Date.now() });
  return ok;
}

// —— 播放服务器 ——

/**
 * 播放服务器能不能连上：拉一下 m3u8（只读开头）。
 * 连不上（被家里网络拦、证书 / 端口不通）的站整页不显示——点进去也播不了。
 * 同一个域名 6 小时测一次；没测出结果（超时）当能连，交给播放页自己换线路。
 */
async function playHostOk(url: string): Promise<boolean> {
  let host = '';
  try {
    host = new URL(url).host;
  } catch {
    return false;
  }
  const hit = R.playHost.get(host);
  if (hit && Date.now() - hit.at < COVER_TTL) return hit.ok;
  let ok = true;
  try {
    const res = await fetchUpstream(url, { timeoutMs: 6000, headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] } });
    ok = res.status < 500;
    await res.body?.cancel().catch(() => {});
  } catch (err) {
    const code = String((err as { cause?: { code?: string } })?.cause?.code ?? '');
    const name = err instanceof Error ? err.name : '';
    // 证书 / 端口不通 / 连接被拒：确定连不上；超时：不确定，先当能连
    ok = name === 'TimeoutError' || !/SSL|TLS|CERT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE/i.test(code + String(err));
  }
  R.playHost.set(host, { ok, at: Date.now() });
  return ok;
}

// —— 列表 ——

interface ListPage {
  items: AdultItem[];
  pagecount: number;
}

const PLAYABLE = /https?:\/\/[^\s#$]+\.(m3u8|mp4)/i;
const FIRST_PLAY_URL = /https?:\/\/[^\s#$]+\.(?:m3u8|mp4)[^\s#$]*/i;

function parseTime(v: unknown): number | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const t = Date.parse(String(v).replace(' ', 'T'));
  return Number.isFinite(t) ? t : undefined;
}

async function fetchList(info: SourceInfo, t: string | undefined, pg: number): Promise<ListPage> {
  const key = `${info.source.key}|${t ?? '*'}|${pg}`;
  const hit = R.pages.get(key);
  if (hit && Date.now() - hit.at < PAGE_TTL) return hit.data;
  const base = apiBase(info.source);
  const j = await cmsJson(`${base}?ac=videolist&pg=${pg}${t ? `&t=${encodeURIComponent(t)}` : ''}`);
  const raw = Array.isArray(j.list) ? (j.list as Array<Record<string, unknown>>) : [];
  // 这个站的播放服务器连不上（家里网络拦了）：整页不要，点进去也播不了
  const sampleUrl = raw.map((v) => String(v.vod_play_url ?? '').match(FIRST_PLAY_URL)?.[0]).find(Boolean);
  if (sampleUrl && !(await playHostOk(sampleUrl))) {
    const data = { items: [], pagecount: 1 };
    R.pages.set(key, { at: Date.now(), data });
    return data;
  }
  const classById = new Map(info.classes.map((c) => [c.id, c.name]));
  const items: AdultItem[] = [];
  for (const v of raw) {
    const title = String(v.vod_name ?? '').trim();
    const id = String(v.vod_id ?? '').trim();
    if (!title || !/^[\w-]+$/.test(id)) continue;
    const typeName = String(v.type_name ?? '') || classById.get(String(v.type_id ?? '')) || '';
    if (!typeName || adultCategoryOf(typeName) === null) continue;
    const remarks = String(v.vod_remarks ?? '').trim();
    if (isBlockedTitle(`${title} ${remarks} ${String(v.vod_sub ?? '')} ${String(v.vod_tag ?? '')}`)) continue;
    if (!PLAYABLE.test(String(v.vod_play_url ?? ''))) continue;
    const pic = String(v.vod_pic ?? '').trim();
    items.push({
      sourceKey: info.source.key,
      sourceName: info.source.name,
      sourceUrl: info.source.url,
      vodId: id,
      title,
      pic: /^https?:\/\//.test(pic) ? pic : undefined,
      remarks: remarks || undefined,
      typeName,
      time: parseTime(v.vod_time),
      coverOk: false,
    });
  }
  // 封面：每个封面服务器测一次（6 小时缓存），连不上的直接显示占位
  const hosts = new Map<string, string>();
  for (const it of items) {
    if (!it.pic) continue;
    try {
      const h = new URL(it.pic).host;
      if (!hosts.has(h)) hosts.set(h, it.pic);
    } catch {
      /* 无效地址 */
    }
  }
  const okHosts = new Set<string>();
  await Promise.all(
    [...hosts].map(async ([h, sample]) => {
      if (await coverHostOk(sample)) okHosts.add(h);
    })
  );
  for (const it of items) {
    try {
      it.coverOk = !!it.pic && okHosts.has(new URL(it.pic).host);
    } catch {
      it.coverOk = false;
    }
  }
  const pagecount = Math.max(1, parseInt(String(j.pagecount ?? '1'), 10) || 1);
  if (t && pg === 1 && raw.length === 0) R.empty.set(emptyKey(info.source.key, t), Date.now());
  const data = { items, pagecount };
  R.pages.set(key, { at: Date.now(), data });
  if (R.pages.size > 600) {
    const now = Date.now();
    for (const [k, v] of R.pages) if (now - v.at > PAGE_TTL) R.pages.delete(k);
  }
  return data;
}

/** 某个分类的第 pg 页：各站同一页合在一起，同名去重，有封面的在前，新的在前 */
export async function browseAdult(cat: string, pg: number): Promise<AdultBrowseResponse> {
  const infos = await loadSources();
  const lists = listsFor(cat, infos);
  const settled = await Promise.allSettled(lists.map((l) => fetchList(l.info, l.t, pg)));
  const seen = new Map<string, AdultItem>();
  let hasMore = false;
  let failed = 0;
  for (const r of settled) {
    if (r.status !== 'fulfilled') {
      failed++;
      continue;
    }
    if (pg < r.value.pagecount) hasMore = true;
    for (const it of r.value.items) {
      const k = normalizeTitle(it.title);
      const prev = seen.get(k);
      // 同一部片在几个站都有：留有封面的那条（播放页会自动把其他站的同名线路也测一遍）
      if (!prev || (!prev.coverOk && it.coverOk)) seen.set(k, it);
    }
  }
  const items = [...seen.values()].sort(
    (a, b) => Number(b.coverOk) - Number(a.coverOk) || (b.time ?? 0) - (a.time ?? 0)
  );
  return { items, page: pg, hasMore, sources: lists.length, failed };
}
