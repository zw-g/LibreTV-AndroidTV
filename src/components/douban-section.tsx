'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { cn } from '@/lib/utils';
import type { DoubanItem } from '@/lib/types';
import { DoubanCard } from './video-card';

const WEEKDAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
/** 海报网格：电视（1280 CSS px 宽）上一排 6 张 */
const GRID = 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3';
const PAGE_SIZE = 30;

/** 首页推荐区：数据源由设置决定（豆瓣筛选 / Bangumi 新番放送 / 影视热榜），三选一展示 */
export function RecommendSection({ onPick }: { onPick: (title: string, id?: string) => void }) {
  const doubanEnabled = useAppStore((s) => s.doubanEnabled);
  const recommendSource = useAppStore((s) => s.recommendSource);

  if (!doubanEnabled) return null;
  if (recommendSource === 'bangumi') return <BangumiView onPick={onPick} />;
  if (recommendSource === 'hot-list') return <HotListView onPick={onPick} />;
  return <DoubanBrowseView onPick={onPick} />;
}

// —— 豆瓣筛选（类型 / 地区 / 年代 / 平台 / 评分 / 排序），往下滚自动加载 ——

type Kind = 'movie' | 'tv' | 'show' | 'anime' | 'doc';

const KINDS: { id: Kind; label: string }[] = [
  { id: 'movie', label: '电影' },
  { id: 'tv', label: '电视剧' },
  { id: 'show', label: '综艺' },
  { id: 'anime', label: '动漫' },
  { id: 'doc', label: '纪录片' },
];

/** 每个组合都实测过豆瓣能返回满页结果 */
const GENRES: Record<Kind, string[]> = {
  movie: ['全部', '剧情', '喜剧', '爱情', '动作', '科幻', '动画', '悬疑', '犯罪', '惊悚', '奇幻', '恐怖', '战争', '武侠', '纪录片'],
  tv: ['全部', '剧情', '爱情', '古装', '悬疑', '喜剧', '家庭', '都市', '犯罪', '武侠', '历史', '战争', '科幻', '奇幻', '动作'],
  show: ['全部', '真人秀', '脱口秀', '音乐', '喜剧'],
  anime: ['全部', '奇幻', '科幻', '冒险', '喜剧'],
  doc: ['全部', '自然', '历史', '美食'],
};

const REGIONS = ['全部', '华语', '中国大陆', '中国香港', '中国台湾', '美国', '英国', '韩国', '日本', '泰国', '印度', '法国', '欧美'];
const PLATFORMS = ['全部', '腾讯视频', '爱奇艺', '优酷', '湖南卫视', 'Netflix', 'HBO', 'BBC', 'NHK'];
const SORTS: { id: 'U' | 'T' | 'S' | 'R'; label: string }[] = [
  { id: 'U', label: '近期热门' },
  { id: 'T', label: '综合排序' },
  { id: 'S', label: '高分优先' },
  { id: 'R', label: '首映时间' },
];
const SCORES: { v: number; label: string }[] = [
  { v: 0, label: '不限评分' },
  { v: 7, label: '7分以上' },
  { v: 8, label: '8分以上' },
  { v: 9, label: '9分以上' },
];

function yearOptions(): string[] {
  const y = new Date().getFullYear();
  return ['全部', ...Array.from({ length: 6 }, (_, i) => String(y - i)), '2010年代', '2000年代', '90年代', '更早'];
}

interface Filters {
  kind: Kind;
  genre: string;
  region: string;
  year: string;
  platform: string;
  score: number;
  sort: 'U' | 'T' | 'S' | 'R';
}

const DEFAULT_FILTERS: Filters = { kind: 'movie', genre: '全部', region: '全部', year: '全部', platform: '全部', score: 0, sort: 'U' };
/** 点进影片再返回首页时保留上次的筛选（组件会被卸载重建，状态放在模块级） */
let lastFilters: Filters = DEFAULT_FILTERS;

function DoubanBrowseView({ onPick }: { onPick: (title: string, id?: string) => void }) {
  const [f, setF] = useState<Filters>(lastFilters);
  useEffect(() => {
    lastFilters = f;
  }, [f]);
  const years = useMemo(yearOptions, []);
  const isTvKind = f.kind !== 'movie';

  const set = (patch: Partial<Filters>) => setF((prev) => ({ ...prev, ...patch }));
  const switchKind = (kind: Kind) => {
    if (kind === f.kind) return;
    // 换大类时类型 / 平台清零（各大类的类型列表不同；电影没有平台）
    set({ kind, genre: '全部', platform: '全部' });
  };

  const query = useInfiniteQuery({
    queryKey: ['douban-browse', f],
    queryFn: ({ pageParam, signal }) =>
      api.doubanBrowse(
        {
          kind: f.kind,
          genre: f.genre,
          region: f.region,
          year: f.year,
          platform: isTvKind ? f.platform : '',
          score: f.score,
          sort: f.sort,
          start: pageParam,
          count: PAGE_SIZE,
        },
        signal
      ),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.hasMore ? last.start + PAGE_SIZE : undefined),
    // 看完一集再回来（可能隔了一两个小时），已经翻过的页还在，位置也能恢复
    staleTime: 60 * 60_000,
    gcTime: 3 * 60 * 60_000,
  });

  // 跨页去重：豆瓣翻页期间榜单可能轻微变动，同一部会在相邻两页各出现一次
  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: DoubanItem[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const it of page.items) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        out.push(it);
      }
    }
    return out;
  }, [query.data]);
  const total = query.data?.pages[0]?.total ?? 0;

  // 无限滚动：哨兵距视口底部 1500px 内就预取下一页（遥控器一格一格往下按也不会等加载）
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasNextPage || isFetchingNextPage) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void fetchNextPage();
      },
      { rootMargin: '0px 0px 1500px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, items.length]);

  return (
    <section aria-label="影视筛选">
      <div className="space-y-2 mb-5">
        <FilterRow label="分类">
          {KINDS.map((k) => (
            <ChipButton key={k.id} active={f.kind === k.id} onClick={() => switchKind(k.id)}>
              {k.label}
            </ChipButton>
          ))}
        </FilterRow>
        <FilterRow label="类型">
          {GENRES[f.kind].map((g) => (
            <ChipButton key={g} active={f.genre === g} onClick={() => set({ genre: g })}>
              {g}
            </ChipButton>
          ))}
        </FilterRow>
        <FilterRow label="地区">
          {REGIONS.map((r) => (
            <ChipButton key={r} active={f.region === r} onClick={() => set({ region: r })}>
              {r}
            </ChipButton>
          ))}
        </FilterRow>
        <FilterRow label="年代">
          {years.map((y) => (
            <ChipButton key={y} active={f.year === y} onClick={() => set({ year: y })}>
              {y}
            </ChipButton>
          ))}
        </FilterRow>
        {isTvKind && (
          <FilterRow label="平台">
            {PLATFORMS.map((p) => (
              <ChipButton key={p} active={f.platform === p} onClick={() => set({ platform: p })}>
                {p}
              </ChipButton>
            ))}
          </FilterRow>
        )}
        <FilterRow label="排序">
          {SORTS.map((s) => (
            <ChipButton key={s.id} active={f.sort === s.id} onClick={() => set({ sort: s.id })}>
              {s.label}
            </ChipButton>
          ))}
          <span className="w-px self-stretch bg-line mx-1" aria-hidden />
          {SCORES.map((s) => (
            <ChipButton key={s.v} active={f.score === s.v} onClick={() => set({ score: s.v })}>
              {s.label}
            </ChipButton>
          ))}
        </FilterRow>
      </div>

      {query.isError && items.length === 0 ? (
        <div className="text-center py-10">
          <p className="text-sm text-faint mb-3">豆瓣暂时没有响应</p>
          <button className="btn-ghost btn-sm" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : items.length === 0 ? (
        <p className="text-center text-sm text-faint py-10">这个组合下没有影片，换个筛选条件试试</p>
      ) : (
        <>
          <p className="text-xs text-faint mb-2">
            共约 {total} 部 · 已显示 {items.length} 部 · 往下翻自动加载
          </p>
          <div className={GRID}>
            {items.map((item) => (
              <DoubanCard key={item.id} id={item.id} item={item} onClick={() => onPick(item.title, item.id)} />
            ))}
          </div>
          <div ref={sentinelRef} className="h-px" aria-hidden />
          <div className="py-6 text-center text-xs text-faint">
            {isFetchingNextPage ? (
              '正在加载更多…'
            ) : query.isFetchNextPageError ? (
              <button className="btn-ghost btn-sm" onClick={() => void fetchNextPage()}>
                加载失败，按 OK 重试
              </button>
            ) : hasNextPage ? (
              ''
            ) : (
              '到底了'
            )}
          </div>
        </>
      )}
    </section>
  );
}

function FilterRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <span className="shrink-0 w-10 pt-1 text-sm text-faint">{label}</span>
      <div className="flex flex-wrap items-center gap-1.5">{children}</div>
    </div>
  );
}

/** Bangumi 每日放送：星期筛选，一次拉全量无分页 */
function BangumiView({ onPick }: { onPick: (title: string, id?: string) => void }) {
  const [weekday, setWeekday] = useState<number | 'all'>('all');

  const query = useQuery({
    queryKey: ['bangumi-calendar'],
    queryFn: ({ signal }) => api.bangumiCalendar(signal),
  });

  let items: DoubanItem[] = [];
  if (query.data) {
    items = weekday === 'all'
      ? query.data.days.flatMap((d) => d.items)
      : (query.data.days.find((d) => d.weekday === weekday)?.items ?? []);
  }

  return (
    <section aria-label="新番放送推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        <ChipButton active={weekday === 'all'} onClick={() => setWeekday('all')}>
          全部
        </ChipButton>
        {WEEKDAYS.map((name, i) => (
          <ChipButton key={name} active={weekday === i + 1} onClick={() => setWeekday(i + 1)}>
            {name}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className={GRID}>
          {items.map((item) => (
            <DoubanCard key={item.id} id={item.id} item={item} onClick={() => onPick(item.title, item.id)} />
          ))}
        </div>
      )}
    </section>
  );
}

const HOT_LISTS = [
  { id: 'douban_movie_weekly', label: '电影周榜' },
  { id: 'douban_tv_chinese', label: '国产剧周榜' },
  { id: 'douban_tv_global', label: '海外剧周榜' },
  { id: 'douban_show_chinese', label: '国内综艺' },
  { id: 'douban_show_global', label: '海外综艺' },
  { id: 'baidu_teleplay', label: '百度热播剧' },
];

/** 影视热榜（60s API）：豆瓣五个周榜 + 百度热播剧，chips 切换 */
function HotListView({ onPick }: { onPick: (title: string, id?: string) => void }) {
  const [listId, setListId] = useState(HOT_LISTS[0].id);

  const query = useQuery({
    queryKey: ['hot-list', listId],
    queryFn: ({ signal }) => api.hotList(listId, signal),
  });

  const items = query.data?.items ?? [];

  return (
    <section aria-label="影视榜单推荐">
      <div className="flex flex-wrap gap-1.5 mb-4">
        {HOT_LISTS.map((l) => (
          <ChipButton key={l.id} active={listId === l.id} onClick={() => setListId(l.id)}>
            {l.label}
          </ChipButton>
        ))}
      </div>

      {query.isError ? (
        <p className="text-center text-sm text-faint py-8">推荐内容加载失败，可稍后重试或在设置中关闭</p>
      ) : query.isLoading ? (
        <GridSkeleton />
      ) : (
        <div className={GRID}>
          {items.map((item) => (
            <DoubanCard key={item.id} id={item.id} item={item} onClick={() => onPick(item.title, item.id)} />
          ))}
        </div>
      )}
    </section>
  );
}

function GridSkeleton() {
  return (
    <div className={GRID}>
      {Array.from({ length: 12 }).map((_, i) => (
        <div key={i}>
          <div className="aspect-[2/3] rounded-lg bg-chip animate-pulse" />
          <div className="h-3 mt-2 rounded bg-chip animate-pulse" />
        </div>
      ))}
    </div>
  );
}

function ChipButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      className={cn(
        'px-3 py-1 rounded-full text-sm transition-colors',
        active ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:text-content hover:bg-hover'
      )}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}
