import { NextResponse } from 'next/server';
import { guardRequest } from '@/lib/api-guard';
import { fetchUpstream, getCache, setCache } from '@/lib/fetch-utils';

export const runtime = 'nodejs';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const CACHE_TTL = 10 * 60 * 1000;
const MAX_ITEMS = 12;
/** 豆瓣联想接口要求带 bid cookie，进程内随机生成一个即可 */
const BID = Array.from({ length: 11 }, () => 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'[Math.floor(Math.random() * 62)]).join('');

export interface SuggestItem {
  /** 用于搜索的片名 */
  title: string;
  /** 辅助信息（原名 / 年份），只展示 */
  sub?: string;
}

const HAS_CJK = /[\u3400-\u9fff]/;
// 联想词里的营销尾巴：「繁花电视剧」「庆余年第3季免费全集」「人民的名义免费观看」「甄嬛传76集全」
const JUNK_TAIL = /(免费|全集|在线观看|在线看|电视剧全集|完整版|高清|全部|解说|预告|片段|花絮|抢先看|剧情介绍|\d+集).*$/;

const CN_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
function cnNumber(n: number): string {
  if (n <= 10) return CN_DIGITS[n];
  if (n < 20) return '十' + CN_DIGITS[n - 10];
  if (n < 100) return CN_DIGITS[Math.floor(n / 10)] + '十' + (n % 10 ? CN_DIGITS[n % 10] : '');
  return String(n);
}

/**
 * 季数写法统一成资源站的叫法：「庆余年第3季」→「庆余年第三季」；
 * 「庆余年三季」只在联想里同时有「庆余年」时才改（避免把片名本身以「四季」结尾的误改）。
 * 资源站按片名子串匹配，写成「第3季」会一条都搜不到。
 */
function normalizeSeason(title: string, names: Set<string>): string {
  let t = title.replace(/第\s*(\d{1,2})\s*季/g, (_, n: string) => `第${cnNumber(parseInt(n, 10))}季`);
  const m = t.match(/^(.*[^第\s一二三四五六七八九十])([一二三四五六七八九十]{1,3})季$/);
  if (m && names.has(m[1].trim())) t = `${m[1].trim()}第${m[2]}季`;
  return t.trim();
}

/** 爱奇艺搜索联想：拼音首字母（qyn → 庆余年）、全拼、中文片段 */
async function iqiyi(q: string): Promise<SuggestItem[]> {
  const res = await fetchUpstream(`https://suggest.video.iqiyi.com/?if=mobile&key=${encodeURIComponent(q)}&rltnum=20`, {
    timeoutMs: 5000,
    headers: { 'User-Agent': UA, Accept: 'application/json' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { data?: { name?: string }[] };
  return (data.data || []).map((it) => {
    const name = String(it.name || '').trim();
    return { title: name.replace(JUNK_TAIL, '').replace(/电视剧$/, '').trim() || name };
  });
}

/** 豆瓣联想：英文原名 → 中文片名（breaking bad → 绝命毒师）。限流时返回 HTML，按失败处理 */
async function douban(q: string): Promise<SuggestItem[]> {
  const res = await fetchUpstream(`https://movie.douban.com/j/subject_suggest?q=${encodeURIComponent(q)}`, {
    timeoutMs: 5000,
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Cookie: `bid=${BID}`, Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`douban suggest HTTP ${res.status}`);
  const data = (await res.json()) as { title?: string; sub_title?: string; year?: string }[];
  if (!Array.isArray(data)) throw new Error('douban suggest: unexpected body');
  return data.map((it) => {
    // 「老友记 第一季」→ 搜「老友记」：资源站按片名搜，会带出全部季
    const title = String(it.title || '').replace(/\s+/g, ' ').replace(/\s*第[一二三四五六七八九十\d]+季$/, '').trim();
    const sub = [String(it.sub_title || '').trim(), String(it.year || '').trim()].filter(Boolean).join(' · ');
    return { title, sub: sub && sub !== title ? sub : undefined };
  });
}

// 维基数据的中文描述里能看出是不是影视作品（排除同名游戏 / 小说 / 歌曲）
const WD_MEDIA = /(电影|電影|影片|电视剧|電視劇|连续剧|連續劇|剧集|劇集|美剧|韩剧|韓劇|日剧|英剧|动画|動畫|动漫|纪录片|紀錄片|真人秀|综艺|綜藝|迷你剧)/;
const WD_NOT = /(游戏|遊戲|小说|小說|专辑|專輯|歌曲|单曲|分类|分類|集别|角色|人物|乐队|樂團)/;

/** 维基数据：英文片名 → 简体中文译名（interstellar → 星际穿越） */
async function wikidata(q: string): Promise<SuggestItem[]> {
  const url =
    'https://www.wikidata.org/w/api.php?action=wbsearchentities&type=item&limit=12&format=json' +
    `&language=en&uselang=zh-cn&search=${encodeURIComponent(q)}`;
  const res = await fetchUpstream(url, {
    timeoutMs: 5000,
    headers: { 'User-Agent': 'LibreTV-home/1.0 (personal media search)', Accept: 'application/json' },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as {
    search?: { label?: string; description?: string; display?: { label?: { value?: string }; description?: { value?: string } } }[];
  };
  const out: SuggestItem[] = [];
  for (const it of data.search || []) {
    const label = String(it.display?.label?.value || it.label || '').trim();
    const desc = String(it.display?.description?.value || it.description || '');
    if (!HAS_CJK.test(label) || !WD_MEDIA.test(desc) || WD_NOT.test(desc)) continue;
    out.push({ title: label.replace(/第[一二三四五六七八九十\d]+季$/, '').trim(), sub: desc.slice(0, 24) });
  }
  return out;
}

/**
 * 搜索联想。mode=py：拼音首字母 / 拼音；mode=en：英文片名。
 * 只返回片名，不涉及片源；选中后由前端照常走 LibreTV 的聚合搜索。
 */
export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;
  const sp = new URL(req.url).searchParams;
  const q = (sp.get('q') || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const mode = sp.get('mode') === 'en' ? 'en' : 'py';
  if (!q) return NextResponse.json({ items: [] });

  const key = `suggest:${mode}:${q.toLowerCase()}`;
  const cached = getCache<SuggestItem[]>(key);
  if (cached) return NextResponse.json({ items: cached });

  const safe = (p: Promise<SuggestItem[]>) => p.catch(() => null);
  let lists: SuggestItem[][];
  let complete = true;
  if (mode === 'en') {
    // 英文：豆瓣（原名 → 中文名）+ 维基数据（英文 → 简体译名）；爱奇艺对英文多是杂项，只在两者都没结果时兜底
    const [d, w] = await Promise.all([safe(douban(q)), safe(wikidata(q))]);
    complete = d !== null && w !== null;
    lists = [d ?? [], w ?? []];
    if (!lists.flat().length) {
      const i = await safe(iqiyi(q));
      lists = [(i ?? []).filter((x) => HAS_CJK.test(x.title))];
    }
  } else {
    const i = await safe(iqiyi(q));
    complete = i !== null;
    lists = [i ?? []];
  }

  const seen = new Set<string>();
  const items: SuggestItem[] = [];
  const raw = lists.flat();
  const names = new Set(raw.map((x) => x.title.trim()));
  for (const it of raw) {
    const t = normalizeSeason(it.title, names);
    if (!t || t.length > 30 || seen.has(t)) continue;
    seen.add(t);
    items.push({ ...it, title: t });
    if (items.length >= MAX_ITEMS) break;
  }
  // 上游有一家临时失败（限流 / 超时）时不缓存，免得残缺结果粘住 10 分钟
  if (items.length && complete) setCache(key, items, CACHE_TTL);
  return NextResponse.json({ items });
}
