'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LivePlayer } from './live-player';
import { SmartImage } from './smart-image';
import type { LiveCatalog, LiveCatalogChannel } from '@/lib/types';
import { cn } from '@/lib/utils';

/**
 * 电视直播页（遥控器专用）。
 *
 * - 频道表来自服务端频道库（/api/live/catalog）：已经整理分类、测过能播，打开就有；
 *   本地缓存一份（IndexedDB 太重，用 Cache Storage），下次打开先显示缓存，后台用 ETag 问有没有更新；
 * - 一进来就全屏播放上次看的台（第一次：CCTV-1）；
 * - OK：打开频道表（左边分类、右边频道），选台后自动收起；返回：收起 / 再按一次退出；
 * - ↑ ↓：直接换台（同一分类里上一个 / 下一个）；按住时每 0.4 秒换一个，停下来才真正开始播；
 * - ← →：同一个台的备用线路（这条卡了换下一条）；
 * - 某条线路播不了：自动换同一个台的下一条线路；线路都不行再提示，并告诉服务端优先复测。
 */

const CACHE_NAME = 'libretv-live-catalog';
const CACHE_URL = '/__live-catalog__';
const LAST_KEY = 'libretv-tv-live-last';
const RECENT_KEY = 'libretv-tv-live-recent';
const RECENT_MAX = 20;
/** 连续换台：两次换台间隔短于这个，算「正在翻台」，停下来才加载 */
const QUICK_ZAP_MS = 700;
const OSD_MS = 3500;
/** 按住 ↑↓ 换台时，停下来这么久才真正开始播（中间路过的台不加载） */
const ZAP_SETTLE_MS = 450;
/** 按住 ↑↓：每个台停留（看得清台名） */
const ZAP_REPEAT_MS = 400;
/** 频道表里按住 ↑↓：每行停留 */
const LIST_REPEAT_MS = 110;
const BACK_ARM_MS = 2500;

interface Last {
  id: string;
  cat: string;
}

function readLast(): Last | null {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) || 'null') as Last | null;
    return v && typeof v.id === 'string' ? v : null;
  } catch {
    return null;
  }
}

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function pushRecent(id: string): string[] {
  const next = [id, ...readRecent().filter((x) => x !== id)].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    /* 忽略 */
  }
  return next;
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

type Focus = { col: 'cat'; index: number } | { col: 'ch'; index: number };

export function TvLive() {
  const { data, error } = useCatalog();
  const [recentIds, setRecentIds] = useState<string[]>(readRecent);
  const byId = useMemo(() => new Map((data?.channels ?? []).map((c) => [c.id, c])), [data]);
  const recentList = useMemo(
    () => recentIds.map((id) => byId.get(id)).filter((c): c is LiveCatalogChannel => !!c),
    [recentIds, byId]
  );

  // —— 分类（最上面是「最近看」）——
  const categories = useMemo(() => {
    if (!data) return [];
    const list = data.categories.map((c) => ({ ...c }));
    if (recentList.length > 0) list.unshift({ id: 'recent', label: '最近看', section: 'zh', count: recentList.length });
    return list;
  }, [data, recentList]);
  const byCat = useMemo(() => {
    const m = new Map<string, LiveCatalogChannel[]>();
    if (!data) return m;
    for (const c of data.channels) {
      let l = m.get(c.cat);
      if (!l) m.set(c.cat, (l = []));
      l.push(c);
    }
    m.set('recent', recentList);
    return m;
  }, [data, recentList]);

  // —— 正在看的台 ——
  const [current, setCurrent] = useState<{ ch: LiveCatalogChannel; cat: string } | null>(null);
  const [line, setLine] = useState(0);
  /** 播放器真正在加载的地址（按住换台时，停下来才更新） */
  const [playing, setPlaying] = useState<{ url: string; key: string } | null>(null);
  const [failed, setFailed] = useState<Set<number>>(() => new Set());
  const [allFailed, setAllFailed] = useState(false);

  // 第一次拿到频道表：恢复上次的台（没有就 CCTV-1）
  const restored = useRef(false);
  useEffect(() => {
    if (!data || restored.current) return;
    restored.current = true;
    const last = readLast();
    const ch = (last && byId.get(last.id)) || byId.get('zh:cctv-1') || data.channels[0];
    if (!ch) return;
    const cat = last && last.id === ch.id && byCat.has(last.cat) ? last.cat : ch.cat;
    setCurrent({ ch, cat });
  }, [data, byId, byCat]);

  // 频道表更新了（后台测活出了新结果）：正在看的台换成新数据，线路位置不变
  useEffect(() => {
    if (!current) return;
    const fresh = byId.get(current.ch.id);
    if (fresh && fresh !== current.ch) setCurrent({ ch: fresh, cat: current.cat });
  }, [byId, current]);

  // 换台 → 正在连续翻台时停一下再真正开始播（路过的台不加载）；单按马上播
  const zapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSwitchAt = useRef(0);
  const quickZap = useRef(false);
  const urlFor = useCallback((ch: LiveCatalogChannel, i: number) => ch.urls[Math.min(i, ch.urls.length - 1)], []);
  useEffect(() => {
    if (!current) return;
    const url = urlFor(current.ch, line);
    if (zapTimer.current) clearTimeout(zapTimer.current);
    zapTimer.current = setTimeout(() => {
      setPlaying({ url, key: `${current.ch.id}#${line}` });
      try {
        localStorage.setItem(LAST_KEY, JSON.stringify({ id: current.ch.id, cat: current.cat }));
      } catch {
        /* 忽略 */
      }
      setRecentIds(pushRecent(current.ch.id));
    }, playing && quickZap.current ? ZAP_SETTLE_MS : 0);
    return () => {
      if (zapTimer.current) clearTimeout(zapTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current?.ch.id, line, urlFor]);

  // —— 界面 ——
  const [panel, setPanel] = useState(false);
  const [focus, setFocus] = useState<Focus>({ col: 'ch', index: 0 });
  /** 频道表里正在看的分类（左栏选中的） */
  const [browseCat, setBrowseCat] = useState('');
  const [osdUntil, setOsdUntil] = useState(0);
  const [, tick] = useState(0);
  const [notice, setNotice] = useState('');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backArm = useRef(0);
  const lastRepeat = useRef(0);

  const bumpOsd = useCallback(() => {
    setOsdUntil(Date.now() + OSD_MS);
    setTimeout(() => tick((x) => x + 1), OSD_MS + 50);
  }, []);
  const flash = useCallback((t: string, ms = 2500) => {
    setNotice(t);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), ms);
  }, []);

  const catIndex = categories.findIndex((c) => c.id === (panel ? browseCat : current?.cat));
  const browseList = byCat.get(browseCat) ?? [];
  const zapList = current ? byCat.get(current.cat) ?? [] : [];

  const switchTo = useCallback(
    (ch: LiveCatalogChannel, cat: string) => {
      const now = Date.now();
      quickZap.current = now - lastSwitchAt.current < QUICK_ZAP_MS;
      lastSwitchAt.current = now;
      setCurrent({ ch, cat });
      setLine(0);
      setFailed(new Set());
      setAllFailed(false);
      bumpOsd();
    },
    [bumpOsd]
  );

  const zap = (delta: 1 | -1) => {
    if (!current || zapList.length === 0) return;
    const i = zapList.findIndex((c) => c.id === current.ch.id);
    const next = zapList[(i + delta + zapList.length) % zapList.length];
    switchTo(next, current.cat);
  };

  const changeLine = (delta: 1 | -1) => {
    if (!current || current.ch.urls.length < 2) {
      flash('这个台只有一条线路');
      return;
    }
    const n = current.ch.urls.length;
    const next = (line + delta + n) % n;
    setLine(next);
    setAllFailed(false);
    flash(`线路 ${next + 1} / ${n}`);
    bumpOsd();
  };

  // 播放器报错：自动换同一个台的下一条线路；都不行就提示，并让服务端优先复测这些线路
  const onPlayerError = useCallback(() => {
    if (!current) return;
    const n = current.ch.urls.length;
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
    void fetch('/api/live/catalog', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bad: current.ch.urls }),
    }).catch(() => {});
  }, [current, failed, line, flash]);

  const openPanel = () => {
    if (!current) return;
    const cat = current.cat;
    setBrowseCat(cat);
    const list = byCat.get(cat) ?? [];
    setFocus({ col: 'ch', index: Math.max(0, list.findIndex((c) => c.id === current.ch.id)) });
    setPanel(true);
  };

  const panelKey = (key: string, repeat: boolean) => {
    if (repeat) {
      const now = performance.now();
      if (now - lastRepeat.current < LIST_REPEAT_MS) return;
      lastRepeat.current = now;
    }
    if (focus.col === 'cat') {
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        const i = Math.min(Math.max(0, focus.index + (key === 'ArrowDown' ? 1 : -1)), categories.length - 1);
        setFocus({ col: 'cat', index: i });
        setBrowseCat(categories[i].id);
      } else if (key === 'ArrowRight' || key === 'Enter') {
        const list = byCat.get(browseCat) ?? [];
        if (list.length === 0) return;
        const at = current && browseCat === current.cat ? list.findIndex((c) => c.id === current.ch.id) : 0;
        setFocus({ col: 'ch', index: Math.max(0, at) });
      }
      return;
    }
    const list = browseList;
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      if (list.length === 0) return;
      const i = Math.min(Math.max(0, focus.index + (key === 'ArrowDown' ? 1 : -1)), list.length - 1);
      setFocus({ col: 'ch', index: i });
    } else if (key === 'ArrowLeft') {
      setFocus({ col: 'cat', index: Math.max(0, categories.findIndex((c) => c.id === browseCat)) });
    } else if (key === 'Enter') {
      const ch = list[focus.index];
      if (!ch) return;
      if (current && ch.id === current.ch.id) {
        setPanel(false);
        return;
      }
      switchTo(ch, browseCat === 'recent' ? ch.cat : browseCat);
      setPanel(false);
    }
  };

  const handleKey = (key: string, repeat: boolean) => {
    if (panel) {
      panelKey(key, repeat);
      return;
    }
    switch (key) {
      case 'Enter':
        openPanel();
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        if (repeat) {
          const now = performance.now();
          if (now - lastRepeat.current < ZAP_REPEAT_MS) return;
          lastRepeat.current = now;
        }
        zap(key === 'ArrowDown' ? 1 : -1);
        break;
      }
      case 'ArrowLeft':
      case 'ArrowRight':
        if (repeat) return;
        changeLine(key === 'ArrowRight' ? 1 : -1);
        break;
    }
  };

  const handleBack = (): boolean => {
    if (panel) {
      if (focus.col === 'ch') {
        setFocus({ col: 'cat', index: Math.max(0, categories.findIndex((c) => c.id === browseCat)) });
        return true;
      }
      setPanel(false);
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

  useEffect(() => {
    const KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Escape']);
    const onKey = (e: KeyboardEvent) => {
      if (!KEYS.has(e.key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') {
        backRef.current();
        return;
      }
      keyRef.current(e.key === ' ' ? 'Enter' : e.key, e.repeat);
    };
    window.addEventListener('keydown', onKey, true);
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
      window.removeEventListener('keydown', onKey, true);
      Object.defineProperty(w, '__tvBack', { configurable: true, writable: true, value: saved.back });
      Object.defineProperty(w, '__tvMedia', { configurable: true, writable: true, value: saved.media });
      root.classList.remove('tv-watch');
    };
  }, []);

  // 焦点项滚进可见区
  useEffect(() => {
    if (!panel) return;
    const sel = focus.col === 'cat' ? `[data-tv-cat="${focus.index}"]` : `[data-tv-ch="${focus.index}"]`;
    document.querySelector(sel)?.scrollIntoView({ block: 'nearest' });
    if (focus.col === 'ch') document.querySelector(`[data-tv-cat="${Math.max(0, catIndex)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [panel, focus, catIndex]);

  // —— 渲染 ——
  const ch = current?.ch;
  const osd = !panel && (Date.now() < osdUntil || allFailed);
  const pos = ch ? zapList.findIndex((c) => c.id === ch.id) : -1;
  const catLabel = categories.find((c) => c.id === current?.cat)?.label ?? '';
  const status = data?.status;

  if (!data) {
    return (
      <div className="tv-live-root fixed inset-0 z-[70] flex items-center justify-center bg-black text-white">
        <p className="text-xl text-white/70">{error ? `频道表加载失败：${error}` : '正在加载频道表…'}</p>
      </div>
    );
  }

  return (
    <div className="tv-live-root fixed inset-0 z-[70] overflow-hidden bg-black text-white select-none">
      {playing && (
        <div className="absolute inset-0">
          <LivePlayer
            key={playing.url}
            url={playing.url}
            title={ch?.name ?? ''}
            tv
            directOk={ch ? ch.direct[line] : undefined}
            onFatal={onPlayerError}
          />
        </div>
      )}

      {/* 换台信息条 */}
      {osd && ch && (
        <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-10 pb-8 pt-24">
          <div className="flex items-end gap-5">
            <div className="flex h-16 w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/10">
              <Logo url={ch.logo} name={ch.name} className="text-2xl" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-sm text-white/55">
                {catLabel}
                {pos >= 0 && ` · ${pos + 1} / ${zapList.length}`}
              </div>
              <div className="truncate text-3xl font-semibold">{ch.name}</div>
              <div className="mt-1 text-base text-white/60">
                线路 {Math.min(line, ch.urls.length - 1) + 1} / {ch.urls.length}
                {ch.hevc && ' · H.265'}
                {allFailed && <span className="ml-3 text-amber-300">这个台的线路暂时都播不了，换个台试试</span>}
              </div>
            </div>
          </div>
          <div className="mt-4 text-sm text-white/45">↑ ↓ 换台 · ← → 换线路 · OK 频道表 · 返回 退出</div>
        </div>
      )}

      {notice && (
        <div className="absolute left-1/2 top-8 z-30 -translate-x-1/2 rounded-full bg-black/80 px-6 py-2.5 text-lg ring-1 ring-cyan-400/40">
          {notice}
        </div>
      )}

      {/* 频道表 */}
      {panel && (
        <div className="absolute inset-0 z-20 flex bg-gradient-to-r from-black via-black/95 to-black/40">
          {/* 分类 */}
          <div className="tv-panel-scroll h-full w-[16rem] shrink-0 overflow-y-auto py-6 pl-6 pr-3">
            {categories.map((c, i) => {
              // 分区标题（中文 / 地方台 / 英文 / 其他语言）；「最近看」在最上面，不带标题
              const prev = categories[i - 1];
              const sectionStart = c.id !== 'recent' && (!prev || prev.section !== c.section || prev.id === 'recent');
              const selected = c.id === browseCat;
              const focused = focus.col === 'cat' && focus.index === i;
              return (
                <div key={c.id}>
                  {sectionStart && (
                    <div className="mb-1 mt-4 px-3 text-xs font-semibold uppercase tracking-widest text-white/40 first:mt-0">
                      {data.sections.find((s) => s.id === c.section)?.label}
                    </div>
                  )}
                  <div
                    data-tv-cat={i}
                    className={cn(
                      'flex items-center justify-between rounded-lg px-3 py-2 text-lg transition',
                      selected && !focused && 'bg-white/10 text-cyan-200',
                      focused && 'bg-white text-black'
                    )}
                  >
                    <span className="truncate">{c.label}</span>
                    <span className={cn('ml-2 text-sm tabular-nums', focused ? 'text-black/60' : 'text-white/40')}>{c.count}</span>
                  </div>
                </div>
              );
            })}
          </div>
          {/* 频道 */}
          <div className="tv-panel-scroll h-full w-[30rem] shrink-0 overflow-y-auto border-l border-white/10 py-6 pl-3 pr-6">
            {browseList.map((c, i) => {
              const focused = focus.col === 'ch' && focus.index === i;
              const isCurrent = c.id === ch?.id;
              return (
                <div
                  key={c.id}
                  data-tv-ch={i}
                  className={cn(
                    'flex items-center gap-3 rounded-lg px-3 py-2 transition',
                    isCurrent && !focused && 'bg-cyan-500/15',
                    focused && 'bg-white text-black'
                  )}
                >
                  <span className={cn('w-10 shrink-0 text-right text-sm tabular-nums', focused ? 'text-black/50' : 'text-white/35')}>{i + 1}</span>
                  <div className="flex h-8 w-12 shrink-0 items-center justify-center overflow-hidden rounded bg-white/10">
                    <Logo url={c.logo} name={c.name} />
                  </div>
                  <span className="min-w-0 flex-1 truncate text-lg">{c.name}</span>
                  {isCurrent && <span className={cn('tag', focused ? 'bg-black/10 text-black' : 'bg-cyan-400 text-black')}>正在看</span>}
                  {c.urls.length > 1 && (
                    <span className={cn('shrink-0 text-xs tabular-nums', focused ? 'text-black/50' : 'text-white/35')}>{c.urls.length} 线</span>
                  )}
                </div>
              );
            })}
            {browseList.length === 0 && <p className="px-3 py-6 text-white/50">这个分类暂时没有能播的台</p>}
          </div>
          <div className="flex flex-1 flex-col justify-end p-8 text-sm text-white/45">
            <p>↑ ↓ 选择 · ← → 分类 / 频道 · OK 播放 · 返回 收起</p>
            {status && (
              <p className="mt-2">
                {status.verified} 个台测过能播
                {status.channels > status.verified && `，另有 ${status.channels - status.verified} 个还没测`}
                {status.probing && ` · 后台检测中 ${status.probing.done}/${status.probing.total}`}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
