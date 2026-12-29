'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
// 电视播放页（遥控器专用：常驻全屏 + 抢线），只在电视壳里加载
const TvWatch = dynamic(() => import('@/components/tv-watch').then((m) => m.TvWatch), {
  ssr: false,
  loading: () => <div className="fixed inset-0 bg-black" />,
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { enqueueDownload } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { resolveSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import {
  clearProgress,
  progressKeyOf,
  saveProgress,
  updateHistoryProgress,
  upsertHistory,
  db,
} from '@/lib/db';
import { normalizeTitle } from '@/lib/cms-parser';
import { requestSyncFlush, syncEnabled } from '@/lib/sync-queue';
import { clearTitleProgress, progressStaysLocal, readTitleProgress, writeTitleProgress } from '@/lib/title-progress';
import type { SourceConfig } from '@/lib/types';
import { cn } from '@/lib/utils';

/**
 * 播放页（唯一入口，替代旧版 watch.html → player.html 跳转链）。
 * 状态全部由 URL 驱动：/watch?source=xx&id=..&index=..&title=..
 * 集数列表由服务端详情接口获取；进度与历史走 IndexedDB。
 */
export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { verified } = useAuth();
  // 同步判断（不用 effect）：电视上第一帧就不画桌面版播放器，免得白白起播一次
  const [isTv] = useState(detectTv);
  // 电视：线路是自动挑的，只给真正播起来的那条线路记观看记录（源:影片:集）
  const [tvPlayingKey, setTvPlayingKey] = useState('');

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;
  /** 从 18+ 专区点进来的：不写观看历史，换线路只在成人源里找 */
  const adultMode = searchParams.get('adult') === '1';

  const [reversed, setReversed] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);

  const source = resolveSource(store, sourceKey, {
    url: searchParams.get('sourceUrl') || undefined,
    detail: searchParams.get('detail') || undefined,
  });
  // 续播进度只记在本机：18+，或者这台设备不知道这个源是普通源（已经从片源文件里删掉的、别的设备上才有的）
  const progressLocal = progressStaysLocal(adultMode, source, [...store.envSources, ...store.customAPIs]);

  // 详情查询：无 id（纯直连链接分享）时跳过
  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const videoTitle = titleParam || detailQuery.data?.videoInfo?.title || '未知视频';

  // 当前播放地址：优先取剧集列表中的当前集，其次直连 URL 参数
  const currentUrl = useMemo(() => {
    if (episodes.length > 0) {
      const idx = Math.min(Math.max(indexParam, 0), episodes.length - 1);
      return episodes[idx] || directUrl;
    }
    return directUrl;
  }, [episodes, indexParam, directUrl]);

  const currentIndex = useMemo(() => {
    if (episodes.length > 0) return Math.min(Math.max(indexParam, 0), episodes.length - 1);
    return indexParam;
  }, [episodes, indexParam]);

  const goEpisode = useCallback(
    (index: number) => {
      const sp = new URLSearchParams(searchParams.toString());
      sp.set('index', String(index));
      sp.set('url', episodes[index] || directUrl);
      sp.delete('position');
      router.replace(`/watch?${sp.toString()}`, { scroll: false });
    },
    [router, searchParams, episodes, directUrl]
  );

  // 进度恢复优先级：URL position 参数 > 共享的按片名进度（开着共享观看历史时：别的设备看到哪接着看）> IndexedDB 记录
  const getRestorePosition = useCallback(async () => {
    const urlPos = parseInt(searchParams.get('position') || '0', 10) || 0;
    if (urlPos > 0) return urlPos;
    if (!vodId) return 0;
    if (syncEnabled() === true) {
      const byTitle = readTitleProgress(videoTitle, currentIndex, { adult: adultMode || !!source?.isAdult });
      if (byTitle > 0) return byTitle;
    }
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return entry?.position ?? 0;
  }, [searchParams, sourceKey, vodId, currentIndex, videoTitle, adultMode, source?.isAdult]);

  // 写入观看历史（进入页面即记录，进度后续增量更新）
  useEffect(() => {
    if (!verified || !sourceKey || !currentUrl || adultMode) return;
    if (isTv && tvPlayingKey !== `${sourceKey}:${vodId}:${currentIndex}`) return;
    const timer = setTimeout(() => {
      const historyId = `${sourceKey}_${vodId || currentUrl}`;
      upsertHistory({
        sourceKey,
        sourceUrl: source?.url,
        vodId: vodId || currentUrl,
        title: videoTitle,
        pic: detailQuery.data?.videoInfo?.cover,
        episodeIndex: currentIndex,
        totalEpisodes: episodes.length,
        playbackPosition: 0,
        duration: 0,
        timestamp: Date.now(),
      })
        .then(() => {
          if (!isTv) return;
          // 电视上同一部片会自动换线路：观看记录按片名只留一条（在播的这条）
          const norm = normalizeTitle(videoTitle);
          return db.history.filter((h) => h.id !== historyId && normalizeTitle(h.title) === norm).delete();
        })
        .catch(() => {});
    }, isTv ? 0 : 2000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [verified, sourceKey, vodId, currentIndex, videoTitle, currentUrl, tvPlayingKey]);

  // 播放中与暂停时的进度落盘逻辑一致，共用同一回调
  const handleProgress = useCallback(
    (position: number, duration: number) => {
      if (vodId) {
        saveProgress(sourceKey, vodId, currentIndex, position, duration).catch(() => {});
        if (!adultMode) updateHistoryProgress(sourceKey, vodId || currentUrl, currentIndex, position, duration).catch(() => {});
        // 按片名记的进度（各设备共用）：电视播放页自己记（它知道在播的是哪条线路）；服务端关了共享时电脑上不记（和以前一样）
        if (!isTv && syncEnabled() !== false) {
          writeTitleProgress(videoTitle, currentIndex, position, duration, {
            adult: progressLocal,
            sourceUrl: source?.url,
          });
        }
      }
    },
    [sourceKey, vodId, currentIndex, currentUrl, adultMode, isTv, videoTitle, progressLocal, source?.url]
  );
  // 暂停：这一刻的进度马上发给其他设备（共享观看历史）
  const handlePause = useCallback(
    (position: number, duration: number) => {
      handleProgress(position, duration);
      requestSyncFlush();
    },
    [handleProgress]
  );
  // 离开播放页：攒着的进度马上发出去（等播放器卸载时记下最后的进度之后）
  useEffect(() => () => void setTimeout(requestSyncFlush, 300), []);

  // 自动连播的 800ms 延迟切集要在卸载时取消，避免离开页面后跳转
  const autoNextTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
  }, []);

  const handleEnded = useCallback(() => {
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    if (vodId) clearTitleProgress(videoTitle, currentIndex, { adult: progressLocal });
    if (store.autoplayNext && currentIndex < episodes.length - 1) {
      autoNextTimer.current = setTimeout(() => goEpisode(currentIndex + 1), 800);
    }
  }, [store.autoplayNext, currentIndex, episodes.length, goEpisode, sourceKey, vodId, videoTitle, progressLocal]);

  // Alt+←/→ 集数切换快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (!e.altKey) return;
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault();
        goEpisode(currentIndex - 1);
      } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
        e.preventDefault();
        goEpisode(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode]);

  // —— 电视播放页的回调 ——
  // 换线路：地址栏跟着当前线路走（观看记录 / 进度 / 选集都记在实际在播的那条上）
  const tvSelectLine = (s: SourceConfig, id: string, i: number) => {
    const sp = new URLSearchParams(searchParams.toString());
    sp.set('source', s.key);
    sp.set('id', id);
    sp.set('index', String(i));
    sp.delete('url');
    sp.delete('position');
    // 内置 / 已添加的源按 key 就能找到；临时源（分享链接带进来的）要把地址一起带上
    if (resolveSource(store, s.key)) {
      sp.delete('sourceUrl');
      sp.delete('detail');
    } else {
      sp.set('sourceUrl', s.url);
      if (s.detail) sp.set('detail', s.detail);
      else sp.delete('detail');
    }
    router.replace(`/watch?${sp.toString()}`, { scroll: false });
  };
  const tvEpisode = (i: number) => {
    const sp = new URLSearchParams(searchParams.toString());
    sp.set('index', String(i));
    if (episodes[i]) sp.set('url', episodes[i]);
    else sp.delete('url');
    sp.delete('position');
    router.replace(`/watch?${sp.toString()}`, { scroll: false });
  };
  const tvEnded = () => {
    if (vodId) clearProgress(sourceKey, vodId, currentIndex).catch(() => {});
    const total = episodes.length;
    if (store.autoplayNext && total > 0 && currentIndex < total - 1) {
      if (autoNextTimer.current) clearTimeout(autoNextTimer.current);
      autoNextTimer.current = setTimeout(() => tvEpisode(currentIndex + 1), 800);
    }
  };
  const tvQuality = (height: number) => {
    if (!sourceKey || !vodId) return;
    useAppStore.getState().setQuality({
      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
    });
  };
  const tvSavedPosition = async () => {
    if (!vodId) return 0;
    const entry = await db.progress.get(progressKeyOf(sourceKey, vodId, currentIndex));
    return entry?.position ?? 0;
  };
  const tvStarted = () => {
    setTvPlayingKey(`${sourceKey}:${vodId}:${currentIndex}`);
  };
  const tvExit = () => {
    if (window.history.length > 1) router.back();
    else router.push('/');
  };

  const orderedEpisodes = reversed ? [...episodes].map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i);

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  if (!source) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">点播源不存在</h1>
          <p className="text-sm text-muted mb-4">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。请在设置中重新添加后重试。
          </p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  // 电视：一进来就是全屏画面，选集 / 换线路都是盖在画面上的面板；多条线路同时测速，自动挑快的
  if (isTv && vodId) {
    const tvTitle = titleParam || detailQuery.data?.videoInfo?.title;
    if (!tvTitle) {
      return (
        <div className="fixed inset-0 flex items-center justify-center bg-black">
          {detailQuery.isError ? <p className="text-lg text-white/70">视频加载失败，按返回键回去换一个</p> : <Spinner size="lg" />}
        </div>
      );
    }
    return (
      <TvWatch
        title={tvTitle}
        entrySource={source}
        entryVodId={vodId}
        index={currentIndex}
        episodes={episodes}
        positionParam={parseInt(searchParams.get('position') || '0', 10) || 0}
        autoPick={searchParams.get('auto') === '1'}
        adultMode={adultMode}
        adFilter={store.adFilter}
        autoplayNext={store.autoplayNext}
        onSelectLine={tvSelectLine}
        onEpisode={tvEpisode}
        onProgress={handleProgress}
        onEnded={tvEnded}
        onQuality={tvQuality}
        getSavedPosition={tvSavedPosition}
        onStarted={tvStarted}
        onExit={tvExit}
      />
    );
  }

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center gap-3">
          <BackButton />
          <HomeButton />
          <div className="min-w-0">
            <h1 className="text-sm font-medium text-content truncate">{videoTitle}</h1>
            <p className="text-xs text-faint">
              {source.name}
              {episodes.length > 0 && ` · 第 ${currentIndex + 1}/${episodes.length} 集`}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              className="btn-ghost btn-sm"
              onClick={() => {
                if (!currentUrl) return;
                enqueueDownload({
                  url: currentUrl,
                  // 多集才带集数后缀；单集影片（含电影）文件名就是纯标题
                  title: `${videoTitle}${episodes.length > 1 ? ` 第${currentIndex + 1}集` : ''}`,
                  format: 'MP4',
                });
                // 「已加入下载队列」由 DownloadManager 在真正入队后提示：
                // 这里先提示的话，用户随后取消保存位置会出现「已加入→已取消」的矛盾
              }}
            >
              下载本集
            </button>
            <button className="btn-ghost btn-sm" onClick={() => setSwitchOpen(true)}>
              切换资源
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-4">
          <div>
            <div className="aspect-video bg-black rounded-lg overflow-hidden">
              {currentUrl ? (
                <PlayerShell
                  url={currentUrl}
                  title={videoTitle}
                  adFilter={store.adFilter}
                  autoplayNext={store.autoplayNext}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined}
                  nextEpisodeKey={currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined}
                  getRestorePosition={getRestorePosition}
                  onTimeUpdate={handleProgress}
                  onPause={handlePause}
                  onEnded={handleEnded}
                  hasPrevEpisode={currentIndex > 0}
                  hasNextEpisode={episodes.length > 0 && currentIndex < episodes.length - 1}
                  onPrevEpisode={() => goEpisode(currentIndex - 1)}
                  onNextEpisode={() => goEpisode(currentIndex + 1)}
                  onQuality={(height) => {
                    // 播放实测是最权威的画质来源，回写后搜索列表里该「源 + 影片」直接显示
                    if (!sourceKey || !vodId) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailQuery.isLoading ? (
                    <Spinner size="lg" />
                  ) : (
                    <p className="text-faint text-sm">
                      {detailQuery.isError ? '视频加载失败，请尝试其他资源' : '无可用播放地址'}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* 操作栏 */}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <button
                className="btn-ghost btn-sm"
                disabled={currentIndex <= 0}
                onClick={() => goEpisode(currentIndex - 1)}
              >
                上一集
              </button>
              <button
                className="btn-ghost btn-sm"
                disabled={episodes.length === 0 || currentIndex >= episodes.length - 1}
                onClick={() => goEpisode(currentIndex + 1)}
              >
                下一集
              </button>
              <label className="flex items-center gap-1.5 text-xs text-muted ml-auto cursor-pointer">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-[#2563eb]"
                  checked={store.autoplayNext}
                  onChange={(e) => store.updateSettings({ autoplayNext: e.target.checked })}
                />
                自动连播
              </label>
            </div>
          </div>

          {/* 剧集侧栏 */}
          <aside className="bg-surface-raised rounded-lg p-3 h-fit">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h2 className="text-sm font-semibold text-content">
                剧集列表{episodes.length > 0 && `（${episodes.length}）`}
              </h2>
              {/* 排列开关紧贴它所作用的列表：放在这里才看得出它管的是这一栏的顺序 */}
              {episodes.length > 1 && (
                <button
                  className="btn-ghost btn-sm shrink-0"
                  onClick={() => setReversed((v) => !v)}
                  aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                  title="调整剧集列表的排列顺序"
                >
                  <Icon
                    name="arrowDown"
                    className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                  />
                  {reversed ? '正序排列' : '倒序排列'}
                </button>
              )}
            </div>
            {episodes.length === 0 ? (
              detailQuery.isLoading ? (
                <LoadingState />
              ) : (
                <EmptyState variant="plain" title={detailQuery.isError ? '获取剧集失败' : '暂无剧集信息'} />
              )
            ) : (
              <div className="grid grid-cols-5 lg:grid-cols-4 gap-1.5 max-h-[65vh] overflow-y-auto scrollbar-thin pr-1">
                {orderedEpisodes.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    index={realIndex}
                    active={realIndex === currentIndex}
                    onClick={() => goEpisode(realIndex)}
                  />
                ))}
              </div>
            )}
            <p className="hidden md:block text-[10px] text-faint mt-3 leading-relaxed">
              快捷键：空格 播放/暂停 · ←/→ 快退/快进 5s · ↑/↓ 音量 · F 全屏 · Alt+←/→ 切换集数
            </p>
          </aside>
        </div>
      </main>

      {switchOpen && (
        <SwitchSourceModal
          currentTitle={videoTitle}
          currentSourceKey={sourceKey}
          currentVodId={vodId}
          currentIndex={currentIndex}
          onClose={() => setSwitchOpen(false)}
        />
      )}
    </div>
  );
}

/** 电视壳（WebView 的 UA 带 LibreTV-TV；外壳注入 tv.js 后 <html> 还有 tv 类） */
function detectTv(): boolean {
  if (typeof window === 'undefined') return false;
  return /LibreTV-TV/.test(navigator.userAgent) || document.documentElement.classList.contains('tv');
}

/** 集数按钮：激活时自动滚动进可视区（长剧列表） */
function EpisodeButton({ index, active, onClick }: { index: number; active: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <button
      ref={ref}
      className={cn('btn btn-sm !px-1', active ? 'episode-active' : 'btn-ghost')}
      onClick={onClick}
    >
      {index + 1}
    </button>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

/** 首页按钮：直达首页，避免从外链进入时逐级 back */
function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" className="w-5 h-5" />
    </Link>
  );
}
