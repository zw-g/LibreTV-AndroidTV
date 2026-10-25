'use client';

import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { Header } from '@/components/header';
import { RecommendSection } from '@/components/douban-section';
import { DetailModal } from '@/components/detail-modal';
import { AggregatedCard, aggregateResults, type AggregatedGroup } from '@/components/video-card';
import { useAppStore, resolveSource, isInDisabledSubscription, isSourceDisabled, readQualities } from '@/lib/store';
import { addSearchHistory, db } from '@/lib/db';
import { normalizeTitle } from '@/lib/cms-parser';
import { qualityKey } from '@/lib/quality';
import { api } from '@/lib/client-api';
import type { SearchResultItem, SourceSearchOutcome } from '@/lib/types';
import { SearchHistoryDropdown, useSearchHistory } from '@/components/search-history';
import { buildWatchUrl, cn, formatDisableTtl, validateSourceUrl } from '@/lib/utils';
import { useToast } from '@/components/toast';
import { EmptyState } from '@/components/states';
import { Icon } from '@/components/icon';
import { SiteFooter } from '@/components/site-footer';
import { SearchPad, TvSearchButton, useIsTv } from '@/components/search-pad';

/**
 * 首页：搜索（URL ?s= 驱动，可后退/分享）+ 豆瓣推荐。
 * 搜索状态由 React Query 管理，失败源在结果区顶部以非阻塞方式展示。
 */
/** 搜索结果分批渲染的批大小：一次挂载上千张卡片会明显掉帧 */
const RESULT_PAGE_SIZE = 60;

/** 从首页推荐点进搜索前的位置：返回首页时滚回原处、焦点回到点过的那张海报 */
let homeReturn: { y: number; id?: string } | null = null;

/** 电视：从搜索结果直接进了播放页，返回时把焦点放回点过的那张卡片 */
let resultReturn: { query: string; key: string; name: string; year?: string; at: number } | null = null;

export default function HomePage() {
  return (
    <Suspense>
      <HomeContent />
    </Suspense>
  );
}

function HomeContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const { toast } = useToast();
  const urlQuery = searchParams.get('s') || '';
  // 精确订阅所需字段（对齐 live 页的做法）：搜索流式期间逐源写健康度、
  // 打开设置抽屉/历史面板等无关 store 变化，都不应触发首页整树重渲染
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const selectedKeys = useAppStore((s) => s.selectedKeys);
  const yellowFilter = useAppStore((s) => s.yellowFilter);
  const adultZone = useAppStore((s) => s.adultZone);
  const sourceHealth = useAppStore((s) => s.sourceHealth);
  const subscriptions = useAppStore((s) => s.subscriptions);
  const [input, setInput] = useState(urlQuery);
  const [detailItem, setDetailItem] = useState<SearchResultItem | null>(null);
  /** 流式搜索中已结算的源（data 就绪前用于增量渲染） */
  const [streamedOutcomes, setStreamedOutcomes] = useState<SourceSearchOutcome[]>([]);
  // 换关键词时立刻清掉上一次的流式结果（queryFn 里的清空要等到下一轮才执行，
  // 中间那一帧会把上一部片的结果当成这次的显示出来）
  const [streamedFor, setStreamedFor] = useState(urlQuery);
  if (streamedFor !== urlQuery) {
    setStreamedFor(urlQuery);
    setStreamedOutcomes([]);
  }
  const inputRef = useRef<HTMLInputElement>(null);
  // 电视：输入框换成「遥控器键盘」（拼音首字母 / 英文联想）
  const isTv = useIsTv();
  const [padOpen, setPadOpen] = useState(false);

  // URL 驱动搜索：?s= 变化时回填输入框
  useEffect(() => {
    if (urlQuery) setInput(urlQuery);
  }, [urlQuery]);

  // 从搜索结果返回首页：推荐区用缓存同步渲染出来后，立刻滚回原位置并聚焦原海报
  // （layout effect 先于浏览器绘制和电视层的自动聚焦执行，不会先跳到顶部再跳回来）
  useLayoutEffect(() => {
    // 其它历史记录（搜索结果页等）照常交给浏览器恢复滚动（从播放页返回结果列表时保持位置）
    if (urlQuery) {
      history.scrollRestoration = 'auto';
      return;
    }
    if (!homeReturn) return;
    const { y, id } = homeReturn;
    homeReturn = null;
    window.scrollTo({ top: y, behavior: 'instant' as ScrollBehavior });
    if (id) {
      const card = document.querySelector<HTMLElement>(`[data-douban-id="${CSS.escape(id)}"]`);
      card?.focus({ preventScroll: true });
    }
    history.scrollRestoration = 'auto';
  }, [urlQuery]);

  // 用遥控器键盘搜索后：这次搜索的结果一出来就把焦点放到第一个结果上（用户已经自己按方向键了就不抢）
  const focusResultsFor = useRef<string | null>(null);

  // 源名回显：失败/停用提示里显示友好名称而非裸 key
  const sourceName = (key: string) =>
    customAPIs.find((a) => a.key === key)?.name ??
    envSources.find((a) => a.key === key)?.name ??
    key;

  const selectedSources = useMemo(() => {
    // selectedKeys 可能含历史残留的重复 key：按 key 去重，避免同源重复搜索
    const seen = new Set<string>();
    return selectedKeys
      .map((key) => resolveSource({ customAPIs, envSources }, key))
      .filter((s): s is NonNullable<typeof s> => {
        if (!s || !validateSourceUrl(s.url) || seen.has(s.key)) return false;
        seen.add(s.key);
        return true;
      })
      // 自动停用期内的源不参与搜索（到期自动恢复）
      .filter((s) => !isSourceDisabled({ sourceHealth }, s.key))
      // 所属订阅被整体停用的源同样跳过（无损：各源勾选状态保留，重新启用即恢复）
      .filter((s) => !isInDisabledSubscription({ subscriptions }, s.key));
  }, [customAPIs, envSources, selectedKeys, sourceHealth, subscriptions]);
  const disabledSources = useMemo(
    () => selectedKeys.filter((key) => isSourceDisabled({ sourceHealth }, key)),
    [selectedKeys, sourceHealth]
  );
  // 来自已关闭订阅的源：勾选状态还在，但本次搜索用不到，必须明确告知
  const offSubscriptionSources = useMemo(
    () =>
      selectedKeys.filter(
        (key) => !isSourceDisabled({ sourceHealth }, key) && isInDisabledSubscription({ subscriptions }, key)
      ),
    [selectedKeys, sourceHealth, subscriptions]
  );

  const searchQuery = useQuery({
    // envReady：预置点播源由 /api/status 下发、不存本地。直接打开 /?s=… 时搜索可能先于它发出，
    // 只搜到订阅里的源；预置源一到 key 就变，自动用完整的源列表重搜一次
    queryKey: ['search', urlQuery, selectedKeys, yellowFilter, envSources.length > 0],
    // 与 runSearch 的截断规则保持一致：顶栏搜索 / 手动构造长链接不会绕过上限
    queryFn: ({ signal }) => {
      setStreamedOutcomes([]);
      return api.search(urlQuery.slice(0, 100), selectedSources, yellowFilter, {
        signal,
        // 逐源结算即更新：结果边搜边渲染，同时滚动健康度
        onSource: (outcome) => {
          setStreamedOutcomes((prev) => [...prev, outcome]);
          for (const ev of useAppStore.getState().recordSourceHealth([outcome])) {
            toast(
              ev.permanent
                ? `「${sourceName(ev.key)}」多次失败，已停止参与搜索，可在设置中恢复`
                : `「${sourceName(ev.key)}」连续超时/失败，已停用 ${formatDisableTtl(ev.ttlMs ?? 0)}`,
              'warning'
            );
          }
        },
      });
    },
    enabled: Boolean(urlQuery) && selectedSources.length > 0,
    // 5 分钟内从播放页返回时直接使用缓存，不重新搜索（服务端另有 60s 结果缓存兜底）
    staleTime: 300_000,
  });

  // 最近搜索改为搜索框下拉（聚焦展开、按输入过滤），不再常驻首屏
  const searchHistory = useSearchHistory(input);

  const runSearch = (q: string): boolean => {
    const query = q.trim().slice(0, 100);
    if (!query) {
      toast('请输入搜索内容', 'info');
      inputRef.current?.focus();
      return false;
    }
    if (selectedSources.length === 0) {
      toast('请先在设置中添加并勾选点播源', 'warning');
      return false;
    }
    router.push(`/?s=${encodeURIComponent(query)}`, { scroll: false });
    searchHistory.record(query);
    return true;
  };

  const pickHistory = (text: string) => {
    setInput(text);
    searchHistory.close();
    runSearch(text);
  };

  const isSearching = Boolean(urlQuery) && searchQuery.isFetching && !searchQuery.data;
  // 聚合数据未就绪时，用已结算源的结果增量渲染（健康源不再等坏源超时）
  const streamedList = useMemo(
    () => streamedOutcomes.flatMap((o) => o.list),
    [streamedOutcomes]
  );
  const list = useMemo(
    () => searchQuery.data?.list ?? (isSearching ? streamedList : []),
    [searchQuery.data, isSearching, streamedList]
  );
  const failures =
    searchQuery.data?.failures ??
    streamedOutcomes
      .filter((o) => !o.ok)
      .map((o) => ({ sourceKey: o.sourceKey, error: o.error || '请求失败', timedOut: o.timedOut }));
  // 跨源同名聚合：同名影片合并为一张卡片，展开后可选择具体来源
  const groups = useMemo(() => aggregateResults(list), [list]);

  // 分批渲染：新一次搜索（groups 变化）时重置回首批。
  // 挂载那次不重置：从播放页返回时要保住「点过的卡片在第几批」，见下面的焦点恢复
  const [visibleCount, setVisibleCount] = useState(RESULT_PAGE_SIZE);
  const visibleGroups = useMemo(() => groups.slice(0, visibleCount), [groups, visibleCount]);
  const seenGroups = useRef(groups);
  useEffect(() => {
    if (seenGroups.current === groups) return;
    seenGroups.current = groups;
    setVisibleCount(RESULT_PAGE_SIZE);
  }, [groups]);

  // 电视：从播放页返回搜索结果时，焦点回到刚才点的那张卡片（不用重新找）
  useLayoutEffect(() => {
    const r = resultReturn;
    if (!r) return;
    if (r.query !== urlQuery || Date.now() - r.at > 6 * 3600_000) {
      resultReturn = null;
      return;
    }
    if (groups.length === 0) return;
    let at = groups.findIndex((g) => g.key === r.key);
    if (at < 0) at = groups.findIndex((g) => g.name === r.name && g.year === r.year);
    if (at < 0) {
      if (!isSearching) resultReturn = null;
      return;
    }
    if (at >= visibleCount) {
      setVisibleCount(Math.ceil((at + 1) / RESULT_PAGE_SIZE) * RESULT_PAGE_SIZE);
      return;
    }
    const el = document.querySelector<HTMLElement>(`[data-group-key="${CSS.escape(groups[at].key)}"]`);
    if (!el) return;
    resultReturn = null;
    el.focus({ preventScroll: true });
    const rect = el.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) {
      el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    }
  }, [urlQuery, groups, visibleCount, isSearching]);

  /**
   * 电视：点结果卡片直接播放，不再让人挑来源——播放页会把这部片的所有来源同时测速，自动挑最快最清楚的。
   * 看过的接着看：观看记录里有这部片，就打开上次那一集（上次那集看完了就下一集），位置由播放页恢复。
   */
  const playGroup = async (group: AggregatedGroup) => {
    const items = group.items;
    if (items.length === 0) return;
    // 入口线路只是个起点（播放页会重新挑）：优先上次播成功、画质最高的那条
    const q = readQualities(items.map((i) => ({ sourceKey: i.sourceKey, vodId: String(i.vodId) })));
    const heightOf = (i: SearchResultItem) => {
      const e = q[qualityKey(i.sourceKey, String(i.vodId))];
      return e && !e.error ? (e.height ?? 0) : -1;
    };
    let entry = items.reduce((best, i) => (heightOf(i) > heightOf(best) ? i : best), items[0]);
    let index = 0;
    try {
      const ids = new Set(items.map((i) => `${i.sourceKey}_${i.vodId}`));
      // 同名的另一部（翻拍 / 不同年份）也在结果里时，只认来源完全对得上的记录
      const nameUnique = groups.filter((g) => normalizeTitle(g.name) === normalizeTitle(group.name)).length === 1;
      const norm = normalizeTitle(group.name);
      const last = (await db.history.toArray())
        .filter((h) => ids.has(h.id) || (nameUnique && normalizeTitle(h.title) === norm))
        .sort((a, b) => b.timestamp - a.timestamp)[0];
      if (last) {
        index = Math.max(0, last.episodeIndex || 0);
        const finished = last.duration > 0 && last.playbackPosition >= last.duration - 60;
        if (finished && last.totalEpisodes > index + 1) index += 1;
        const same = items.find((i) => i.sourceKey === last.sourceKey && String(i.vodId) === String(last.vodId));
        if (same) entry = same;
      }
    } catch {
      /* 观看记录读不到：从第 1 集开始 */
    }
    addSearchHistory(group.name).catch(() => {});
    resultReturn = { query: urlQuery, key: group.key, name: group.name, year: group.year, at: Date.now() };
    router.push(
      buildWatchUrl({
        sourceKey: entry.sourceKey,
        vodId: String(entry.vodId),
        index,
        title: group.name,
        sourceUrl: entry.sourceUrl,
      }) + '&auto=1'
    );
  };
  // 往下翻到底前自动渲染下一批（按钮保留作兜底）
  const resultsEndRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = resultsEndRef.current;
    if (!el || groups.length <= visibleCount || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisibleCount((v) => v + RESULT_PAGE_SIZE);
      },
      { rootMargin: '0px 0px 1200px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [groups.length, visibleCount]);

  useEffect(() => {
    if (!urlQuery || focusResultsFor.current !== urlQuery || groups.length === 0) return;
    focusResultsFor.current = null;
    const a = document.activeElement;
    if (a && a !== document.body && !(a as HTMLElement).hasAttribute('data-tv-search')) return;
    document
      .querySelector<HTMLElement>('section[aria-label="搜索结果"] [role="button"][tabindex="0"]')
      ?.focus({ preventScroll: true });
  }, [groups.length, urlQuery]);

  return (
    <div className="min-h-screen flex flex-col">
      <Header />

      <main className="relative flex-1 max-w-6xl w-full mx-auto px-4 py-6">
        {/* 首屏氛围渐变 */}
        {!urlQuery && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-[420px] -z-10"
            style={{
              background:
                'radial-gradient(60% 60% at 50% 0%, rgba(35,173,229,0.10) 0%, rgba(35,173,229,0.03) 45%, transparent 75%)',
            }}
          />
        )}

        {/* 搜索区 */}
        <section className={cn('flex flex-col items-center', urlQuery ? 'mb-6' : isTv ? 'mt-1 mb-5' : 'mt-8 mb-8')}>
          {!urlQuery && !isTv && (
            <header className="text-center mb-6">
              <h1 className="text-4xl sm:text-5xl font-bold brand-gradient">LibreTV</h1>
            </header>
          )}
          {urlQuery && <h1 className="sr-only">LibreTV 视频搜索</h1>}
          {isTv && (
            <div className="flex w-full max-w-2xl items-center gap-3">
              <div className="min-w-0 flex-1">
                <TvSearchButton query={urlQuery} onOpen={() => setPadOpen(true)} />
              </div>
              {adultZone && !urlQuery && (
                <button
                  type="button"
                  data-adult-entry=""
                  onClick={() => router.push('/adult')}
                  className="h-14 shrink-0 rounded-xl border border-pink-500/40 bg-chip px-5 text-lg text-content hover:border-pink-400"
                >
                  🔞 18+
                </button>
              )}
            </div>
          )}
          {!isTv && adultZone && !urlQuery && (
            <button
              type="button"
              data-adult-entry=""
              onClick={() => router.push('/adult')}
              className="mb-4 rounded-full border border-pink-500/40 px-4 py-1.5 text-sm text-muted hover:text-content"
            >
              🔞 18+ 专区
            </button>
          )}
          {/* 定位容器比胶囊宽一圈：浮层按它的宽度对齐，接缝处不会与胶囊边框错位 1px */}
          <div ref={searchHistory.containerRef} className={cn('relative w-full max-w-2xl', isTv && 'hidden')}>
            <form
              className="w-full"
              onSubmit={(e) => {
                e.preventDefault();
                runSearch(input);
              }}
            >
              {/* 输入框与搜索按钮合并为一个胶囊：内部无边框，焦点态由容器统一表达；
                  下拉展开时改为「上圆下直」并隐去底边，与下方浮层拼成同一个面板 */}
              <div
                className={cn(
                  // 12px 圆角矩形（非胶囊）：收起态与展开态共用同一组上圆角，
                  // 展开时输入框这部分形状完全不发生变化，上下圆角也与下拉保持一致；
                  // 右侧与上下不留内边距，由搜索按钮拉伸填满、与搜索框边缘贴合
                  'flex items-stretch min-h-12 pl-4 border',
                  'transition-[background-color,border-color,border-radius] duration-200',
                  searchHistory.visible
                    ? // 展开时：外框（含上圆角）沿用输入框的聚焦样式不变，只把底边改为内部分隔线，
                      // 使输入区在展开状态下仍是边界清晰的独立输入框，而非与列表糊成一片
                      'rounded-t-xl rounded-b-none border-accent border-b-line bg-surface-raised'
                    : 'rounded-xl border-line bg-chip focus-within:border-accent focus-within:ring-1 focus-within:ring-accent/40'
                )}
              >
                <input
                  ref={inputRef}
                  className="flex-1 min-w-0 pr-2 bg-transparent text-sm text-content placeholder:text-faint focus:outline-none"
                  placeholder="输入影片名称..."
                  value={input}
                  maxLength={100}
                  onChange={(e) => {
                    setInput(e.target.value);
                    searchHistory.resetActive();
                  }}
                  onFocus={searchHistory.onFocus}
                  onKeyDown={(e) => searchHistory.onKeyDown(e, pickHistory)}
                  role="combobox"
                  aria-label="搜索影片"
                  aria-expanded={searchHistory.visible}
                  aria-controls="home-search-history"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    searchHistory.visible && searchHistory.activeIndex >= 0
                      ? `home-search-history-${searchHistory.activeIndex}`
                      : undefined
                  }
                />
                {input && (
                  <button
                    type="button"
                    className="shrink-0 self-center mr-1 p-1.5 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                    onClick={() => {
                      setInput('');
                      searchHistory.resetActive();
                      inputRef.current?.focus();
                    }}
                    aria-label="清空"
                  >
                    <Icon name="close" className="w-4 h-4" />
                  </button>
                )}
                {/* 主操作按钮：贴合搜索框右端——右侧圆角跟随容器、左侧直角，展开时右下角
                    跟着容器一起改直角；按压改用亮度反馈（缩放会让贴合边缘露出缝隙） */}
                <button
                  type="submit"
                  className={cn(
                    'btn-primary shrink-0 px-4 font-medium transition-[background-color,filter] active:brightness-90',
                    '!rounded-l-none',
                    searchHistory.visible ? '!rounded-tr-xl !rounded-br-none' : '!rounded-r-xl'
                  )}
                >
                  <Icon name="search" className="w-4 h-4" />
                  搜索
                </button>
              </div>
            </form>

            {/* 最近搜索：与输入框无缝拼接；浮层不占文档流，出现/消失不会顶动下方内容 */}
            {searchHistory.visible && (
              <SearchHistoryDropdown
                id="home-search-history"
                matches={searchHistory.matches}
                activeIndex={searchHistory.activeIndex}
                onPick={pickHistory}
                onRemove={searchHistory.remove}
                onClearAll={searchHistory.clearAll}
              />
            )}
          </div>
        </section>

        {/* 搜索结果 */}
        {urlQuery && (
          <section aria-label="搜索结果" className="mb-10">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm text-muted">
                “<span className="text-content">{urlQuery}</span>” 的搜索结果
                {isSearching ? (
                  <span className="text-faint">
                    （已就绪 {streamedOutcomes.length}/{selectedSources.length} 个源…）
                  </span>
                ) : (
                  searchQuery.data && (
                    <span className="text-faint">
                      （{groups.length} 部影片 · {list.length} 条结果{failures.length > 0 && `，${failures.length} 个源失败`}）
                    </span>
                  )
                )}
              </h2>
            </div>

            {failures.length > 0 && (
              <div className="mb-3 text-xs bg-chip rounded-lg px-3 py-2 flex flex-wrap gap-x-3 gap-y-1">
                <span className="text-faint">{isSearching ? '以下源暂时无响应：' : '部分点播源请求失败：'}</span>
                {failures.map((f) => (
                  <span key={f.sourceKey} className={f.timedOut ? 'text-warning' : 'text-faint'}>
                    {f.timedOut ? '⏱' : '✗'} {sourceName(f.sourceKey)}
                    {f.timedOut ? ' 超时' : ''}
                  </span>
                ))}
              </div>
            )}

            {disabledSources.length > 0 && (
              <div className="mb-3 text-xs text-faint bg-chip rounded-lg px-3 py-2">
                {disabledSources.length} 个源因连续超时/失败已暂停参与搜索（临时停用的到期自动恢复，
                长期停用的需在设置中手动恢复）：{disabledSources.map((key) => sourceName(key)).join('、')}
              </div>
            )}

            {offSubscriptionSources.length > 0 && (
              <div className="mb-3 text-xs text-faint bg-chip rounded-lg px-3 py-2">
                {offSubscriptionSources.length} 个源所属的订阅已停用，未参与本次搜索（在设置 → 数据源订阅中可重新启用）：
                {offSubscriptionSources.map((key) => sourceName(key)).join('、')}
              </div>
            )}

            {selectedSources.length === 0 ? (
              <NoSourceGuide hasSources={customAPIs.length > 0 || envSources.length > 0} />
            ) : list.length > 0 ? (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 items-start">
                  {visibleGroups.map((group) => (
                    <AggregatedCard
                      key={group.key}
                      group={group}
                      sources={selectedSources}
                      onOpen={(item) => setDetailItem(item)}
                      onPlay={isTv ? (g) => void playGroup(g) : undefined}
                    />
                  ))}
                </div>
                <div ref={resultsEndRef} className="h-px" aria-hidden />
                {groups.length > visibleCount && (
                  <div className="flex justify-center mt-4">
                    <button
                      className="btn-ghost btn-sm"
                      onClick={() => setVisibleCount((v) => v + RESULT_PAGE_SIZE)}
                    >
                      加载更多（还有 {groups.length - visibleCount} 部）
                    </button>
                  </div>
                )}
              </>
            ) : isSearching ? (
              <ResultsSkeleton />
            ) : (
              <EmptyState
                icon="search"
                title="没有找到匹配的结果"
                description="请尝试其他关键词或更换点播源"
                className="!py-16"
              />
            )}
          </section>
        )}

        {/* 首页推荐（有搜索时隐藏） */}
        {!urlQuery && (
          <RecommendSection
            onPick={(title, id) => {
              const y = window.scrollY;
              setInput(title);
              if (!runSearch(title)) return;
              homeReturn = { y, id };
              // 返回首页时由上面的 layout effect 自己恢复位置：关掉浏览器对首页这条历史记录的原生滚动恢复，
              // 否则它记下的是下面滚回顶部后的 0，返回时会把页面平滑拉回顶部
              history.scrollRestoration = 'manual';
              window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
            }}
          />
        )}
      </main>

      {padOpen && (
        <SearchPad
          onClose={() => setPadOpen(false)}
          onSearch={(title) => {
            setPadOpen(false);
            setInput(title);
            if (runSearch(title)) focusResultsFor.current = title.trim().slice(0, 100);
          }}
        />
      )}

      <SiteFooter />

      <DetailModal item={detailItem} onClose={() => setDetailItem(null)} />
    </div>
  );
}

function ResultsSkeleton() {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
      {Array.from({ length: 6 }).map((_, i) => (
        // 结构对齐真实结果卡（左侧缩略图 + 右侧文字块），避免占位与真实卡片形状不符
        <div key={i} className="card flex h-28 overflow-hidden">
          <div className="w-[105px] sm:w-[120px] shrink-0 bg-chip animate-pulse" />
          <div className="flex-1 p-2.5 space-y-2">
            <div className="h-4 w-3/4 rounded bg-chip animate-pulse" />
            <div className="h-3 w-1/2 rounded bg-chip animate-pulse" />
            <div className="h-3 w-full rounded bg-chip animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 无点播源 / 未勾选点播源时的引导（替代旧版首屏静默空白） */
function NoSourceGuide({ hasSources = false }: { hasSources?: boolean }) {
  return (
    <div className="border border-dashed border-line rounded-xl p-10 text-center max-w-lg mx-auto">
      <h3 className="text-content font-medium mb-2">{hasSources ? '尚未勾选点播源' : '先添加一个点播源'}</h3>
      <p className="text-sm text-muted leading-relaxed">
        {hasSources ? (
          <>点击右上角「设置」，勾选要参与搜索的点播源后重新搜索。</>
        ) : (
          <>
            LibreTV 不内置任何采集站。点击右上角「设置 → 添加 API」，填入一个
            Apple CMS 采集站地址（如 <code className="text-accent text-xs">https://example.com/api.php/provide/vod</code>），
            勾选后即可开始搜索。
          </>
        )}
      </p>
    </div>
  );
}
