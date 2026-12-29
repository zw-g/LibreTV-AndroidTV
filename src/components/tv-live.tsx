'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { LivePlayer } from './live-player';
import { SmartImage } from './smart-image';
import { buildSearchIndex, searchChannels, type SearchEntry } from '@/lib/live-search';
import { SYNC_EVENT, noteLiveFav, noteLiveRecent } from '@/lib/sync-queue';
import type { LiveCatalog, LiveCatalogChannel } from '@/lib/types';
import { cn } from '@/lib/utils';

/**
 * 电视直播页（遥控器专用）。
 *
 * - 频道表来自服务端频道库（/api/live/catalog）：已经整理分类、测过能播，打开就有；
 *   本地缓存一份（Cache Storage），下次打开先显示缓存，后台用 ETag 问有没有更新；
 * - 一进来就全屏播放上次看的台（第一次：收藏的第一个台，没有收藏就 CCTV-1）；
 * - 全屏时：↑ ↓ 换台，← → 换线路，OK 打开频道列表，长按 OK 收藏 / 取消收藏正在看的台；
 * - 频道列表：左边「搜索 / 收藏 / 最近看 / 各分类」，右边是这一类的全部频道（一万多个也不卡：只画看得见的几十行）；
 *   频道上按 → 是「收藏」按钮；长按 OK 也是收藏；按住 ↑↓ 越翻越快；「频道 + / -」一次翻一页；
 * - 搜索：遥控器键盘输入拼音首字母（HNWS）、全拼（HUNAN）、英文（CNN）、台号（CCTV5），边输边出结果；
 * - 线路：频道库按后台测速排好（分片测过的、速度快的在前）；某条线路实际播不了，自动换下一条，
 *   并告诉服务端优先复测；某个台换到别的线路才播起来，记住这条，下次直接用它。
 */

const CACHE_NAME = 'libretv-live-catalog';
const CACHE_URL = '/__live-catalog__';
const LAST_KEY = 'libretv-tv-live-last';
const RECENT_KEY = 'libretv-tv-live-recent';
const FAV_KEY = 'libretv-tv-live-fav';
const LINE_KEY = 'libretv-tv-live-lines';
const TIPS_KEY = 'libretv-tv-live-tips';
const RECENT_MAX = 30;
const LINE_MEMORY_MAX = 300;
/** 连续换台：两次换台间隔短于这个，算「正在翻台」，停下来才加载 */
const QUICK_ZAP_MS = 700;
const OSD_MS = 4000;
/** 刚进来时信息条多停一会儿（告诉人怎么操作） */
const OSD_ENTRY_MS = 7000;
/** 按住 ↑↓ 换台时，停下来这么久才真正开始播（中间路过的台不加载） */
const ZAP_SETTLE_MS = 450;
/** 按住 ↑↓ 换台：每个台停留（看得清台名） */
const ZAP_REPEAT_MS = 400;
/** 频道列表里按住 ↑↓：每行停留；按住超过 HOLD_FAST_AFTER_MS 后一次跳 HOLD_FAST_STEP 行 */
const LIST_REPEAT_MS = 110;
const HOLD_FAST_AFTER_MS = 2500;
const HOLD_FAST_STEP = 4;
/** 搜索键盘上按住方向键 */
const KB_REPEAT_MS = 160;
/** 长按 OK */
const LONG_PRESS_MS = 600;
const BACK_ARM_MS = 2500;
/** 频道列表行高（px） */
const ROW_H = 54;
const SEARCH_LIMIT = 300;
/** 频道列表里按「频道 + / -」一次翻几行 */
const PAGE_ROWS = 12;
const QUERY_MAX = 20;

// —— 本地存储 ——

function readJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* 存不下也不影响看 */
  }
}

interface Last {
  id: string;
  /** 在哪个分组里看的（分类 id 或 fav） */
  cat: string;
}

function readStrings(key: string): string[] {
  const v = readJson<unknown>(key, []);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** 台标：加载失败显示台名第一个字 */
function Logo({ url, name, className }: { url?: string; name: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  if (!url || failed) return <span className={cn('text-sm opacity-60', className)}>{name.slice(0, 1)}</span>;
  return <SmartImage url={url} mode="direct" customProxy="" alt="" className="h-full w-full object-contain" onExhausted={() => setFailed(true)} />;
}

async function readCachedCatalog(): Promise<{ data: LiveCatalog; etag: string } | null> {
  try {
    const cache = await caches.open(CACHE_NAME);
    const res = await cache.match(CACHE_URL);
    if (!res) return null;
    return { data: (await res.json()) as LiveCatalog, etag: res.headers.get('x-etag') || '' };
  } catch {
    return null;
  }
}

async function writeCachedCatalog(data: LiveCatalog, etag: string): Promise<void> {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(
      CACHE_URL,
      new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'x-etag': etag } })
    );
  } catch {
    /* 存不下也没关系 */
  }
}

/** 频道库：先给缓存（瞬间出来），再去服务端问更新（ETag，没变化 304） */
function useCatalog() {
  const [data, setData] = useState<LiveCatalog | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    void (async () => {
      const cached = await readCachedCatalog();
      if (cached && alive) setData(cached.data);
      try {
        const res = await fetch('/api/live/catalog', {
          headers: cached?.etag ? { 'If-None-Match': cached.etag } : {},
          cache: 'no-store',
        });
        if (res.status === 304) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const next = (await res.json()) as LiveCatalog;
        if (!alive) return;
        setData(next);
        void writeCachedCatalog(next, res.headers.get('etag') || '');
      } catch (err) {
        if (alive && !cached) setError(err instanceof Error ? err.message : '频道表加载失败');
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  return { data, error };
}

/**
 * 只画看得见的几十行：一个分类几千个台，全画出来电视会卡。
 * 焦点行尽量停在中间（两头不留空白），不用平滑滚动——遥控器按一下就到。
 */
function RowList({
  count,
  focusIndex,
  renderRow,
  className,
}: {
  count: number;
  focusIndex: number;
  renderRow: (i: number) => React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [h, setH] = useState(600);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => setH(el.clientHeight || 600);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const total = count * ROW_H;
  const top = Math.max(0, Math.min(focusIndex * ROW_H - (h - ROW_H) / 2, total - h));
  const first = Math.max(0, Math.floor(top / ROW_H) - 3);
  const last = Math.min(count - 1, Math.ceil((top + h) / ROW_H) + 3);
  const rows: React.ReactNode[] = [];
  for (let i = first; i <= last; i++) {
    rows.push(
      <div key={i} className="absolute inset-x-0" style={{ top: i * ROW_H - top, height: ROW_H }}>
        {renderRow(i)}
      </div>
    );
  }
  return (
    <div ref={ref} className={cn('relative overflow-hidden', className)} data-rows={count}>
      {rows}
    </div>
  );
}

// —— 搜索键盘 ——

const KB_ROWS: string[][] = [
  ['A', 'B', 'C', 'D', 'E', 'F'],
  ['G', 'H', 'I', 'J', 'K', 'L'],
  ['M', 'N', 'O', 'P', 'Q', 'R'],
  ['S', 'T', 'U', 'V', 'W', 'X'],
  ['Y', 'Z', '1', '2', '3', '4'],
  ['5', '6', '7', '8', '9', '0'],
  ['删除', '删除', '删除', '清空', '清空', '清空'],
];
const KB_LAST_ROW = KB_ROWS.length - 1;

// —— 分组（频道列表左栏）——

interface Group {
  id: string;
  label: string;
  count: number;
  /** 分区（中文 / 地方台 / 英文 / 其他语言）；搜索 / 收藏 / 最近看没有 */
  section?: string;
}

type Mode = 'play' | 'list' | 'search';
type ListFocus = { col: 'group'; i: number } | { col: 'ch'; i: number; act: boolean };
type SearchFocus = { area: 'kb'; r: number; c: number } | { area: 'res'; i: number; act: boolean };

export function TvLive() {
  const { data, error } = useCatalog();

  // —— 收藏 / 最近看 / 每个台上次能播的线路 ——
  const [favIds, setFavIds] = useState<string[]>(() => readStrings(FAV_KEY));
  const [recentIds, setRecentIds] = useState<string[]>(() => readStrings(RECENT_KEY));
  const lineMem = useRef<Record<string, string>>(readJson<Record<string, string>>(LINE_KEY, {}));
  const favSet = useMemo(() => new Set(favIds), [favIds]);
  /** 频道列表里现在停在哪个台（给下面的同步事件用：列表变了焦点跟着这个台走） */
  const focusInfo = useRef<{ browse: string; id?: string }>({ browse: '' });
  const keepFocusOn = useRef<string | null>(null);
  // 收藏和最近看各设备共用（共享观看历史）：别的电视改了，这里跟着变；正开着这个列表时，焦点留在原来那个台上
  useEffect(() => {
    const onSync = (e: Event) => {
      const changed = (e as CustomEvent<{ f?: boolean; r?: boolean }>).detail;
      const f = focusInfo.current;
      if (f.id && ((changed?.f && f.browse === 'fav') || (changed?.r && f.browse === 'recent'))) keepFocusOn.current = f.id;
      if (changed?.f) setFavIds(readStrings(FAV_KEY));
      if (changed?.r) setRecentIds(readStrings(RECENT_KEY));
    };
    window.addEventListener(SYNC_EVENT, onSync);
    // 页面还在加载时第一次拉取可能已经改了它们（事件在挂上之前发的就收不到）：挂上之后再读一次
    const fav = readStrings(FAV_KEY);
    const recent = readStrings(RECENT_KEY);
    setFavIds((cur) => (cur.join('\n') === fav.join('\n') ? cur : fav));
    setRecentIds((cur) => (cur.join('\n') === recent.join('\n') ? cur : recent));
    return () => window.removeEventListener(SYNC_EVENT, onSync);
  }, []);

  const byId = useMemo(() => new Map((data?.channels ?? []).map((c) => [c.id, c])), [data]);
  const byCat = useMemo(() => {
    const m = new Map<string, LiveCatalogChannel[]>();
    for (const c of data?.channels ?? []) {
      let l = m.get(c.cat);
      if (!l) m.set(c.cat, (l = []));
      l.push(c);
    }
    return m;
  }, [data]);
  /** 收藏按频道表的顺序排（央视按台号、卫视按人气），和分类里一致 */
  const favList = useMemo(() => (data?.channels ?? []).filter((c) => favSet.has(c.id)), [data, favSet]);
  const recentList = useMemo(
    () => recentIds.map((id) => byId.get(id)).filter((c): c is LiveCatalogChannel => !!c),
    [recentIds, byId]
  );

  // —— 搜索 ——
  const [query, setQuery] = useState('');
  const indexRef = useRef<{ data: LiveCatalog; index: SearchEntry[] } | null>(null);
  const search = useMemo(() => {
    if (!data || !query) return { list: [] as LiveCatalogChannel[], total: 0 };
    if (!indexRef.current || indexRef.current.data !== data) {
      const sectionOf = new Map(data.categories.map((c) => [c.id, c.section]));
      indexRef.current = { data, index: buildSearchIndex(data.channels, (cat) => sectionOf.get(cat) ?? 'other') };
    }
    const r = searchChannels(indexRef.current.index, query, { limit: SEARCH_LIMIT, favorites: favSet });
    return { list: r.ids.map((id) => byId.get(id)).filter((c): c is LiveCatalogChannel => !!c), total: r.total };
  }, [data, query, favSet, byId]);

  // —— 左栏分组：搜索、收藏、最近看，然后是各分类 ——
  const groups = useMemo<Group[]>(() => {
    if (!data) return [];
    const list: Group[] = [
      { id: 'search', label: '搜索', count: search.total },
      { id: 'fav', label: '收藏', count: favList.length },
    ];
    if (recentList.length > 0) list.push({ id: 'recent', label: '最近看', count: recentList.length });
    for (const c of data.categories) list.push({ id: c.id, label: c.label, count: c.count, section: c.section });
    return list;
  }, [data, search.total, favList.length, recentList.length]);

  const listFor = useCallback(
    (g: string): LiveCatalogChannel[] =>
      g === 'fav' ? favList : g === 'recent' ? recentList : g === 'search' ? search.list : byCat.get(g) ?? [],
    [favList, recentList, search.list, byCat]
  );

  // —— 正在看的台 ——
  /** group：换台（↑↓）在哪个分组里转——分类 id 或 fav */
  const [current, setCurrent] = useState<{ ch: LiveCatalogChannel; group: string } | null>(null);
  const [line, setLine] = useState(0);
  /** 播放器真正在加载的地址（按住换台时，停下来才更新） */
  const [playing, setPlaying] = useState<{ url: string; id: string; line: number } | null>(null);
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const [failed, setFailed] = useState<Set<number>>(() => new Set());
  const [allFailed, setAllFailed] = useState(false);

  /** 这个台上次能播的那条线路（不在第一条时才记），没有就从第一条开始 */
  const preferredLine = useCallback((ch: LiveCatalogChannel) => {
    const url = lineMem.current[ch.id];
    const i = url ? ch.urls.indexOf(url) : -1;
    return i > 0 ? i : 0;
  }, []);

  // 第一次拿到频道表：恢复上次的台（没有就：收藏的第一个 → CCTV-1）
  const restored = useRef(false);
  /**
   * 上次的台在本地缓存的（旧）频道表里找不到：先临时放别的台，但不把它记成「上次的台」，
   * 等服务端的新频道表到了再切回去（以前会直接落到 CCTV-1，还把 CCTV-1 记成上次的台）
   */
  const wantRef = useRef<Last | null>(null);
  const [osdUntil, setOsdUntil] = useState(0);
  const [, tick] = useState(0);
  const [notice, setNotice] = useState('');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bumpOsd = useCallback((ms = OSD_MS) => {
    setOsdUntil(Date.now() + ms);
    setTimeout(() => tick((x) => x + 1), ms + 50);
  }, []);
  const flash = useCallback((t: string, ms = 2500) => {
    setNotice(t);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), ms);
  }, []);

  useEffect(() => {
    if (!data || restored.current) return;
    restored.current = true;
    const last = readJson<Last | null>(LAST_KEY, null);
    const lastCh = last && typeof last.id === 'string' ? byId.get(last.id) : undefined;
    if (last && typeof last.id === 'string' && !lastCh) wantRef.current = last;
    const ch = lastCh || favList[0] || byId.get('zh:cctv-1') || data.channels[0];
    if (!ch) return;
    let group = ch.cat;
    if (lastCh && last) {
      if (last.cat === 'fav' && favSet.has(ch.id)) group = 'fav';
      else if (byCat.has(last.cat) && (byCat.get(last.cat) ?? []).some((c) => c.id === ch.id)) group = last.cat;
    } else if (favSet.has(ch.id)) group = 'fav';
    setCurrent({ ch, group });
    setLine(preferredLine(ch));
    bumpOsd(OSD_ENTRY_MS);
    const shown = readJson<number>(TIPS_KEY, 0);
    if (shown < 5) {
      writeJson(TIPS_KEY, shown + 1);
      flash('按 OK 打开频道列表：可以搜索、收藏', 5000);
    }
  }, [data, byId, byCat, favList, favSet, preferredLine, bumpOsd, flash]);

  // 频道表更新了（后台测活出了新结果）：正在看的台换成新数据，线路位置不变；
  // 之前没找到的「上次的台」这回有了：切过去
  useEffect(() => {
    if (!current) return;
    const want = wantRef.current;
    const wanted = want ? byId.get(want.id) : undefined;
    if (want && wanted) {
      wantRef.current = null;
      const group =
        want.cat === 'fav' && favSet.has(wanted.id)
          ? 'fav'
          : (byCat.get(want.cat) ?? []).some((c) => c.id === wanted.id)
            ? want.cat
            : wanted.cat;
      setCurrent({ ch: wanted, group });
      setLine(preferredLine(wanted));
      return;
    }
    const fresh = byId.get(current.ch.id);
    if (fresh && fresh !== current.ch) setCurrent({ ch: fresh, group: current.group });
  }, [byId, byCat, favSet, current, preferredLine]);

  // 换台 → 正在连续翻台时停一下再真正开始播（路过的台不加载）；单按马上播
  const zapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSwitchAt = useRef(0);
  const quickZap = useRef(false);
  useEffect(() => {
    if (!current) return;
    const i = Math.min(line, current.ch.urls.length - 1);
    const url = current.ch.urls[i];
    if (zapTimer.current) clearTimeout(zapTimer.current);
    zapTimer.current = setTimeout(() => {
      setPlaying({ url, id: current.ch.id, line: i });
      if (wantRef.current) return; // 临时放的台：不记成上次的台
      writeJson(LAST_KEY, { id: current.ch.id, cat: current.group } satisfies Last);
      const nextRecent = [current.ch.id, ...readStrings(RECENT_KEY).filter((x) => x !== current.ch.id)].slice(0, RECENT_MAX);
      writeJson(RECENT_KEY, nextRecent);
      setRecentIds(nextRecent);
      noteLiveRecent(current.ch.id);
    }, playingRef.current && quickZap.current ? ZAP_SETTLE_MS : 0);
    return () => {
      if (zapTimer.current) clearTimeout(zapTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.ch.id, line]);

  // 开始出画面：记住这个台能播的线路（不是第一条才记；第一条能播就忘掉旧记录）
  const onStarted = useCallback(() => {
    const p = playingRef.current;
    if (!p) return;
    const mem = lineMem.current;
    const had = p.id in mem;
    if (p.line > 0) {
      delete mem[p.id];
      mem[p.id] = p.url;
      const keys = Object.keys(mem);
      for (const k of keys.slice(0, Math.max(0, keys.length - LINE_MEMORY_MAX))) delete mem[k];
    } else if (had) delete mem[p.id];
    else return;
    writeJson(LINE_KEY, mem);
  }, []);

  // —— 界面状态 ——
  const [mode, setMode] = useState<Mode>('play');
  const [browse, setBrowse] = useState('');
  const [lf, setLf] = useState<ListFocus>({ col: 'ch', i: 0, act: false });
  const [sf, setSf] = useState<SearchFocus>({ area: 'kb', r: 0, c: 0 });
  /** 从结果回到键盘时，回到离开时的那个键 */
  const kbPos = useRef({ r: 0, c: 0 });
  const backArm = useRef(0);
  const lastRepeat = useRef(0);
  const holdStart = useRef(0);

  const browseList = listFor(browse);
  const zapList = current ? listFor(current.group) : [];
  useEffect(() => {
    focusInfo.current = { browse, id: lf.col === 'ch' ? browseList[lf.i]?.id : undefined };
  });
  // 别的电视改了收藏 / 最近看、这台正开着那个列表：列表重排后焦点找回原来的台（台没了就停在原位置附近）
  useEffect(() => {
    const id = keepFocusOn.current;
    if (!id) return;
    keepFocusOn.current = null;
    const i = browseList.findIndex((c) => c.id === id);
    setLf((cur) =>
      cur.col !== 'ch' ? cur : i >= 0 ? { ...cur, i } : { col: 'ch', i: Math.max(0, Math.min(cur.i, browseList.length - 1)), act: false }
    );
  }, [browseList]);

  const switchTo = useCallback(
    (ch: LiveCatalogChannel, group: string) => {
      wantRef.current = null;
      const now = Date.now();
      quickZap.current = now - lastSwitchAt.current < QUICK_ZAP_MS;
      lastSwitchAt.current = now;
      setCurrent({ ch, group });
      setLine(preferredLine(ch));
      setFailed(new Set());
      setAllFailed(false);
      bumpOsd();
    },
    [bumpOsd, preferredLine]
  );

  /** 从某个分组里选台：搜索结果 / 最近看 → 回到这个台自己的分类里换台；收藏 → 在收藏里换台 */
  const playFrom = (ch: LiveCatalogChannel, group: string) => {
    const zapGroup = group === 'search' || group === 'recent' ? ch.cat : group;
    setMode('play');
    if (current && ch.id === current.ch.id) {
      if (zapGroup !== current.group) setCurrent({ ch: current.ch, group: zapGroup });
      bumpOsd();
      return;
    }
    switchTo(ch, zapGroup);
  };

  const zap = (delta: 1 | -1) => {
    if (!current || zapList.length === 0) return;
    const i = zapList.findIndex((c) => c.id === current.ch.id);
    const next = zapList[(i + delta + zapList.length) % zapList.length];
    switchTo(next, current.group);
  };

  const changeLine = (delta: 1 | -1) => {
    if (!current || current.ch.urls.length < 2) {
      flash('这个台只有一条线路');
      bumpOsd();
      return;
    }
    const n = current.ch.urls.length;
    const next = (line + delta + n) % n;
    setLine(next);
    setAllFailed(false);
    const mbps = current.ch.mbps?.[next];
    flash(`线路 ${next + 1} / ${n}${mbps ? ` · ${mbps} Mbps` : ''}`);
    bumpOsd();
  };

  const toggleFav = (ch: LiveCatalogChannel | undefined) => {
    if (!ch) return;
    const on = !favSet.has(ch.id);
    const next = on ? [...favIds, ch.id] : favIds.filter((x) => x !== ch.id);
    setFavIds(next);
    writeJson(FAV_KEY, next);
    noteLiveFav(ch.id, on);
    flash(on ? `★ 已收藏「${ch.name}」` : `已取消收藏「${ch.name}」`);
    // 正在收藏里换台、又把这个台取消了：回到它自己的分类里换台
    if (!on && current && current.ch.id === ch.id && current.group === 'fav') setCurrent({ ch: current.ch, group: ch.cat });
    // 在「收藏」分组里取消收藏：列表变短，焦点别跑出去
    if (!on && mode === 'list' && browse === 'fav' && lf.col === 'ch') {
      setLf({ col: 'ch', i: Math.max(0, Math.min(lf.i, favList.length - 2)), act: lf.act && favList.length > 1 });
    }
  };

  // 播放器报错：自动换同一个台的下一条线路，并让服务端优先复测这条；都不行就提示
  const onPlayerError = useCallback(() => {
    if (!current) return;
    const n = current.ch.urls.length;
    const bad = current.ch.urls[Math.min(line, n - 1)];
    void fetch('/api/live/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bad: [bad] }),
    }).catch(() => {});
    if (lineMem.current[current.ch.id] === bad) {
      delete lineMem.current[current.ch.id];
      writeJson(LINE_KEY, lineMem.current);
    }
    const nextFailed = new Set(failed);
    nextFailed.add(line);
    setFailed(nextFailed);
    const next = [...Array(n).keys()].map((k) => (line + 1 + k) % n).find((k) => !nextFailed.has(k));
    if (next !== undefined) {
      setLine(next);
      flash(`这条线路播不了，换线路 ${next + 1} / ${n}`);
      return;
    }
    setAllFailed(true);
    bumpOsd();
  }, [current, failed, line, flash, bumpOsd]);

  // —— 频道列表 ——

  const groupIndex = (id: string) => Math.max(0, groups.findIndex((g) => g.id === id));

  const openList = () => {
    if (!current) return;
    const g = current.group;
    const list = listFor(g);
    setBrowse(g);
    setLf({ col: 'ch', i: Math.max(0, list.findIndex((c) => c.id === current.ch.id)), act: false });
    setMode('list');
  };

  const enterGroup = (g: string) => {
    if (g === 'search') {
      setMode('search');
      setSf({ area: 'kb', ...kbPos.current });
      return;
    }
    const list = listFor(g);
    if (list.length === 0) return;
    const at = current ? list.findIndex((c) => c.id === current.ch.id) : -1;
    setLf({ col: 'ch', i: Math.max(0, at), act: false });
  };

  /** 按住时的步长：按住久了一次跳几行 */
  const holdStep = (repeat: boolean) => {
    const now = performance.now();
    if (!repeat) {
      holdStart.current = now;
      return 1;
    }
    return now - holdStart.current > HOLD_FAST_AFTER_MS ? HOLD_FAST_STEP : 1;
  };

  const throttled = (repeat: boolean, ms: number) => {
    if (!repeat) return false;
    const now = performance.now();
    if (now - lastRepeat.current < ms) return true;
    lastRepeat.current = now;
    return false;
  };

  const listKey = (key: string, repeat: boolean) => {
    if (throttled(repeat, LIST_REPEAT_MS)) return;
    const step = holdStep(repeat);
    if (lf.col === 'group') {
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        const i = Math.min(Math.max(0, lf.i + (key === 'ArrowDown' ? 1 : -1)), groups.length - 1);
        setLf({ col: 'group', i });
        setBrowse(groups[i].id);
      } else if (key === 'ArrowRight') {
        enterGroup(groups[lf.i]?.id ?? browse);
      }
      return;
    }
    const n = browseList.length;
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      if (n === 0) return;
      const i = Math.min(Math.max(0, lf.i + (key === 'ArrowDown' ? step : -step)), n - 1);
      setLf({ col: 'ch', i, act: false });
    } else if (key === 'ArrowLeft') {
      if (lf.act) setLf({ col: 'ch', i: lf.i, act: false });
      else setLf({ col: 'group', i: groupIndex(browse) });
    } else if (key === 'ArrowRight') {
      if (!lf.act && n > 0) setLf({ col: 'ch', i: lf.i, act: true });
    }
  };

  // —— 搜索 ——

  const typeKey = (k: string) => {
    if (k === '删除') setQuery((q) => q.slice(0, -1));
    else if (k === '清空') setQuery('');
    else setQuery((q) => (q + k.toLowerCase()).slice(0, QUERY_MAX));
  };

  const searchKey = (key: string, repeat: boolean) => {
    if (sf.area === 'kb') {
      if (throttled(repeat, KB_REPEAT_MS)) return;
      let { r, c } = sf;
      const k = KB_ROWS[r][c];
      if (key === 'ArrowUp') r = Math.max(0, r - 1);
      else if (key === 'ArrowDown') r = Math.min(KB_LAST_ROW, r + 1);
      else if (key === 'ArrowLeft') {
        if (r === KB_LAST_ROW) c = k === '清空' ? 1 : c;
        else c = Math.max(0, c - 1);
      } else if (key === 'ArrowRight') {
        const atEdge = r === KB_LAST_ROW ? k === '清空' : c === KB_ROWS[r].length - 1;
        if (atEdge) {
          if (search.list.length > 0) {
            kbPos.current = { r, c };
            setSf({ area: 'res', i: 0, act: false });
          }
          return;
        }
        c = r === KB_LAST_ROW ? 4 : c + 1;
      }
      setSf({ area: 'kb', r, c });
      return;
    }
    if (throttled(repeat, LIST_REPEAT_MS)) return;
    const step = holdStep(repeat);
    const n = search.list.length;
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      if (n === 0) return;
      setSf({ area: 'res', i: Math.min(Math.max(0, sf.i + (key === 'ArrowDown' ? step : -step)), n - 1), act: false });
    } else if (key === 'ArrowLeft') {
      if (sf.act) setSf({ area: 'res', i: sf.i, act: false });
      else setSf({ area: 'kb', ...kbPos.current });
    } else if (key === 'ArrowRight') {
      if (!sf.act) setSf({ area: 'res', i: sf.i, act: true });
    }
  };

  // 输入变了：结果焦点回到第一条
  useEffect(() => {
    setSf((f) => (f.area === 'res' ? { area: 'res', i: 0, act: false } : f));
  }, [query]);

  // —— OK（短按 / 长按）——

  const shortOk = () => {
    if (mode === 'play') {
      openList();
      return;
    }
    if (mode === 'list') {
      if (lf.col === 'group') {
        enterGroup(groups[lf.i]?.id ?? browse);
        return;
      }
      const ch = browseList[lf.i];
      if (!ch) return;
      if (lf.act) toggleFav(ch);
      else playFrom(ch, browse);
      return;
    }
    if (sf.area === 'kb') {
      typeKey(KB_ROWS[sf.r][sf.c]);
      return;
    }
    const ch = search.list[sf.i];
    if (!ch) return;
    if (sf.act) toggleFav(ch);
    else playFrom(ch, 'search');
  };

  const longOk = () => {
    if (mode === 'play') toggleFav(current?.ch);
    else if (mode === 'list' && lf.col === 'ch') toggleFav(browseList[lf.i]);
    else if (mode === 'search' && sf.area === 'res') toggleFav(search.list[sf.i]);
    else if (mode === 'search' && sf.area === 'kb' && KB_ROWS[sf.r][sf.c] === '删除') setQuery('');
    else shortOk();
  };

  // —— 方向键 / 返回 / 媒体键 ——

  const handleKey = (key: string, repeat: boolean) => {
    if (mode === 'list') return listKey(key, repeat);
    if (mode === 'search') return searchKey(key, repeat);
    switch (key) {
      case 'ArrowUp':
      case 'ArrowDown':
        if (throttled(repeat, ZAP_REPEAT_MS)) return;
        zap(key === 'ArrowDown' ? 1 : -1);
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        if (repeat) return;
        changeLine(key === 'ArrowRight' ? 1 : -1);
        break;
    }
  };

  const handleBack = (): boolean => {
    if (mode === 'search') {
      if (sf.area === 'res') setSf({ area: 'kb', ...kbPos.current });
      else {
        setMode('list');
        setBrowse('search');
        setLf({ col: 'group', i: groupIndex('search') });
      }
      return true;
    }
    if (mode === 'list') {
      setMode('play');
      return true;
    }
    const now = Date.now();
    if (now - backArm.current < BACK_ARM_MS) {
      // 退出直播：有上一页就回去，没有（从桌面直接进的直播）就回首页
      if (window.history.length > 1) window.history.back();
      else window.location.assign('/');
      return true;
    }
    backArm.current = now;
    flash('再按一次返回键，退出直播', BACK_ARM_MS);
    bumpOsd();
    return true;
  };

  const handleMedia = (action: string) => {
    if (mode !== 'play') {
      if (action !== 'next' && action !== 'prev') return;
      const d = action === 'next' ? PAGE_ROWS : -PAGE_ROWS;
      if (mode === 'list' && lf.col === 'ch' && browseList.length > 0) {
        setLf({ col: 'ch', i: Math.min(Math.max(0, lf.i + d), browseList.length - 1), act: false });
      } else if (mode === 'search' && sf.area === 'res' && search.list.length > 0) {
        setSf({ area: 'res', i: Math.min(Math.max(0, sf.i + d), search.list.length - 1), act: false });
      }
      return;
    }
    if (action === 'next') zap(1);
    else if (action === 'prev') zap(-1);
    else if (action === 'toggle') {
      const v = document.querySelector<HTMLVideoElement>('.tv-live-root video');
      if (v) void (v.paused ? v.play() : v.pause());
    }
  };

  const keyRef = useRef(handleKey);
  keyRef.current = handleKey;
  const backRef = useRef(handleBack);
  backRef.current = handleBack;
  const mediaRef = useRef(handleMedia);
  mediaRef.current = handleMedia;
  const shortRef = useRef(shortOk);
  shortRef.current = shortOk;
  const longRef = useRef(longOk);
  longRef.current = longOk;

  useEffect(() => {
    const ARROWS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
    const isOk = (e: KeyboardEvent) => e.key === 'Enter' || e.key === ' ' || e.key === 'Select' || e.keyCode === 23;
    /**
     * 长按 OK：按下时开始计时，松开（keyup）时没到时间就是短按。
     * 有的环境收不到 OK 的 keyup：那就不认长按，按下立刻算短按（不会因为等 keyup 而没反应）。
     */
    let sawOkUp = false;
    let press: { at: number; done: boolean; timer: ReturnType<typeof setTimeout> | null } | null = null;
    const fireLong = () => {
      if (!press || press.done) return;
      press.done = true;
      if (press.timer) clearTimeout(press.timer);
      longRef.current();
    };
    const onDown = (e: KeyboardEvent) => {
      if (isOk(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.repeat) {
          // 收得到 keyup 的环境：按住时的重复按键只用来补触发长按（计时器被耽误时）
          if (sawOkUp && press && performance.now() - press.at >= LONG_PRESS_MS) fireLong();
          return;
        }
        if (press?.timer) clearTimeout(press.timer);
        press = { at: performance.now(), done: false, timer: null };
        if (!sawOkUp) {
          press.done = true;
          shortRef.current();
          return;
        }
        const p = press;
        p.timer = setTimeout(() => {
          if (press === p) fireLong();
        }, LONG_PRESS_MS);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        backRef.current();
        return;
      }
      if (!ARROWS.has(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      keyRef.current(e.key, e.repeat);
    };
    const onUp = (e: KeyboardEvent) => {
      if (!isOk(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      sawOkUp = true;
      const p = press;
      press = null;
      if (!p) return;
      if (p.timer) clearTimeout(p.timer);
      if (!p.done) shortRef.current();
    };
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    // 外壳的返回键 / 媒体键入口：本页接管（与点播播放页同一写法）
    const w = window as unknown as Record<string, unknown>;
    const saved: { back: unknown; media: unknown } = { back: w.__tvBack, media: w.__tvMedia };
    const back = () => backRef.current();
    const media = (a: string) => {
      mediaRef.current(a);
      return true;
    };
    Object.defineProperty(w, '__tvBack', { configurable: true, get: () => back, set: (v: unknown) => { saved.back = v; } });
    Object.defineProperty(w, '__tvMedia', { configurable: true, get: () => media, set: (v: unknown) => { saved.media = v; } });
    const root = document.documentElement;
    root.classList.add('tv-watch');
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
      if (press?.timer) clearTimeout(press.timer);
      Object.defineProperty(w, '__tvBack', { configurable: true, writable: true, value: saved.back });
      Object.defineProperty(w, '__tvMedia', { configurable: true, writable: true, value: saved.media });
      root.classList.remove('tv-watch');
    };
  }, []);

  // 左栏焦点 / 选中的分组滚进可见区
  useEffect(() => {
    if (mode !== 'list') return;
    const i = lf.col === 'group' ? lf.i : groupIndex(browse);
    document.querySelector(`[data-tv-group="${i}"]`)?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, lf, browse]);

  // —— 渲染 ——
  const ch = current?.ch;
  const osd = mode === 'play' && (Date.now() < osdUntil || allFailed);
  const pos = ch ? zapList.findIndex((c) => c.id === ch.id) : -1;
  const groupLabel = current
    ? current.group === 'fav'
      ? '收藏'
      : data?.categories.find((c) => c.id === current.group)?.label ?? ''
    : '';
  const lineIdx = ch ? Math.min(line, ch.urls.length - 1) : 0;
  const lineMbps = ch?.mbps?.[lineIdx];

  if (!data) {
    return (
      <div className="tv-live-root fixed inset-0 z-[70] flex items-center justify-center bg-black text-white">
        <p className="text-xl text-white/70">{error ? `频道表加载失败：${error}` : '正在加载频道表…'}</p>
      </div>
    );
  }

  const channelRow = (c: LiveCatalogChannel, i: number, focused: boolean, act: boolean) => {
    const isCurrent = c.id === ch?.id;
    const fav = favSet.has(c.id);
    return (
      <div
        data-tv-ch={i}
        data-focused={focused ? (act ? 'act' : 'row') : undefined}
        className={cn(
          'mx-1 flex h-[50px] items-center gap-3 rounded-lg px-3',
          focused && !act && 'bg-white text-black',
          focused && act && 'bg-white/15',
          isCurrent && !focused && 'bg-cyan-500/15'
        )}
      >
        <span className={cn('w-12 shrink-0 text-right text-sm tabular-nums', focused && !act ? 'text-black/50' : 'text-white/35')}>
          {i + 1}
        </span>
        <div
          className={cn(
            'flex h-8 w-12 shrink-0 items-center justify-center overflow-hidden rounded',
            focused && !act ? 'bg-neutral-700 text-white' : 'bg-white/10'
          )}
        >
          <Logo url={c.logo} name={c.name} />
        </div>
        <span className="min-w-0 flex-1 truncate text-lg" data-ch-name="">
          {c.name}
        </span>
        {fav && !focused && <span className="shrink-0 text-amber-300">★</span>}
        {isCurrent && (
          <span className={cn('tag shrink-0', focused && !act ? 'bg-black/10 text-black' : 'bg-cyan-400 text-black')}>正在看</span>
        )}
        {c.urls.length > 1 && !focused && <span className="shrink-0 text-xs tabular-nums text-white/35">{c.urls.length} 线</span>}
        {focused && (
          <span
            data-fav-btn=""
            className={cn(
              'shrink-0 rounded-full px-3 py-1 text-sm',
              act ? 'bg-amber-400 text-black ring-2 ring-white' : fav ? 'bg-amber-400/90 text-black' : 'bg-black/10 text-black/55'
            )}
          >
            {fav ? '★ 已收藏' : act ? '☆ 收藏' : '→ 收藏'}
          </span>
        )}
      </div>
    );
  };

  const status = data.status;
  const focusedGroup = lf.col === 'group' ? groups[lf.i] : undefined;

  return (
    <div className="tv-live-root fixed inset-0 z-[70] overflow-hidden bg-black text-white select-none">
      {playing && (
        <div className="absolute inset-0">
          <LivePlayer
            key={playing.url}
            url={playing.url}
            title={ch?.name ?? ''}
            tv
            directOk={ch && ch.id === playing.id ? ch.direct[playing.line] : undefined}
            onFatal={onPlayerError}
            onStarted={onStarted}
          />
        </div>
      )}

      {/* 换台信息条 */}
      {osd && ch && (
        <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-10 pb-7 pt-24">
          <div className="flex items-end gap-5">
            <div className="flex h-16 w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/10">
              <Logo url={ch.logo} name={ch.name} className="text-2xl" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm text-white/55" data-osd-group="">
                {groupLabel}
                {pos >= 0 && ` · ${pos + 1} / ${zapList.length}`}
              </div>
              <div className="flex items-center gap-3">
                <span className="truncate text-3xl font-semibold" data-osd-name="">
                  {ch.name}
                </span>
                {favSet.has(ch.id) && <span className="shrink-0 text-2xl text-amber-300">★</span>}
              </div>
              <div className="mt-1 text-base text-white/60" data-osd-line="">
                线路 {lineIdx + 1} / {ch.urls.length}
                {lineMbps ? ` · ${lineMbps} Mbps` : ''}
                {ch.hevc && ' · H.265'}
                {allFailed && <span className="ml-3 text-amber-300">这个台的线路暂时都播不了，换个台试试</span>}
              </div>
            </div>
          </div>
          <div className="mt-4 text-base text-white/50">
            <b className="font-medium text-white/80">OK</b> 频道列表 · 搜索 · 收藏　
            <b className="font-medium text-white/80">↑ ↓</b> 换台　
            <b className="font-medium text-white/80">← →</b> 换线路　
            <b className="font-medium text-white/80">长按 OK</b> 收藏这个台　
            <b className="font-medium text-white/80">返回</b> 退出
          </div>
        </div>
      )}

      {notice && (
        <div
          data-tv-notice=""
          className={cn(
            'absolute left-1/2 z-30 -translate-x-1/2 rounded-full bg-black/85 px-6 py-2.5 text-lg ring-1 ring-cyan-400/40',
            mode === 'play' ? 'top-8' : 'bottom-8'
          )}
        >
          {notice}
        </div>
      )}

      {/* 频道列表 */}
      {mode === 'list' && (
        <div className="absolute inset-0 z-20 flex bg-gradient-to-r from-black via-black/95 to-black/50" data-tv-panel="list">
          {/* 分组 */}
          <div className="tv-panel-scroll h-full w-[13rem] shrink-0 overflow-y-auto py-5 pl-5 pr-2">
            {groups.map((g, i) => {
              const prev = groups[i - 1];
              const sectionStart = !!g.section && (!prev || prev.section !== g.section);
              const selected = g.id === browse;
              const focused = lf.col === 'group' && lf.i === i;
              return (
                <div key={g.id}>
                  {sectionStart && (
                    <div className="mb-1 mt-4 px-3 text-xs font-semibold tracking-widest text-white/40">
                      {data.sections.find((s) => s.id === g.section)?.label}
                    </div>
                  )}
                  <div
                    data-tv-group={i}
                    data-focused={focused ? '' : undefined}
                    className={cn(
                      'flex items-center justify-between rounded-lg px-3 py-2 text-lg',
                      selected && !focused && 'bg-white/10 text-cyan-200',
                      focused && 'bg-white text-black'
                    )}
                  >
                    <span className="truncate">
                      {g.id === 'search' ? '🔍 搜索' : g.id === 'fav' ? '★ 收藏' : g.label}
                    </span>
                    {(g.id !== 'search' || query) && (
                      <span className={cn('ml-2 text-sm tabular-nums', focused ? 'text-black/60' : 'text-white/40')}>{g.count}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* 频道 */}
          <div className="h-full w-[31rem] shrink-0 border-l border-white/10 py-5">
            {browse === 'search' ? (
              <div className="px-6 pt-2 text-lg text-white/70">
                <p className="text-2xl font-semibold text-white">🔍 搜索频道</p>
                <p className="mt-4">按 OK，用遥控器输入：</p>
                <ul className="mt-2 space-y-1.5 text-base text-white/60">
                  <li>拼音首字母：HNWS = 湖南卫视</li>
                  <li>拼音全拼：HUNAN = 湖南…</li>
                  <li>英文台名：CNN、HBO、NEWS</li>
                  <li>台号：CCTV5 = CCTV-5 体育</li>
                </ul>
                {query && (
                  <p className="mt-6 text-base text-white/50">
                    上次搜「{query.toUpperCase()}」，找到 {search.total} 个台
                  </p>
                )}
              </div>
            ) : browseList.length === 0 ? (
              <div className="px-6 pt-2 text-lg text-white/60">
                {browse === 'fav' ? (
                  <>
                    <p className="text-2xl font-semibold text-white">还没有收藏</p>
                    <p className="mt-4">在频道上按 → 再按 OK，或者长按 OK，就能收藏。</p>
                    <p className="mt-2">看电视的时候长按 OK，也能收藏正在看的台。</p>
                  </>
                ) : (
                  <p>这个分类暂时没有能播的台</p>
                )}
              </div>
            ) : (
              <RowList
                className="h-full"
                count={browseList.length}
                focusIndex={lf.col === 'ch' ? lf.i : Math.max(0, browseList.findIndex((c) => c.id === ch?.id))}
                renderRow={(i) => channelRow(browseList[i], i, lf.col === 'ch' && lf.i === i, lf.col === 'ch' && lf.act)}
              />
            )}
          </div>

          <div className="flex flex-1 flex-col justify-end p-8 text-base text-white/50">
            {lf.col === 'group' && focusedGroup && focusedGroup.id !== 'search' && (
              <p className="mb-3 text-white/70">
                {focusedGroup.id === 'fav' ? '收藏' : focusedGroup.label}：{focusedGroup.count} 个台
              </p>
            )}
            <p><b className="font-medium text-white/80">↑ ↓</b> 选台　<b className="font-medium text-white/80">OK</b> 播放</p>
            <p className="mt-1"><b className="font-medium text-white/80">← →</b> 分组 / 频道</p>
            <p className="mt-1"><b className="font-medium text-white/80">→ 或长按 OK</b> 收藏</p>
            <p className="mt-1"><b className="font-medium text-white/80">返回</b> 收起列表，接着看</p>
            <p className="mt-3">左栏最上面：🔍 搜索 · ★ 收藏</p>
            <p className="mt-3 text-sm text-white/35">
              {status.verified} 个台都测过能播 · 每 7 天复测
              {status.probing && ` · 后台检测中 ${status.probing.done}/${status.probing.total}`}
            </p>
          </div>
        </div>
      )}

      {/* 搜索 */}
      {mode === 'search' && (
        <div className="absolute inset-0 z-20 flex gap-8 bg-black/95 px-10 py-7" data-tv-panel="search">
          <div className="w-[27rem] shrink-0">
            <div className="flex h-14 items-center rounded-xl border border-cyan-400/60 bg-white/10 px-4">
              {query ? (
                <span className="truncate text-2xl font-medium tracking-[0.2em]" data-tv-query="">
                  {query.toUpperCase()}
                </span>
              ) : (
                <span className="truncate text-base text-white/45">拼音首字母 / 全拼 / 英文 / 台号</span>
              )}
              <span className="ml-0.5 h-7 w-0.5 animate-pulse bg-cyan-300" aria-hidden />
            </div>
            <div className="mt-4 grid grid-cols-6 gap-1.5">
              {KB_ROWS.slice(0, KB_LAST_ROW).flatMap((row, r) =>
                row.map((k, c) => {
                  const focused = sf.area === 'kb' && sf.r === r && sf.c === c;
                  return (
                    <div
                      key={`${r}-${c}`}
                      data-kb={k}
                      data-focused={focused ? '' : undefined}
                      className={cn(
                        'flex h-12 items-center justify-center rounded-lg text-xl font-semibold',
                        focused ? 'bg-white text-black' : 'bg-white/10 text-white'
                      )}
                    >
                      {k}
                    </div>
                  );
                })
              )}
              {['删除', '清空'].map((k) => {
                const focused = sf.area === 'kb' && sf.r === KB_LAST_ROW && KB_ROWS[KB_LAST_ROW][sf.c] === k;
                return (
                  <div
                    key={k}
                    data-kb={k}
                    data-focused={focused ? '' : undefined}
                    className={cn(
                      'col-span-3 flex h-12 items-center justify-center rounded-lg text-lg',
                      focused ? 'bg-white text-black' : 'bg-white/10 text-white'
                    )}
                  >
                    {k}
                  </div>
                );
              })}
            </div>
            <p className="mt-5 text-sm leading-relaxed text-white/45">
              HNWS = 湖南卫视 · HUNAN = 湖南… · CNN · CCTV5
              <br />
              最右边按 → 进结果 · 长按「删除」清空 · 返回 收起
            </p>
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="h-7 text-base text-white/55">
              {query
                ? search.total > 0
                  ? `找到 ${search.total} 个台${search.total > search.list.length ? `，先列出前 ${search.list.length} 个` : ''} · OK 播放 · → 收藏`
                  : '没找到，换个写法试试（英文台用英文，中文台用拼音）'
                : '输入几个字母，马上出结果'}
            </div>
            {search.list.length > 0 && (
              <RowList
                className="mt-2 flex-1"
                count={search.list.length}
                focusIndex={sf.area === 'res' ? sf.i : 0}
                renderRow={(i) => {
                  const c = search.list[i];
                  const focused = sf.area === 'res' && sf.i === i;
                  const label = data.categories.find((x) => x.id === c.cat)?.label;
                  return (
                    <div className="relative">
                      {channelRow(c, i, focused, sf.area === 'res' && sf.act)}
                      {!focused && label && (
                        <span className="pointer-events-none absolute right-16 top-1/2 -translate-y-1/2 text-xs text-white/30">{label}</span>
                      )}
                    </div>
                  );
                }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
