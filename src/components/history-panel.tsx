'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import Link from 'next/link';
import { Drawer } from './drawer';
import { ConfirmDialog } from './confirm-dialog';
import { EmptyState, LoadingState } from './states';
import { Icon } from './icon';
import { SmartImage } from './smart-image';
import {
  db,
  clearAllHistory,
  removeHistory,
  upsertHistory,
  MAX_HISTORY,
  type HistoryEntry,
} from '@/lib/db';
import { buildWatchUrl, cn, formatRelativeTime, formatTime } from '@/lib/utils';
import { useToast } from './toast';
import { resolveSource, useAppStore } from '@/lib/store';
import { syncEnabled } from '@/lib/sync-queue';
import { undoTickets } from '@/lib/undo-tickets';

/**
 * 观看历史面板（IndexedDB 实时查询）。
 * 与旧版的区别：播放前按需重新拉取剧集详情，不再依赖历史记录里冗余存储的全集 URL。
 * 破坏性操作分级：清空全部走确认弹窗，删除单条支持撤销。
 */

/** 未搜索时列表默认展示的条数（DB 实存 MAX_HISTORY 条，其余靠搜索查阅） */
const VISIBLE_LIMIT = 50;
/** 删掉一条后「撤销」留多久（和提示条一样长） */
const UNDO_MS = 6000;

/** 电视壳（WebView 的 UA 带 LibreTV-TV；外壳注入 tv.js 后 <html> 还有 tv 类） */
const onTv = () => typeof window !== 'undefined' && (/LibreTV-TV/.test(navigator.userAgent) || document.documentElement.classList.contains('tv'));

/** 刚删掉的一条：列表里它原来的位置换成「已删除 · 撤销」（电视遥控器能直接按到，提示条在抽屉外面按不到） */
interface Undo {
  item: HistoryEntry;
  seq: number;
}

export function HistoryPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 全量读取（上限即 DB 淘汰上限）：默认只渲染最近若干条，搜索时覆盖更早的记录
  const history = useLiveQuery(
    () => db.history.orderBy('timestamp').reverse().limit(MAX_HISTORY).toArray(),
    [open]
  );
  const { toast } = useToast();
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState('');
  const [undo, setUndo] = useState<Undo | null>(null);
  /** 恢复之后把焦点放回这一条 */
  const [focusId, setFocusId] = useState<string | null>(null);
  /** 删掉的每一条各有一张撤销票：提示条和列表里的「撤销」按到哪个都只恢复一次，连删几条时各自都能撤销 */
  const tickets = useRef(undoTickets());
  const listRef = useRef<HTMLUListElement>(null);

  const restore = useCallback(
    (u: Undo) => {
      if (!tickets.current.redeem(u.seq)) return;
      setUndo((cur) => (cur?.seq === u.seq ? null : cur));
      const item = u.item;
      void upsertHistory({
        sourceKey: item.sourceKey,
        sourceUrl: item.sourceUrl,
        vodId: item.vodId,
        title: item.title,
        pic: item.pic,
        episodeIndex: item.episodeIndex,
        totalEpisodes: item.totalEpisodes,
        playbackPosition: item.playbackPosition,
        duration: item.duration,
        timestamp: item.timestamp,
        // 上过服务端的照样在各设备恢复；这台留着的只恢复这台的
        synced: item.synced,
      }).then(() => {
        setFocusId(item.id);
        toast('已恢复', 'success');
      });
    },
    [toast]
  );

  const onRemoved = useCallback(
    (item: HistoryEntry) => {
      const u: Undo = { item, seq: tickets.current.issue() };
      setUndo(u);
      // 轻操作：给撤销窗口，恢复时写回原记录。电视上不弹提示条：它盖住抽屉的标题，上面的「撤销」遥控器也按不到
      // （列表里原地的「已删除 · 撤销」就是遥控器的路）
      if (!onTv()) toast('已删除该记录', 'info', { duration: UNDO_MS, action: { label: '撤销', onClick: () => restore(u) } });
    },
    [toast, restore]
  );

  // 撤销窗口到点：「已删除」这一行消失；焦点在它上面时交给同一位置的下一条（遥控器不会失去焦点）
  useEffect(() => {
    if (!undo) return;
    const t = setTimeout(() => {
      const list = listRef.current;
      const btn = list?.querySelector<HTMLElement>('[data-undo-row] button');
      const hadFocus = !!btn && document.activeElement === btn;
      const at = hadFocus && list ? [...list.children].findIndex((li) => li.hasAttribute('data-undo-row')) : -1;
      setUndo((cur) => (cur?.seq === undo.seq ? null : cur));
      if (hadFocus && list) {
        requestAnimationFrame(() => {
          const links = list.querySelectorAll<HTMLElement>(':scope > li > a');
          const next = links[Math.min(at, links.length - 1)] ?? links[links.length - 1];
          // 列表空了：交给抽屉里的第一个按钮（关闭），焦点不跑到抽屉外面
          (next ?? list.closest('[role=dialog]')?.querySelector<HTMLElement>('button, input'))?.focus();
        });
      }
    }, UNDO_MS);
    return () => clearTimeout(t);
  }, [undo]);

  // 关闭面板：撤销窗口一起收起
  useEffect(() => {
    if (!open) setUndo(null);
  }, [open]);

  // 关闭后重置搜索词：下次打开回到完整列表，不残留上次的过滤状态
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const all = history ?? [];
    if (!keyword) return all.slice(0, VISIBLE_LIMIT);
    return all.filter((h) => h.title.toLowerCase().includes(keyword));
  }, [history, keyword]);

  const total = history?.length ?? 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="观看历史"
      width="max-w-lg"
      // 搜索框放在固定副标题栏：历史较长时滚动列表仍可随时改关键字
      subheader={
        total > 0 ? (
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Icon
                name="search"
                className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-faint pointer-events-none"
              />
              <input
                type="text"
                className="w-full h-9 pl-8 pr-8 rounded-lg border border-line bg-chip text-sm text-content placeholder:text-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                placeholder="搜索观看历史..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="搜索观看历史"
              />
              {query && (
                <button
                  type="button"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                  onClick={() => setQuery('')}
                  aria-label="清空搜索"
                >
                  <Icon name="close" className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <button
              className="shrink-0 px-2 py-1.5 rounded-md text-xs text-faint hover:text-danger hover:bg-hover transition-colors"
              onClick={() => setConfirmClear(true)}
            >
              清空历史
            </button>
          </div>
        ) : undefined
      }
    >
      {!history ? (
        <LoadingState />
      ) : total === 0 && !undo ? (
        <EmptyState variant="plain" title="暂无观看记录" />
      ) : visible.length === 0 && !undo ? (
        <EmptyState variant="plain" title={`没有匹配「${query.trim()}」的观看记录`} />
      ) : (
        <>
          {!keyword && total > VISIBLE_LIMIT && (
            <p className="text-xs text-faint mb-2">
              共 {total} 条记录，仅显示最近 {VISIBLE_LIMIT} 条，可用上方搜索查找更早的记录
            </p>
          )}
          <ul className="space-y-2" ref={listRef}>
            {withUndo(visible, undo).map((x) =>
              'undo' in x ? (
                <UndoRow key={`undo-${x.undo.seq}`} title={x.undo.item.title} onUndo={() => restore(x.undo)} />
              ) : (
                <HistoryItem
                  key={`${x.sourceKey}_${x.vodId}`}
                  item={x}
                  onRemoved={onRemoved}
                  focusLink={focusId === x.id}
                  onFocused={() => setFocusId(null)}
                />
              )
            )}
          </ul>
        </>
      )}

      {/* 重操作：清空不可撤销，先确认并说明数量 */}
      <ConfirmDialog
        open={confirmClear}
        danger
        title="清空全部观看历史？"
        message={
          history
            ? `将删除 ${history.length} 条观看记录${
                syncEnabled() === true ? '，其他电视和电脑上也会一起清空' : ''
              }，此操作不可撤销。`
            : undefined
        }
        confirmLabel="清空"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          void clearAllHistory().then(() => toast('观看历史已清空', 'success'));
          setConfirmClear(false);
        }}
      />
    </Drawer>
  );
}

/** 列表里插上「已删除 · 撤销」那一行：放在删掉的那条原来的位置（按时间排的） */
function withUndo(list: HistoryEntry[], undo: Undo | null): Array<HistoryEntry | { undo: Undo }> {
  if (!undo) return list;
  const out: Array<HistoryEntry | { undo: Undo }> = list.filter((h) => h.id !== undo.item.id);
  const at = out.findIndex((h) => 'timestamp' in h && h.timestamp < undo.item.timestamp);
  out.splice(at < 0 ? out.length : at, 0, { undo });
  return out;
}

function UndoRow({ title, onUndo }: { title: string; onUndo: () => void }) {
  return (
    <li data-undo-row className="flex items-center gap-3 rounded-lg p-3 bg-chip text-sm text-faint">
      <span className="min-w-0 flex-1 truncate">已删除「{title}」</span>
      <button
        type="button"
        autoFocus
        className="shrink-0 px-3 py-1.5 rounded-md bg-accent text-white font-medium hover:opacity-90 focus:outline-none focus:ring-2 focus:ring-accent/60"
        onClick={onUndo}
      >
        撤销
      </button>
    </li>
  );
}

function HistoryItem({
  item,
  onRemoved,
  focusLink,
  onFocused,
}: {
  item: HistoryEntry;
  onRemoved: (item: HistoryEntry) => void;
  focusLink: boolean;
  onFocused: () => void;
}) {
  // 精确订阅：整份 useAppStore() 会让每条历史在任意 store 变化（搜索健康度、测活写回等）时重渲染
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const [imgFailed, setImgFailed] = useState(false);
  // 这台设备没有这条记录的源（共享过来的、别的设备上的源）：按记录里的源地址打开
  const source = resolveSource({ customAPIs, envSources }, item.sourceKey, { url: item.sourceUrl });
  const linkRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (!focusLink) return;
    linkRef.current?.focus();
    onFocused();
  }, [focusLink, onFocused]);

  const hasPercent =
    item.playbackPosition > 10 && item.duration > 0 && item.playbackPosition < item.duration * 0.95;
  const percent = hasPercent ? Math.round((item.playbackPosition / item.duration) * 100) : 0;

  const href = buildWatchUrl({
    sourceKey: item.sourceKey,
    vodId: item.vodId,
    index: item.episodeIndex,
    title: item.title,
    sourceUrl: source?.url,
    detail: source?.detail,
  });

  const remove = () => {
    void removeHistory(item.sourceKey, item.vodId).then(() => onRemoved(item));
  };

  return (
    <li className="relative group">
      <Link
        ref={linkRef}
        href={href}
        onClick={() => {
          // 点击即同步一次时间戳，置顶最近观看
          upsertHistory({ ...item, timestamp: Date.now() }).catch(() => {});
        }}
        className="block bg-card hover:bg-hover rounded-lg p-3 pr-10 transition-colors"
      >
        <div className="flex items-center gap-3">
          {item.pic && !imgFailed ? (
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt=""
              className="w-10 h-14 object-cover rounded bg-chip"
              onExhausted={() => setImgFailed(true)}
            />
          ) : (
            <div className="w-10 h-14 rounded bg-chip flex items-center justify-center shrink-0">
              <svg className="w-4 h-4 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 4v16m10-16v16M7 8h10M7 12h10" />
              </svg>
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-content truncate">{item.title}</div>
            <div className="text-xs text-faint mt-0.5 flex items-center gap-1.5 flex-wrap">
              {item.totalEpisodes > 0 && <span>第 {item.episodeIndex + 1}/{item.totalEpisodes} 集</span>}
              {hasPercent && <span>· {formatTime(item.playbackPosition)}</span>}
              <span>· {formatRelativeTime(item.timestamp)}</span>
            </div>
            {hasPercent && (
              <div className="mt-1.5 h-1 bg-hover rounded-full overflow-hidden">
                <div className="h-full bg-accent" style={{ width: `${percent}%` }} />
              </div>
            )}
          </div>
        </div>
      </Link>
      <button
        className={cn(
          'absolute right-2 top-2 p-2 rounded-full text-faint hover:text-danger',
          // 电视上一直显示：遥控器只能走到看得见的按钮（透明的走不到，单条删除就按不到了）
          'opacity-0 group-hover:opacity-100 focus:opacity-100 [.tv_&]:opacity-100 transition-opacity'
        )}
        aria-label="删除记录"
        title="删除记录（可在提示中撤销）"
        onClick={remove}
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </li>
  );
}
