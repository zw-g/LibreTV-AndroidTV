'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { buildWatchUrl, cn } from '@/lib/utils';
import type { AdultItem } from '@/lib/types';
import { SmartImage } from './smart-image';
import { readAdultUnlock, writeAdultUnlock, ADULT_UNLOCK_MS } from './adult-gate';

/**
 * 18+ 专区（类似爱壹帆的成人频道）：内容来自成人采集站自己的分类 / 最新列表（豆瓣没有这类内容）。
 *
 * - 设置里打开「18+ 专区」后首页才有入口；每次进来都要输访问密码，解锁 30 分钟，退出即锁；
 * - 只走本页：不进首页搜索、不进观看历史、不写搜索记录；
 * - 点了直接播（和首页一样自动挑线路，同一部片在几个成人站都有时会一起测）。
 */

const GRID = 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3';

/** 返回本页时恢复：分类、滚动位置、焦点在哪张卡片 */
let lastCat = 'latest';
let returnTo: { y: number; key: string } | null = null;

export function AdultZone() {
  const enabled = useAppStore((s) => s.adultZone);
  const [unlocked, setUnlocked] = useState<boolean | null>(null);
  useEffect(() => setUnlocked(readAdultUnlock()), []);

  if (!enabled) {
    return (
      <Center>
        <p className="text-lg text-content">18+ 专区没有打开</p>
        <p className="mt-2 text-sm text-faint">设置 → 首页与内容过滤 → 打开「18+ 专区」</p>
      </Center>
    );
  }
  if (unlocked === null) return null;
  if (!unlocked) return <AdultLock onUnlocked={() => setUnlocked(true)} />;
  return <AdultBrowse />;
}

function Center({ children }: { children: React.ReactNode }) {
  return <div className="flex min-h-[60vh] flex-col items-center justify-center px-4 text-center">{children}</div>;
}

// —— 密码 ——

const PIN_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '删除', '0', '确定'];

function AdultLock({ onUnlocked }: { onUnlocked: () => void }) {
  const router = useRouter();
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const firstRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  const submit = useCallback(async () => {
    if (!pin || busy) return;
    setBusy(true);
    setError('');
    try {
      const ok = await api.adultUnlock(pin);
      if (ok) {
        writeAdultUnlock();
        onUnlocked();
      } else {
        setError('密码不对');
        setPin('');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '验证失败');
    } finally {
      setBusy(false);
    }
  }, [pin, busy, onUnlocked]);

  const press = (k: string) => {
    if (k === '删除') setPin((p) => p.slice(0, -1));
    else if (k === '确定') void submit();
    else setPin((p) => (p + k).slice(0, 32));
  };

  return (
    <Center>
      <div className="w-full max-w-sm" data-adult-lock="">
        <p className="text-2xl font-semibold text-content">🔞 18+ 专区</p>
        <p className="mt-2 text-sm text-faint">输入访问密码（和登录 LibreTV 的密码一样）</p>
        <div className="mt-5 flex h-14 items-center justify-center rounded-xl border border-line bg-chip text-3xl tracking-[0.5em] text-content" data-pin={pin.length}>
          {pin ? '•'.repeat(pin.length) : <span className="text-base tracking-normal text-faint">按数字键输入</span>}
        </div>
        <div className="mt-4 grid grid-cols-3 gap-2">
          {PIN_KEYS.map((k, i) => (
            <button
              key={k}
              ref={i === 0 ? firstRef : undefined}
              type="button"
              data-pin-key={k}
              disabled={busy}
              className={cn(
                'h-14 rounded-xl text-xl font-semibold',
                k === '确定' ? 'bg-accent text-white hover:bg-accent-hover' : 'bg-chip text-content hover:bg-hover'
              )}
              onClick={() => press(k)}
            >
              {/* 零宽空格：电视层会把文字是纯数字的按钮当成剧集按钮自动抢焦点 */}
              <span className="hidden">{'\u200B'}</span>
              {k}
            </button>
          ))}
        </div>
        <p className="mt-3 h-5 text-sm text-danger" role="alert">
          {error}
        </p>
        <button type="button" className="btn-ghost btn-sm mt-2" onClick={() => router.push('/')}>
          返回首页
        </button>
      </div>
    </Center>
  );
}

// —— 浏览 ——

function AdultBrowse() {
  const router = useRouter();
  const [cat, setCat] = useState(lastCat);
  useEffect(() => {
    lastCat = cat;
  }, [cat]);

  // 解锁到期（看了 30 分钟以上）：回到密码页
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const t = setInterval(() => {
      if (!readAdultUnlock()) setExpired(true);
    }, 30_000);
    return () => clearInterval(t);
  }, []);

  const cats = useQuery({
    queryKey: ['adult-cats'],
    queryFn: ({ signal }) => api.adultCategories(signal),
    staleTime: 30 * 60_000,
  });

  const query = useInfiniteQuery({
    queryKey: ['adult-browse', cat],
    queryFn: ({ pageParam, signal }) => api.adultBrowse(cat, pageParam, signal),
    initialPageParam: 1,
    getNextPageParam: (last) => (last.hasMore && last.page < 50 ? last.page + 1 : undefined),
    staleTime: 10 * 60_000,
    gcTime: 60 * 60_000,
  });

  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: AdultItem[] = [];
    for (const page of query.data?.pages ?? []) {
      for (const it of page.items) {
        const k = `${it.sourceKey}_${it.vodId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(it);
      }
    }
    return out;
  }, [query.data]);

  // 往下翻到底前自动加载下一页
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasNextPage || isFetchingNextPage || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && void fetchNextPage(), {
      rootMargin: '0px 0px 1500px 0px',
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, items.length]);

  // 从播放页回来：滚回原位置、焦点回到点过的那张
  useEffect(() => {
    const r = returnTo;
    if (!r || items.length === 0) return;
    returnTo = null;
    window.scrollTo({ top: r.y, behavior: 'instant' as ScrollBehavior });
    document.querySelector<HTMLElement>(`[data-adult-key="${CSS.escape(r.key)}"]`)?.focus({ preventScroll: true });
  }, [items.length]);

  const play = (it: AdultItem) => {
    returnTo = { y: window.scrollY, key: `${it.sourceKey}_${it.vodId}` };
    router.push(
      buildWatchUrl({ sourceKey: it.sourceKey, vodId: it.vodId, index: 0, title: it.title, sourceUrl: it.sourceUrl }) +
        '&auto=1&adult=1'
    );
  };

  if (expired) {
    return (
      <Center>
        <p className="text-lg text-content">18+ 专区已自动上锁</p>
        <button type="button" className="btn-ghost btn-sm mt-4" onClick={() => location.reload()}>
          重新输入密码
        </button>
      </Center>
    );
  }

  const failedAll = query.data?.pages[0] && query.data.pages[0].sources > 0 && query.data.pages[0].failed === query.data.pages[0].sources;

  return (
    <section aria-label="18+ 专区" data-adult-zone="">
      <div className="mb-4 flex items-center gap-3">
        <h1 className="text-xl font-semibold text-content">🔞 18+ 专区</h1>
        <span className="text-xs text-faint">不进观看历史 · {Math.round(ADULT_UNLOCK_MS / 60_000)} 分钟后自动上锁</span>
      </div>
      <div className="mb-5 flex flex-wrap gap-1.5">
        {(cats.data ?? [{ id: 'latest', label: '最新' }]).map((c) => (
          <button
            key={c.id}
            type="button"
            data-adult-cat={c.id}
            className={cn(
              'rounded-full px-3 py-1 text-sm transition-colors',
              cat === c.id ? 'bg-accent text-on-accent' : 'bg-chip text-muted hover:bg-hover hover:text-content'
            )}
            aria-pressed={cat === c.id}
            onClick={() => setCat(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>

      {query.isLoading ? (
        <div className={GRID}>
          {Array.from({ length: 12 }).map((_, i) => (
            <div key={i} className="aspect-video animate-pulse rounded-lg bg-chip" />
          ))}
        </div>
      ) : query.isError || failedAll ? (
        <div className="py-10 text-center">
          <p className="mb-3 text-sm text-faint">这一类暂时加载不出来</p>
          <button className="btn-ghost btn-sm" onClick={() => void query.refetch()}>
            重试
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="py-10 text-center text-sm text-faint">这一类暂时没有内容，换个分类看看</p>
      ) : (
        <>
          <div className={GRID}>
            {items.map((it) => (
              <AdultCard key={`${it.sourceKey}_${it.vodId}`} item={it} onClick={() => play(it)} />
            ))}
          </div>
          <div ref={sentinelRef} className="h-px" aria-hidden />
          <div className="py-6 text-center text-xs text-faint">
            {isFetchingNextPage ? '正在加载更多…' : hasNextPage ? '' : '到底了'}
          </div>
        </>
      )}
    </section>
  );
}

function AdultCard({ item, onClick }: { item: AdultItem; onClick: () => void }) {
  const [failed, setFailed] = useState(!item.coverOk || !item.pic);
  return (
    <div
      role="button"
      tabIndex={0}
      data-adult-key={`${item.sourceKey}_${item.vodId}`}
      className="card cursor-pointer hover:scale-[1.03] hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
    >
      <div className="relative aspect-video bg-chip">
        {!failed ? (
          <SmartImage url={item.pic} mode="direct" customProxy="" alt="" className="h-full w-full object-cover" onExhausted={() => setFailed(true)} />
        ) : (
          <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-pink-900/40 to-chip text-3xl">🔞</div>
        )}
        {item.remarks && (
          <span className="tag absolute bottom-1.5 left-1.5 max-w-[90%] truncate bg-black/70 text-white/90">{item.remarks}</span>
        )}
      </div>
      <div className="p-2">
        <div className="line-clamp-2 text-sm text-content" title={item.title}>
          {item.title}
        </div>
        <div className="mt-0.5 truncate text-xs text-faint">{item.typeName}</div>
      </div>
    </div>
  );
}
