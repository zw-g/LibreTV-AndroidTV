'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { normalizeTitle } from '@/lib/cms-parser';
import { PROXY_BASE } from '@/lib/m3u8';
import { qualityKey } from '@/lib/quality';
import {
  CLASS_LABEL,
  classOf,
  failureLabel,
  isDefinitiveFailure,
  isSlow,
  lineKey,
  parsePreference,
  rankLines,
  resultKey,
  settle,
  speedLabel,
  summarize,
  type ClassPreference,
} from '@/lib/race';
import { isInDisabledSubscription, isSourceDisabled, resolveSource, useAppStore } from '@/lib/store';
import { requestSyncFlush, syncEnabled } from '@/lib/sync-queue';
import { clearTitleProgress, progressStaysLocal, readTitleProgress, resumePosition, writeTitleProgress } from '@/lib/title-progress';
import type { QualityEntry, RaceResult, SearchResponse, SearchResultItem, SourceConfig } from '@/lib/types';
import { cn, formatTime, validateSourceUrl } from '@/lib/utils';
import { adultUrlsOf, splitAdultSources } from '@/lib/search-guard';

// 播放器（artplayer + hls.js）按需加载，与桌面播放页共用同一个 chunk
const PlayerShell = dynamic(() => import('./player-shell').then((m) => m.PlayerShell), { ssr: false });

/**
 * 电视播放页（遥控器专用）。
 *
 * 1. 一进来就是全屏画面，没有「退出全屏」这回事：选集 / 换线路都是盖在画面上的面板，返回键关面板；
 * 2. 抢线：同一部片在所有采集站的同名线路同时测起播速度（/api/race），按画质分档（4K / 1080P / 720P…），
 *    自动挑「画质最好、又起播得快」的那条；也可以在面板里指定档位，系统播该档最快的一条；
 * 3. 播着播着卡住、或者根本打不开，自动换下一条线路，从断开的位置接着播。
 *
 * 按键全部由本页接管：window 捕获阶段先于电视外壳 tv.js（document 捕获阶段）拿到按键；
 * 返回键 / 媒体键由外壳调用 window.__tvBack / __tvMedia，本页挂载期间接管这两个入口。
 */

/** 选定线路后这么久还没出画面：换下一条 */
const START_TIMEOUT_MS = 10_000;
/** 播放中画面连续这么多秒不动：换下一条线路，从卡住的位置接着播 */
const STALL_SECONDS = 8;
/** 一分钟内累计卡这么多秒（走走停停）：也换 */
const CHOPPY_SECONDS = 15;
const CHOPPY_WINDOW_MS = 60_000;
/** 搜到的新线路攒一小会儿再一起送去测速（一次一个请求，不要十几个） */
const BATCH_MS = 350;
/** 一次测速请求最多带几条线路（与 /api/race 的 MAX_ITEMS 一致） */
const RACE_BATCH = 40;
/** 选集网格每行几集 */
const EP_COLS = 10;
/** 进度条 / 提示条显示多久 */
const OSD_MS = 4000;
/** 按一次返回后，这么久内再按一次才退出 */
const BACK_ARM_MS = 2500;
/** 按住方向键快进时，两次跳转之间的最小间隔 */
const SEEK_REPEAT_MS = 120;

const PREF_KEY = 'libretv-tv-quality';

// —— 跨线路的观看进度（按「片名 + 集」记，见 lib/title-progress.ts）——
// 原有进度按「源 + 影片 + 集」记，换了线路就找不到了；电视上线路是自动挑的，必须按片名记。
// 18+（专区里播的、或在播线路是 18+ 源）只记在本机表，从不进共享观看历史。

interface Candidate {
  source: SourceConfig;
  vodId: string;
}

interface Line {
  key: string;
  source: SourceConfig;
  vodId: string;
  /** 这一集的播放地址 */
  url: string;
  cors?: boolean;
  height?: number;
  ms?: number;
}

type Phase = 'racing' | 'starting' | 'playing' | 'failed';

export interface TvWatchProps {
  /** 片名（URL 里的 title，换线路时保持不变） */
  title: string;
  /** 地址栏里的线路：用户点进来的那条，或者抢线后换到的那条 */
  entrySource: SourceConfig;
  entryVodId: string;
  index: number;
  /** 地址栏线路的剧集地址（详情接口；加载中为空） */
  episodes: string[];
  /** 地址栏 position 参数（从观看记录进来时带着） */
  positionParam: number;
  /** 入口线路是系统挑的（从搜索结果直接播）：自动挑线时不偏向它 */
  autoPick?: boolean;
  /** 从 18+ 专区来的：同名线路只在成人源里找（和首页搜索、成人过滤开关无关） */
  adultMode?: boolean;
  adFilter: boolean;
  autoplayNext: boolean;
  /** 换到某条线路：更新地址栏（观看记录 / 进度 / 选集都跟着这条线路走） */
  onSelectLine: (source: SourceConfig, vodId: string, index: number) => void;
  onEpisode: (index: number) => void;
  onProgress: (position: number, duration: number) => void;
  onEnded: () => void;
  onQuality: (height: number) => void;
  /** 地址栏线路的已存进度（IndexedDB） */
  getSavedPosition: () => Promise<number>;
  /** 某条线路真正出画面了（写观看记录用：只记播成功的线路，不记试过失败的） */
  onStarted: () => void;
  onExit: () => void;
}

/** 本页接管的按键 */
const TV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter', ' ', 'Escape']);

export function TvWatch(props: TvWatchProps) {
  const { title, index } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const queryClient = useQueryClient();

  // —— 参与抢线的源：与首页搜索同一口径（勾选的、没被自动停用的、所属订阅没关的）——
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const subscriptions = useAppStore((s) => s.subscriptions);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const adultMode = !!props.adultMode;
  const sources = useMemo(() => {
    const seen = new Set<string>();
    // 18+ 专区：全部成人源（它们平时不勾选、不参与首页搜索）
    const keys = adultMode
      ? [...customAPIs, ...envSources].filter((s) => s.isAdult).map((s) => s.key)
      : selectedKeys;
    const list = keys
      .map((key) => resolveSource({ customAPIs, envSources }, key))
      .filter((s): s is SourceConfig => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      })
      .filter((s) => !isSourceDisabled({ sourceHealth }, s.key))
      .filter((s) => !isInDisabledSubscription({ subscriptions }, s.key));
    // 不在 18+ 专区、成人内容过滤开着：18+ 的源不参与抢线，不管勾没勾（和首页搜索同一口径）；专区照旧
    return splitAdultSources(list, !adultMode && yellowFilter, adultUrlsOf(envSources)).keep;
  }, [customAPIs, envSources, selectedKeys, sourceHealth, subscriptions, adultMode, yellowFilter]);
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const yellowRef = useRef(yellowFilter);
  // 18+ 专区：搜同名线路时不按「伦理片」等分类过滤（本来就是成人源）
  yellowRef.current = adultMode ? false : yellowFilter;

  // —— 画质偏好（自动 / 4K / 1080P / 720P…），记在本机 ——
  const [pref, setPrefState] = useState<ClassPreference>(() => {
    try {
      return parsePreference(localStorage.getItem(PREF_KEY)) ?? 'auto';
    } catch {
      return 'auto';
    }
  });
  const prefRef = useRef(pref);
  prefRef.current = pref;
  const setPref = (v: ClassPreference) => {
    prefRef.current = v;
    setPrefState(v);
    try {
      localStorage.setItem(PREF_KEY, v);
    } catch {
      /* 忽略 */
    }
  };

  // —— 抢线状态（每一集一轮）——
  const [results, setResults] = useState<Record<string, RaceResult>>({});
  const resultsRef = useRef(results);
  resultsRef.current = results;
  const [launched, setLaunched] = useState(0);
  const [streams, setStreams] = useState(0);
  const [searchDone, setSearchDone] = useState(false);
  const [raceStartedAt, setRaceStartedAt] = useState(() => Date.now());
  const [firstOkAt, setFirstOkAt] = useState<number | undefined>(undefined);
  const [retryNonce, setRetryNonce] = useState(0);
  const retryRef = useRef(false);
  const candidatesRef = useRef<{ title: string; map: Map<string, Candidate> }>({ title: '', map: new Map() });
  const genRef = useRef(0);
  /** 用户点进来的那条线路：自动挑线时差不多就用它（入口是系统挑的就不偏向） */
  const favorRef = useRef(props.autoPick ? '' : lineKey(props.entrySource.key, props.entryVodId));

  // —— 播放状态 ——
  const [line, setLine] = useState<Line | null>(null);
  const lineRef = useRef(line);
  lineRef.current = line;
  /** 18+：专区里播的，或在播线路是 18+ 源——续播时只看本机表 */
  const isAdultNow = useCallback(() => !!propsRef.current.adultMode || !!lineRef.current?.source.isAdult, []);
  /**
   * 进度只记在本机（写、清），不进共享观看历史：18+，或者在播线路的源这台设备不知道是普通源
   * （观看历史里按记录的地址打开的、已经从片源文件里删掉的源，说不清是不是 18+）
   */
  const listsRef = useRef<SourceConfig[]>([]);
  listsRef.current = [...envSources, ...customAPIs];
  const progressLocalNow = useCallback(
    () => progressStaysLocal(!!propsRef.current.adultMode, lineRef.current?.source, listsRef.current),
    []
  );
  // 换集、离开播放页：攒着的进度马上发给其他设备（等播放器卸载时记下最后的进度之后）
  useEffect(() => () => void setTimeout(requestSyncFlush, 300), [index]);
  const [playUrl, setPlayUrl] = useState('');
  const [phase, setPhaseState] = useState<Phase>('racing');
  const phaseRef = useRef(phase);
  const setPhase = useCallback((ph: Phase) => {
    phaseRef.current = ph;
    setPhaseState(ph);
  }, []);
  const [tried, setTried] = useState<ReadonlySet<string>>(() => new Set());
  const triedRef = useRef(tried);
  triedRef.current = tried;
  /** 下一次起播要跳到的位置（换线路时接着播） */
  const resumeRef = useRef(0);
  /** 从观看记录进来带的 position，只用一次 */
  const initialPosRef = useRef(props.positionParam);

  const [video, setVideo] = useState<HTMLVideoElement | null>(null);
  const videoRef = useRef(video);
  videoRef.current = video;
  const [paused, setPaused] = useState(false);
  const [buffering, setBuffering] = useState(false);
  const [pos, setPos] = useState(0);
  const [dur, setDur] = useState(0);

  // —— 界面状态 ——
  const [osdUntil, setOsdUntil] = useState(0);
  const [, forceRender] = useState(0);
  /** 盖在画面上的面板：↓ 选集、↑ 线路，各管各的，返回键关闭 */
  const [panel, setPanel] = useState<null | 'ep' | 'line'>(null);
  const [focusId, setFocusId] = useState('');
  const [failedFocus, setFailedFocus] = useState(0);
  const [notice, setNotice] = useState('');
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const backArmRef = useRef(0);
  const lastSeekRef = useRef(0);

  const bumpOsd = useCallback((ms = OSD_MS) => {
    setOsdUntil(Date.now() + ms);
    setTimeout(() => forceRender((x) => x + 1), ms + 60);
  }, []);

  const flash = useCallback((text: string, ms = 5000) => {
    setNotice(text);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(''), ms);
  }, []);
  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
  }, []);

  // —— 派生 ——
  const all = useMemo(() => Object.values(results), [results]);
  const totalEps =
    props.episodes.length || (line ? results[line.key]?.episodes : undefined) || results[favorRef.current]?.episodes || 0;
  /** 集数对不上的线路（电影 vs 电视剧）：同名不同片，不参与 */
  const mismatch = useMemo(() => {
    const set = new Set<string>();
    if (!totalEps) return set;
    for (const r of all) {
      if (r.ok && r.episodes && (totalEps === 1) !== (r.episodes === 1)) set.add(resultKey(r));
    }
    return set;
  }, [all, totalEps]);
  const mismatchRef = useRef(mismatch);
  mismatchRef.current = mismatch;
  const exclude = useMemo(() => new Set([...tried, ...mismatch]), [tried, mismatch]);
  const excludeRef = useRef(exclude);
  excludeRef.current = exclude;

  /** 切到某条线路（race 结果）；resume：从这个位置接着播 */
  const startLine = useCallback(
    (r: RaceResult, resume = 0): boolean => {
      const c = candidatesRef.current.map.get(resultKey(r));
      if (!c || !r.url) return false;
      const next: Line = { key: resultKey(r), source: c.source, vodId: r.vodId, url: r.url, cors: r.cors, height: r.height, ms: r.ms };
      resumeRef.current = resume;
      lineRef.current = next;
      setLine(next);
      // 测速时发现不能跨域直连：直接走本站代理，省掉播放器直连失败再回退的那几秒
      setPlayUrl(r.cors === false ? PROXY_BASE + encodeURIComponent(r.url) : r.url);
      setBuffering(false);
      setPhase('starting');
      const pr = propsRef.current;
      if (c.source.key !== pr.entrySource.key || r.vodId !== pr.entryVodId) pr.onSelectLine(c.source, r.vodId, pr.index);
      return true;
    },
    [setPhase]
  );

  /** 当前线路播不了：记下来，换排名下一条；一条都没有就回到「找线路」等后面的测速结果 */
  const failLine = useCallback(
    (reason: string) => {
      const cur = lineRef.current;
      if (!cur) return;
      const v = videoRef.current;
      const resume = phaseRef.current === 'playing' && v && v.currentTime > 5 ? v.currentTime : resumeRef.current;
      const nextTried = new Set(triedRef.current);
      nextTried.add(cur.key);
      // 地址一模一样的线路（同一个 CDN 的镜像站）一起算失败
      for (const r of Object.values(resultsRef.current)) if (r.url && r.url === cur.url) nextTried.add(resultKey(r));
      triedRef.current = nextTried;
      setTried(nextTried);
      const ex = new Set([...nextTried, ...mismatchRef.current]);
      const next = rankLines(Object.values(resultsRef.current), prefRef.current, { exclude: ex, favor: favorRef.current })[0];
      flash(`${cur.source.name}${reason}，${next ? '已自动换线路' : '正在找别的线路'}`);
      if (next && startLine(next, resume)) return;
      resumeRef.current = resume;
      v?.pause();
      lineRef.current = null;
      setLine(null);
      setPhase('racing');
    },
    [flash, setPhase, startLine]
  );
  const failLineRef = useRef(failLine);
  failLineRef.current = failLine;

  // —— 每一集一轮：找线路（搜索同名片）+ 抢线 ——
  useEffect(() => {
    const gen = ++genRef.current;
    const controller = new AbortController();
    const pr = propsRef.current;
    const norm = normalizeTitle(title);
    const isRetry = retryRef.current;
    retryRef.current = false;

    resultsRef.current = {};
    setResults({});
    setLaunched(0);
    setStreams(0);
    setFirstOkAt(undefined);
    setRaceStartedAt(Date.now());
    const emptyTried = new Set<string>();
    triedRef.current = emptyTried;
    setTried(emptyTried);

    const cands = candidatesRef.current;
    const sameShow = cands.title === norm && cands.map.size > 0;
    if (!sameShow) favorRef.current = pr.autoPick ? '' : lineKey(pr.entrySource.key, pr.entryVodId);

    // 换集：正在用的线路有这一集就直接播（它刚证明过能播），后台照常测所有线路，备着失败时用
    const cur = lineRef.current;
    const epUrl =
      cur && cur.source.key === pr.entrySource.key && cur.vodId === pr.entryVodId ? pr.episodes[index] : undefined;
    if (sameShow && cur && epUrl && !isRetry) {
      const next: Line = { ...cur, url: epUrl };
      // 这条线路刚证明过能播：先把它列进本集的线路表（真实测速结果到了再覆盖），
      // 换集后马上按 ↑ 也能看到「正在播放」、焦点落在它上面
      const known: RaceResult = {
        sourceKey: cur.source.key,
        vodId: cur.vodId,
        ok: true,
        height: cur.height,
        ms: cur.ms,
        url: epUrl,
        cors: cur.cors,
        index,
        episodes: pr.episodes.length || undefined,
      };
      resultsRef.current = { [cur.key]: known };
      setResults(resultsRef.current);
      resumeRef.current = 0;
      lineRef.current = next;
      setLine(next);
      setPlayUrl(cur.cors === false ? PROXY_BASE + encodeURIComponent(epUrl) : epUrl);
      setPhase('starting');
    } else {
      videoRef.current?.pause();
      lineRef.current = null;
      setLine(null);
      if (isRetry) setPlayUrl('');
      setPhase('racing');
    }

    // /api/race 一次最多测 RACE_BATCH 条（服务端 MAX_ITEMS），超出的分几批发，一条都不丢
    const launch = (items: Candidate[]) => {
      for (let i = 0; i < items.length; i += RACE_BATCH) launchBatch(items.slice(i, i + RACE_BATCH));
    };
    const launchBatch = (items: Candidate[]) => {
      if (items.length === 0 || genRef.current !== gen) return;
      setLaunched((n) => n + items.length);
      setStreams((n) => n + 1);
      api
        .raceStream(
          items.map((c) => ({ source: c.source, id: c.vodId })),
          index,
          (r) => {
            if (genRef.current !== gen) return;
            resultsRef.current = { ...resultsRef.current, [resultKey(r)]: r };
            setResults(resultsRef.current);
            if (r.ok) setFirstOkAt((t) => t ?? Date.now());
          },
          controller.signal
        )
        .catch(() => {
          /* 测速请求断了：已到的结果照用，没到的当没测 */
        })
        .finally(() => {
          if (genRef.current === gen) setStreams((n) => n - 1);
        });
    };

    if (sameShow) {
      setSearchDone(true);
      launch([...cands.map.values()]);
    } else {
      const map = new Map<string, Candidate>();
      candidatesRef.current = { title: norm, map };
      const entry: Candidate = { source: pr.entrySource, vodId: pr.entryVodId };
      map.set(lineKey(entry.source.key, entry.vodId), entry);
      setSearchDone(false);
      // 点进来的那条不用等搜索，先测
      launch([entry]);

      const srcs = sourcesRef.current;
      const byKey = new Map(srcs.map((s) => [s.key, s]));
      const hits: SearchResultItem[] = [];
      let pendingHits: SearchResultItem[] = [];

      // 从首页搜索结果点进来的：那次搜索（5 分钟缓存）里已经有这部片的所有同名线路，直接用，省掉重搜的几秒
      const isEntry = (h: SearchResultItem) => h.sourceKey === entry.source.key && String(h.vodId) === String(entry.vodId);
      // 可能有好几份（预置源到达前后各搜过一次）：挑这部片同名线路最多的那份
      const sameTitle = (list: SearchResultItem[]) => list.filter((h) => normalizeTitle(h.name || '') === norm).length;
      const cached = queryClient
        .getQueriesData<SearchResponse>({ queryKey: ['search'] })
        .map(([, data]) => data?.list)
        .filter((list): list is SearchResultItem[] => !!list?.some(isEntry))
        .sort((a, b) => sameTitle(b) - sameTitle(a))[0];
      let timer: ReturnType<typeof setTimeout> | null = null;
      const entryYear = () =>
        hits.find((h) => h.sourceKey === entry.source.key && String(h.vodId) === String(entry.vodId))?.year;
      const flush = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (genRef.current !== gen) return;
        const year = entryYear();
        const items: Candidate[] = [];
        for (const h of pendingHits) {
          // 同名不同年份：翻拍 / 同名的另一部
          if (year && h.year && h.year !== year) continue;
          const key = lineKey(h.sourceKey, String(h.vodId));
          if (map.has(key)) continue;
          const source = byKey.get(h.sourceKey);
          if (!source) continue;
          const c: Candidate = { source, vodId: String(h.vodId) };
          map.set(key, c);
          items.push(c);
        }
        pendingHits = [];
        launch(items);
      };
      if (cached) {
        for (const h of cached) {
          if (normalizeTitle(h.name || '') !== norm) continue;
          hits.push(h);
          pendingHits.push(h);
        }
        flush();
        setSearchDone(true);
        return () => controller.abort();
      }
      api
        .search(title, srcs, yellowRef.current, {
          signal: controller.signal,
          onSource: (o) => {
            if (genRef.current !== gen) return;
            for (const h of o.list) {
              if (normalizeTitle(h.name || '') !== norm) continue;
              hits.push(h);
              pendingHits.push(h);
            }
            if (pendingHits.length > 0 && !timer) timer = setTimeout(flush, BATCH_MS);
          },
        })
        .then((res) => {
          // 服务端 60 秒搜索缓存命中时只回一个 done 事件、没有逐源事件：同名线路要从最终结果里取
          // （flush 按线路去重，和逐源事件里已经收到的不会重复）
          if (genRef.current !== gen) return;
          for (const h of res?.list ?? []) {
            if (normalizeTitle(h.name || '') !== norm) continue;
            hits.push(h);
            pendingHits.push(h);
          }
        })
        .catch(() => {
          /* 搜索失败：只用点进来的那条 */
        })
        .finally(() => {
          if (genRef.current !== gen) return;
          flush();
          setSearchDone(true);
        });
    }

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, index, retryNonce]);

  // —— 还没选线路：等测速结果，到了时机就挑一条 ——
  useEffect(() => {
    if (phase !== 'racing') return;
    const tick = () => {
      const s = settle(
        {
          results: Object.values(resultsRef.current),
          total: searchDone ? launched : Number.POSITIVE_INFINITY,
          done: searchDone && streams === 0,
          startedAt: raceStartedAt,
          firstOkAt,
        },
        prefRef.current,
        Date.now(),
        { exclude: excludeRef.current, favor: favorRef.current }
      );
      if (!s.settled) return false;
      if (s.pick) {
        startLine(s.pick, resumeRef.current);
      } else {
        setPhase('failed');
        setPlayUrl('');
        setFailedFocus(0);
      }
      return true;
    };
    if (tick()) return;
    const t = setInterval(() => {
      if (tick()) clearInterval(t);
    }, 250);
    return () => clearInterval(t);
  }, [phase, results, searchDone, launched, streams, raceStartedAt, firstOkAt, exclude, startLine, setPhase]);

  // 正在打开的线路被测速判了死刑（地区限制 / 资源失效…）：不用等播放器超时，直接换
  useEffect(() => {
    if (!line || phase !== 'starting') return;
    const r = results[line.key];
    if (r && isDefinitiveFailure(r)) failLineRef.current(`：${failureLabel(r)}`);
  }, [results, line, phase]);

  // 起播看门狗
  useEffect(() => {
    if (phase !== 'starting' || !line) return;
    const t = setTimeout(() => failLineRef.current('打不开（太慢）'), START_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [phase, line]);

  // 测到的分辨率顺手写进画质缓存：搜索结果里的画质标签下次直接有
  useEffect(() => {
    if (!searchDone || streams > 0 || launched === 0) return;
    const entries: Record<string, QualityEntry> = {};
    for (const r of Object.values(resultsRef.current)) {
      if (r.ok && r.height) entries[qualityKey(r.sourceKey, r.vodId)] = { height: r.height, from: 'probe', timestamp: Date.now() };
    }
    if (Object.keys(entries).length > 0) useAppStore.getState().setQuality(entries);
  }, [searchDone, streams, launched]);

  // —— 画面事件：起播成功 / 缓冲提示 / 进度 ——
  useEffect(() => {
    const v = video;
    if (!v) return;
    let lastPosAt = 0;
    const onPlaying = () => {
      setBuffering(false);
      setPaused(false);
      if (phaseRef.current === 'starting') {
        setPhase('playing');
        bumpOsd();
        propsRef.current.onStarted();
      }
    };
    const onWaiting = () => {
      if (phaseRef.current === 'playing' && !v.paused) setBuffering(true);
    };
    const onTime = () => {
      const now = Date.now();
      if (now - lastPosAt > 500) {
        lastPosAt = now;
        setPos(v.currentTime);
      }
      if (v.readyState >= 3) setBuffering(false);
    };
    const onPause = () => {
      setPaused(true);
      setBuffering(false);
      // 暂停：这一刻的进度马上发给其他设备（播放器自己的暂停回调先把进度记下来）
      setTimeout(requestSyncFlush, 300);
    };
    const onPlay = () => setPaused(false);
    const onDuration = () => setDur(Number.isFinite(v.duration) ? v.duration : 0);
    const onEnded = () => clearTitleProgress(propsRef.current.title, propsRef.current.index, { adult: progressLocalNow() });
    v.addEventListener('playing', onPlaying);
    v.addEventListener('waiting', onWaiting);
    v.addEventListener('timeupdate', onTime);
    v.addEventListener('pause', onPause);
    v.addEventListener('play', onPlay);
    v.addEventListener('durationchange', onDuration);
    v.addEventListener('loadedmetadata', onDuration);
    v.addEventListener('ended', onEnded);
    return () => {
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('waiting', onWaiting);
      v.removeEventListener('timeupdate', onTime);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('play', onPlay);
      v.removeEventListener('durationchange', onDuration);
      v.removeEventListener('loadedmetadata', onDuration);
      v.removeEventListener('ended', onEnded);
    };
  }, [video, bumpOsd, setPhase, progressLocalNow]);

  // —— 卡顿看门狗：每秒看一眼画面动没动（不依赖 waiting 事件：电视 WebView 上它时有时无，还会反复触发）——
  // 连续 STALL_SECONDS 秒不动 → 换线；一分钟内累计卡 CHOPPY_SECONDS 秒（走走停停）→ 也换
  useEffect(() => {
    let lastT = -1;
    let stuck = 0;
    let samples: number[] = [];
    const iv = setInterval(() => {
      const v = videoRef.current;
      if (!v || phaseRef.current !== 'playing') {
        lastT = -1;
        stuck = 0;
        samples = [];
        return;
      }
      // 暂停 / 播完：不算卡
      if (v.paused || v.ended) {
        lastT = v.currentTime;
        stuck = 0;
        return;
      }
      const now = Date.now();
      const moved = lastT < 0 || Math.abs(v.currentTime - lastT) > 0.25;
      lastT = v.currentTime;
      if (moved) {
        stuck = 0;
      } else {
        stuck += 1;
        samples.push(now);
      }
      samples = samples.filter((t) => now - t < CHOPPY_WINDOW_MS);
      if (stuck >= STALL_SECONDS) {
        stuck = 0;
        samples = [];
        failLineRef.current('卡住了');
      } else if (samples.length >= CHOPPY_SECONDS) {
        stuck = 0;
        samples = [];
        failLineRef.current('太卡了');
      }
    }, 1000);
    return () => clearInterval(iv);
  }, []);

  // 播放器回调：读这几个 ref，保持函数身份稳定
  const getRestorePosition = useCallback(async () => {
    if (resumeRef.current > 0) {
      const r = resumeRef.current;
      resumeRef.current = 0;
      return r;
    }
    if (initialPosRef.current > 0) {
      const r = initialPosRef.current;
      initialPosRef.current = 0;
      return r;
    }
    const pr = propsRef.current;
    // 开着共享观看历史：按片名记的进度为准（各设备共用、最新）；没开时和以前一样取它和这条线路自己记的较大的
    const shared = syncEnabled() === true;
    const byTitle = readTitleProgress(pr.title, pr.index, { adult: isAdultNow() });
    if (shared && byTitle > 0) return byTitle;
    const byLine = await pr.getSavedPosition().catch(() => 0);
    return resumePosition(byTitle, byLine, shared);
  }, [isAdultNow]);
  const onProgress = useCallback((position: number, duration: number) => {
    const pr = propsRef.current;
    pr.onProgress(position, duration);
    writeTitleProgress(pr.title, pr.index, position, duration, { adult: progressLocalNow(), sourceUrl: lineRef.current?.source.url });
  }, [progressLocalNow]);
  const onEnded = useCallback(() => propsRef.current.onEnded(), []);
  const onQuality = useCallback((h: number) => propsRef.current.onQuality(h), []);
  const onPlayerFail = useCallback((reason: string) => {
    void reason;
    failLineRef.current('播不了');
  }, []);

  // —— 遥控器 ——
  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => {});
    else v.pause();
    bumpOsd();
  };
  const seek = (seconds: number) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration) || v.duration <= 0) return;
    v.currentTime = Math.max(0, Math.min(v.duration - 1, v.currentTime + seconds));
    setPos(v.currentTime);
    bumpOsd();
  };
  const currentResume = () => {
    const v = videoRef.current;
    return phaseRef.current === 'playing' && v && v.currentTime > 5 ? v.currentTime : resumeRef.current;
  };
  const switchTo = (r: RaceResult) => {
    if (line && resultKey(r) === line.key) return;
    if (triedRef.current.has(resultKey(r))) {
      const t = new Set(triedRef.current);
      t.delete(resultKey(r));
      triedRef.current = t;
      setTried(t);
    }
    const name = candidatesRef.current.map.get(resultKey(r))?.source.name ?? '';
    if (startLine(r, currentResume())) flash(`换到 ${name} · ${CLASS_LABEL[classOf(r.height)]}`, 3000);
  };
  const choosePref = (c: ClassPreference) => {
    setPref(c);
    const ranked = rankLines(all, c, { exclude, favor: favorRef.current });
    const best = c === 'auto' ? ranked[0] : ranked.find((r) => classOf(r.height) === c);
    if (best && (!line || resultKey(best) !== line.key)) switchTo(best);
    else flash(c === 'auto' ? '已改为自动选择线路' : `以后优先 ${CLASS_LABEL[c]}`, 3000);
  };
  const retry = () => {
    retryRef.current = true;
    setRetryNonce((n) => n + 1);
  };

  // —— 面板内容（选集 / 线路），每一项都有固定 id，焦点跟着 id 走 ——
  const summary = useMemo(() => summarize(all.filter((r) => !mismatch.has(resultKey(r)))), [all, mismatch]);
  const testing = Math.max(0, launched - all.length);
  const lineList = useMemo(() => {
    const ranked = rankLines(all, pref, { exclude: mismatch, favor: favorRef.current });
    return pref === 'auto' ? ranked : ranked.filter((r) => classOf(r.height) === pref);
  }, [all, pref, mismatch]);
  const chips: ClassPreference[] = useMemo(() => {
    const list: ClassPreference[] = ['auto', ...summary.classes];
    if (pref !== 'auto' && !list.includes(pref)) list.push(pref);
    return list;
  }, [summary.classes, pref]);

  const rows: string[][] = [];
  let chipRow = -1;
  if (panel === 'ep') {
    for (let i = 0; i < totalEps; i += EP_COLS) {
      rows.push(Array.from({ length: Math.min(EP_COLS, totalEps - i) }, (_, j) => `ep:${i + j}`));
    }
  } else if (panel === 'line') {
    chipRow = 0;
    rows.push(chips.map((c) => `chip:${c}`));
    for (const r of lineList) rows.push([`line:${resultKey(r)}`]);
  }

  const activate = (id: string) => {
    if (id.startsWith('ep:')) {
      const i = Number(id.slice(3));
      setPanel(null);
      if (i !== index) propsRef.current.onEpisode(i);
      return;
    }
    if (id.startsWith('chip:')) {
      setPanel(null);
      choosePref(id.slice(5) as ClassPreference);
      return;
    }
    if (id.startsWith('line:')) {
      const r = resultsRef.current[id.slice(5)];
      setPanel(null);
      if (r) switchTo(r);
    }
  };

  const openPanel = (target: 'ep' | 'line') => {
    // 电影只有一集：↓ 也打开线路
    if (target === 'ep' && totalEps > 1) {
      setPanel('ep');
      setFocusId(`ep:${index}`);
      return;
    }
    setPanel('line');
    if (line && lineList.some((r) => resultKey(r) === line.key)) setFocusId(`line:${line.key}`);
    else if (lineList.length > 0) setFocusId(`line:${resultKey(lineList[0])}`);
    else setFocusId(`chip:${pref}`);
  };

  const panelKey = (key: string) => {
    if (key === 'Enter' || key === ' ') {
      activate(focusId);
      return;
    }
    if (rows.length === 0) return;
    let r = rows.findIndex((row) => row.includes(focusId));
    let c = r >= 0 ? rows[r].indexOf(focusId) : 0;
    if (r < 0) r = Math.max(0, chipRow);
    if (key === 'ArrowLeft') c = Math.max(0, c - 1);
    else if (key === 'ArrowRight') c = Math.min(rows[r].length - 1, c + 1);
    else {
      const nr = key === 'ArrowUp' ? r - 1 : r + 1;
      if (nr < 0 || nr >= rows.length) return;
      // 进入档位那一行时落在当前档位上
      c = nr === chipRow ? Math.max(0, chips.indexOf(pref)) : Math.min(c, rows[nr].length - 1);
      r = nr;
    }
    setFocusId(rows[r][c]);
  };

  const handleKey = (key: string, repeat: boolean) => {
    if (panel) {
      panelKey(key);
      return;
    }
    if (phase === 'failed') {
      if (key === 'ArrowLeft' || key === 'ArrowRight') setFailedFocus((f) => (f === 0 ? 1 : 0));
      else if (key === 'Enter' || key === ' ') {
        if (failedFocus === 0) retry();
        else propsRef.current.onExit();
      } else if (key === 'ArrowDown' || key === 'ArrowUp') openPanel(key === 'ArrowDown' ? 'ep' : 'line');
      return;
    }
    switch (key) {
      case 'Enter':
      case ' ':
        if (phase === 'racing') openPanel('line');
        else togglePlay();
        break;
      case 'ArrowLeft':
      case 'ArrowRight': {
        const now = Date.now();
        if (repeat && now - lastSeekRef.current < SEEK_REPEAT_MS) return;
        lastSeekRef.current = now;
        seek((repeat ? 30 : 10) * (key === 'ArrowLeft' ? -1 : 1));
        break;
      }
      case 'ArrowDown':
        openPanel('ep');
        break;
      case 'ArrowUp':
        openPanel('line');
        break;
    }
  };

  const handleBack = () => {
    if (panel) {
      setPanel(null);
      return;
    }
    const now = Date.now();
    if (now - backArmRef.current < BACK_ARM_MS) {
      propsRef.current.onExit();
      return;
    }
    backArmRef.current = now;
    flash('再按一次返回键，退出播放', BACK_ARM_MS);
    bumpOsd(BACK_ARM_MS);
  };

  const handleMedia = (action: string) => {
    if (action === 'toggle') togglePlay();
    else if (action === 'next' && index < totalEps - 1) propsRef.current.onEpisode(index + 1);
    else if (action === 'prev' && index > 0) propsRef.current.onEpisode(index - 1);
    else if (action === 'ff') seek(30);
    else if (action === 'rew') seek(-30);
  };

  const keyRef = useRef(handleKey);
  keyRef.current = handleKey;
  const backRef = useRef(handleBack);
  backRef.current = handleBack;
  const mediaRef = useRef(handleMedia);
  mediaRef.current = handleMedia;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!TV_KEYS.has(e.key)) return;
      // 捕获阶段、window 上：比电视外壳 tv.js（document 捕获阶段）先拿到，拿到就不再往下传
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === 'Escape') backRef.current();
      else keyRef.current(e.key, e.repeat);
    };
    window.addEventListener('keydown', onKey, true);

    // 返回键 / 媒体键：外壳调用 window.__tvBack / __tvMedia。用 getter 接管，
    // 外壳之后再注入一次（整页加载时）也只会写进 setter，不会把这里覆盖掉
    const w = window as unknown as Record<string, unknown>;
    const saved: { back: unknown; media: unknown } = { back: w.__tvBack, media: w.__tvMedia };
    const back = () => {
      backRef.current();
      return true;
    };
    const media = (action: string) => {
      mediaRef.current(action);
      return true;
    };
    Object.defineProperty(w, '__tvBack', {
      configurable: true,
      get: () => back,
      set: (v: unknown) => {
        saved.back = v;
      },
    });
    Object.defineProperty(w, '__tvMedia', {
      configurable: true,
      get: () => media,
      set: (v: unknown) => {
        saved.media = v;
      },
    });
    const root = document.documentElement;
    root.classList.add('tv-watch');
    return () => {
      window.removeEventListener('keydown', onKey, true);
      Object.defineProperty(w, '__tvBack', { configurable: true, writable: true, value: saved.back });
      Object.defineProperty(w, '__tvMedia', { configurable: true, writable: true, value: saved.media });
      root.classList.remove('tv-watch');
    };
  }, []);

  // 焦点项滚进可见区域
  useEffect(() => {
    if (!panel || !focusId) return;
    document.querySelector(`[data-tv-id="${CSS.escape(focusId)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [panel, focusId]);

  // —— 渲染 ——
  const epLabel = totalEps > 1 ? `第 ${index + 1} 集` : '';
  const lineInfo = (r: { height?: number; ms?: number }) => [CLASS_LABEL[classOf(r.height)], r.ms !== undefined ? `起播 ${speedLabel(r.ms)}` : ''].filter(Boolean).join(' · ');
  const osdVisible = !panel && phase === 'playing' && (paused || buffering || Date.now() < osdUntil);
  const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
  const nameOf = (r: RaceResult) => candidatesRef.current.map.get(resultKey(r))?.source.name ?? r.sourceKey;
  const failSummary =
    summary.failed.length > 0
      ? `播不了 ${summary.failed.length} 条：${summary.reasons.map((x) => `${x.label} ${x.count}`).join(' · ')}`
      : '';
  const nextUrl =
    line && line.source.key === props.entrySource.key && line.vodId === props.entryVodId ? props.episodes[index + 1] : undefined;

  return (
    <div className="tv-watch-root fixed inset-0 z-[70] overflow-hidden bg-black text-white select-none">
      {playUrl && (
        <div className="absolute inset-0">
          <PlayerShell
            tv
            url={playUrl}
            title={title}
            adFilter={props.adFilter}
            autoplayNext={props.autoplayNext}
            episodeKey={line ? `${line.source.key}:${line.vodId}:${index}` : undefined}
            nextUrl={nextUrl}
            nextEpisodeKey={line && nextUrl ? `${line.source.key}:${line.vodId}:${index + 1}` : undefined}
            getRestorePosition={getRestorePosition}
            onTimeUpdate={onProgress}
            onPause={onProgress}
            onEnded={onEnded}
            onQuality={onQuality}
            onVideo={setVideo}
            onFail={onPlayerFail}
            hasPrevEpisode={index > 0}
            hasNextEpisode={index < totalEps - 1}
          />
        </div>
      )}

      {/* 找线路 / 测速中 */}
      {phase === 'racing' && !panel && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/75">
          <div className="w-[46rem] max-w-[92vw] rounded-2xl bg-neutral-900/95 p-8 ring-1 ring-white/10 shadow-2xl">
            {epLabel && <div className="text-base text-white/50">{epLabel}</div>}
            <h1 className="mt-1 truncate text-2xl font-bold">{title}</h1>
            <div className="mt-5 flex items-center gap-3 text-lg">
              <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-cyan-400 border-t-transparent" />
              {launched === 0 ? '正在找线路…' : `正在同时测试 ${launched} 条线路，挑最快的…`}
            </div>
            <div className="mt-2 text-base text-white/55">
              能播 {summary.ok} 条 · 播不了 {summary.failed.length} 条{testing > 0 ? ` · 还在测 ${testing} 条` : ''}
            </div>
            {lineList.length > 0 && (
              <ul className="mt-4 space-y-1.5">
                {rankLines(all, pref, { exclude, favor: favorRef.current })
                  .slice(0, 5)
                  .map((r) => (
                    <li key={resultKey(r)} className="flex items-center gap-3 rounded-lg bg-white/5 px-4 py-2 text-base">
                      <span className="flex-1 truncate">{nameOf(r)}</span>
                      <span className={cn('tag', classOf(r.height) === '4k' || classOf(r.height) === '1080' ? 'bg-cyan-500/20 text-cyan-200' : 'bg-white/10 text-white/70')}>
                        {CLASS_LABEL[classOf(r.height)]}
                      </span>
                      <span className="w-20 text-right tabular-nums text-white/70">{speedLabel(r.ms)}</span>
                    </li>
                  ))}
              </ul>
            )}
            <p className="mt-5 text-sm text-white/40">↑ 自己选线路 · ↓ 选集 · 返回 退出</p>
          </div>
        </div>
      )}

      {/* 选好线路、正在打开 */}
      {phase === 'starting' && !panel && line && (
        <div className="absolute inset-0 z-10 flex items-center justify-center">
          <div className="flex items-center gap-3 rounded-full bg-black/80 px-6 py-3 text-lg ring-1 ring-white/10">
            <span className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-cyan-400 border-t-transparent" />
            正在打开 {line.source.name} · {lineInfo(line)}
          </div>
        </div>
      )}

      {/* 全都播不了 */}
      {phase === 'failed' && !panel && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/80">
          <div className="w-[46rem] max-w-[92vw] rounded-2xl bg-neutral-900/95 p-8 ring-1 ring-white/10">
            <h1 className="truncate text-2xl font-bold">{title}</h1>
            <p className="mt-4 text-lg">
              {launched === 0 ? '没有找到这部片的线路' : `${epLabel || '这部片'}的 ${launched} 条线路都没能播放`}
            </p>
            {failSummary && <p className="mt-2 text-base text-white/60">{failSummary}</p>}
            {tried.size > 0 && <p className="mt-1 text-base text-white/60">另有 {tried.size} 条测速能通、但打开后播不了</p>}
            <div className="mt-6 flex gap-3">
              {['重新测试', '返回'].map((label, i) => (
                <div
                  key={label}
                  className={cn(
                    'rounded-xl px-8 py-3 text-lg transition',
                    failedFocus === i ? 'bg-cyan-400 text-black ring-4 ring-cyan-200/50' : 'bg-white/10'
                  )}
                >
                  {label}
                </div>
              ))}
            </div>
            <p className="mt-5 text-sm text-white/40">← → 选择 · OK 确定 · ↓ 选集</p>
          </div>
        </div>
      )}

      {/* 缓冲 */}
      {phase === 'playing' && buffering && !panel && (
        <div className="absolute right-8 top-8 z-10 flex items-center gap-2 rounded-full bg-black/70 px-4 py-2 text-base">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-cyan-400 border-t-transparent" />
          缓冲中…
        </div>
      )}

      {/* 暂停 */}
      {phase === 'playing' && paused && !panel && (
        <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
          <div className="flex h-24 w-24 items-center justify-center rounded-full bg-black/60 ring-1 ring-white/20">
            <svg viewBox="0 0 24 24" className="h-12 w-12 fill-white">
              <path d="M6 5h4v14H6zM14 5h4v14h-4z" />
            </svg>
          </div>
        </div>
      )}

      {/* 进度条 / 信息条 */}
      {osdVisible && line && (
        <div className="absolute inset-x-0 bottom-0 z-10 bg-gradient-to-t from-black/95 via-black/70 to-transparent px-10 pb-7 pt-24">
          <div className="flex items-end justify-between gap-6">
            <div className="min-w-0">
              <div className="truncate text-2xl font-semibold">
                {title}
                {epLabel && <span className="ml-3 text-xl font-normal text-white/70">{epLabel}</span>}
              </div>
              <div className="mt-1 truncate text-base text-white/65">
                线路：{line.source.name} · {lineInfo(line)}
                {pref !== 'auto' && ` · 优先 ${CLASS_LABEL[pref]}`}
              </div>
            </div>
            <div className="shrink-0 text-lg tabular-nums text-white/85">
              {formatTime(pos)} / {formatTime(dur)}
            </div>
          </div>
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/20">
            <div className="h-full bg-cyan-400" style={{ width: `${pct}%` }} />
          </div>
          <div className="mt-3 text-sm text-white/50">OK 暂停/播放 · ← → 快退/快进 · ↓ 选集 · ↑ 换线路 · 返回 退出</div>
        </div>
      )}

      {/* 提示（换线路、再按一次返回…） */}
      {notice && (
        <div className="absolute left-1/2 top-8 z-30 -translate-x-1/2 rounded-full bg-black/80 px-6 py-2.5 text-lg ring-1 ring-cyan-400/40">
          {notice}
        </div>
      )}

      {/* 选集面板（↓） */}
      {panel === 'ep' && (
        <div className="absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black via-black/90 to-transparent pt-24">
          <div className="tv-panel-scroll max-h-[62vh] overflow-y-auto px-10 pb-8">
            <div className="mb-3 flex items-baseline gap-3">
              <h2 className="truncate text-2xl font-semibold">{title}</h2>
              <span className="text-lg text-white/60">选集 · 共 {totalEps} 集</span>
            </div>
            <div className="grid grid-cols-10 gap-2">
              {Array.from({ length: totalEps }, (_, i) => {
                const id = `ep:${i}`;
                return (
                  <div
                    key={id}
                    data-tv-id={id}
                    className={cn(
                      'flex h-12 items-center justify-center rounded-lg text-xl tabular-nums transition',
                      i === index ? 'bg-cyan-500/25 text-cyan-100 ring-1 ring-cyan-400/60' : 'bg-white/10',
                      focusId === id && 'scale-105 bg-white/30 text-white ring-4 ring-white'
                    )}
                  >
                    {i + 1}
                  </div>
                );
              })}
            </div>
            <p className="mt-4 text-sm text-white/40">方向键选择 · OK 播放这一集 · 返回 关闭</p>
          </div>
        </div>
      )}

      {/* 线路面板（↑）：按画质分档，每条线路的起播速度 */}
      {panel === 'line' && (
        <div className="absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black via-black/90 to-transparent pt-24">
          <div className="tv-panel-scroll max-h-[70vh] overflow-y-auto px-10 pb-8">
            <div className="mb-3 flex items-baseline gap-3">
              <h2 className="truncate text-2xl font-semibold">换线路</h2>
              <span className="text-lg text-white/60">
                {summary.ok} 条能播{testing > 0 ? ` · 还在测 ${testing} 条` : ''}
                {epLabel && ` · ${epLabel}`}
              </span>
            </div>
            <div className="mb-3 flex flex-wrap gap-2">
              {chips.map((c) => {
                const id = `chip:${c}`;
                const list = c === 'auto' ? undefined : summary.byClass[c];
                return (
                  <div
                    key={id}
                    data-tv-id={id}
                    className={cn(
                      'rounded-full px-5 py-2 text-lg transition',
                      pref === c ? 'bg-cyan-500/30 text-cyan-100 ring-1 ring-cyan-400/60' : 'bg-white/10',
                      focusId === id && 'scale-105 bg-white/30 text-white ring-4 ring-white'
                    )}
                  >
                    {c === 'auto' ? '自动（画质优先，兼顾速度）' : `${CLASS_LABEL[c]} · ${list?.length ?? 0} 条`}
                  </div>
                );
              })}
            </div>
            <div className="flex flex-col gap-1.5">
              {lineList.map((r) => {
                const k = resultKey(r);
                const id = `line:${k}`;
                const current = line?.key === k;
                return (
                  <div
                    key={id}
                    data-tv-id={id}
                    className={cn(
                      'flex items-center gap-4 rounded-xl px-5 py-2.5 text-lg transition',
                      current ? 'bg-cyan-500/20 ring-1 ring-cyan-400/50' : 'bg-white/5',
                      tried.has(k) && 'opacity-50',
                      focusId === id && 'scale-[1.01] bg-white/25 ring-4 ring-white opacity-100'
                    )}
                  >
                    <span className="flex-1 truncate">{nameOf(r)}</span>
                    {current && <span className="tag bg-cyan-400 text-black">正在播放</span>}
                    {tried.has(k) && <span className="tag bg-white/15 text-white/80">刚才没播成</span>}
                    {isSlow(r) && <span className="tag bg-amber-500/20 text-amber-200">下载偏慢</span>}
                    <span
                      className={cn(
                        'tag',
                        classOf(r.height) === '4k' || classOf(r.height) === '1080' ? 'bg-cyan-500/20 text-cyan-200' : 'bg-white/10 text-white/70'
                      )}
                    >
                      {CLASS_LABEL[classOf(r.height)]}
                    </span>
                    <span className="w-24 text-right tabular-nums text-white/70">{speedLabel(r.ms)}</span>
                  </div>
                );
              })}
              {lineList.length === 0 && (
                <p className="text-base text-white/50">{testing > 0 ? '正在测速…' : '这一档没有能播的线路，换个档位试试'}</p>
              )}
            </div>
            {failSummary && <p className="mt-3 text-sm text-white/45">{failSummary}</p>}
            <p className="mt-4 text-sm text-white/40">选档位：以后都优先播这一档里最快的 · 选线路：马上换过去，接着播 · 返回 关闭</p>
          </div>
        </div>
      )}
    </div>
  );
}
