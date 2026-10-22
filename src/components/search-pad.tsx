'use client';

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { db } from '@/lib/db';
import { cn } from '@/lib/utils';
import { useFocusTrap } from './use-focus-trap';
import { Icon } from './icon';

/** 电视外壳（LibreTV TV app）会在 UA 末尾加上 LibreTV-TV，并给 <html> 加 tv 类 */
export function useIsTv() {
  const [tv, setTv] = useState(false);
  useEffect(() => {
    setTv(/LibreTV-TV/.test(navigator.userAgent) || document.documentElement.classList.contains('tv'));
  }, []);
  return tv;
}

type Mode = 'py' | 'en';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const DIGITS = '1234567890'.split('');

const HINT: Record<Mode, string> = {
  py: '拼音首字母或全拼，如 QYN / QINGYUNIAN = 庆余年',
  en: '英文片名，如 BREAKING BAD = 绝命毒师',
};

/**
 * 遥控器搜索键盘（KTV 点歌式）：方向键选字母，OK 输入，右侧实时联想片名，
 * 选中片名后照常走 LibreTV 的聚合搜索。电视上打不了中文，靠拼音首字母 / 英文找片。
 */
export function SearchPad({ onClose, onSearch }: { onClose: () => void; onSearch: (title: string) => void }) {
  const [mode, setMode] = useState<Mode>('py');
  const [text, setText] = useState('');
  const [debounced, setDebounced] = useState('');
  const panelRef = useRef<HTMLDivElement>(null);
  const firstKeyRef = useRef<HTMLButtonElement>(null);

  useFocusTrap(true, panelRef);
  // 打开时焦点落在 A 键上（useFocusTrap 默认落在第一个按钮）
  useEffect(() => {
    firstKeyRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // 键盘最右一列按 → ：直接跳到第一条联想（不按空间位置落到中间某条）。
  // window 捕获阶段早于电视层（document 捕获）的方向键处理，拦下后它就不会再移动焦点
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'ArrowRight') return;
      const a = document.activeElement as HTMLElement | null;
      if (!a || a.dataset.edge !== 'r' || !panelRef.current?.contains(a)) return;
      const first = panelRef.current.querySelector<HTMLElement>('[data-suggest]');
      if (!first) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      first.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  useEffect(() => {
    // 遥控器一下一个字母：停顿 300ms 再联想，英文至少 2 个字母（单字母结果太杂，也省得被豆瓣限流）
    const t = setTimeout(() => {
      const v = text.trim();
      setDebounced(mode === 'en' && v.length < 2 ? '' : v);
    }, 300);
    return () => clearTimeout(t);
  }, [text, mode]);

  const suggest = useQuery({
    queryKey: ['suggest', mode, debounced.toLowerCase()],
    queryFn: ({ signal }) => api.suggest(debounced, mode, signal),
    enabled: debounced.length > 0,
    staleTime: 10 * 60_000,
  });

  const history = useQuery({
    queryKey: ['searchHistory'],
    queryFn: () => db.searchHistory.orderBy('timestamp').reverse().limit(10).toArray(),
  });

  const type = (ch: string) => setText((t) => (t + ch).slice(0, 30));
  const items = debounced ? (suggest.data?.items ?? []) : [];
  const recent = (history.data ?? []).map((h) => h.text);

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/85 px-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="搜索影片"
        tabIndex={-1}
        className="w-full max-w-6xl rounded-2xl border border-line bg-surface-raised p-5 shadow-2xl outline-none"
      >
        <div className="flex items-center gap-3 mb-4">
          <div className="flex-1 min-w-0 h-14 px-4 flex items-center rounded-xl border border-accent/60 bg-chip">
            {text ? (
              <span className="text-2xl font-medium tracking-[0.2em] text-content truncate">{text.toUpperCase()}</span>
            ) : (
              <span className="text-base text-faint truncate">{HINT[mode]}</span>
            )}
            <span className="ml-0.5 w-0.5 h-7 bg-accent animate-pulse" aria-hidden />
          </div>
          <div className="flex bg-chip rounded-xl p-1 shrink-0" role="group" aria-label="输入方式">
            {(['py', 'en'] as Mode[]).map((m) => (
              <button
                key={m}
                className={cn(
                  'px-4 h-11 rounded-lg text-base transition-colors',
                  mode === m ? 'bg-accent text-on-accent' : 'text-muted hover:text-content'
                )}
                aria-pressed={mode === m}
                onClick={() => setMode(m)}
              >
                {m === 'py' ? '拼音' : '英文'}
              </button>
            ))}
          </div>
          <button
            className="shrink-0 w-11 h-11 rounded-full flex items-center justify-center text-muted hover:text-content hover:bg-hover"
            aria-label="关闭"
            onClick={onClose}
          >
            <Icon name="close" className="w-6 h-6" />
          </button>
        </div>

        <div className="grid grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] gap-5">
          {/* 键盘：A-Z + 0-9 正好 6×6，最后一行是编辑键；最右一列标 data-edge=r（→ 跳到联想列表） */}
          <div className="grid grid-cols-6 gap-1.5">
            {LETTERS.map((ch, i) => (
              <Key
                key={ch}
                ref={i === 0 ? firstKeyRef : undefined}
                data-edge={i % 6 === 5 ? 'r' : undefined}
                onClick={() => type(ch.toLowerCase())}
              >
                {ch}
              </Key>
            ))}
            {DIGITS.map((d, i) => (
              // 数字键的字放在 CSS 伪元素里：电视层会把「纯数字按钮」当成剧集按钮自动抢焦点
              <Key
                key={d}
                data-k={d}
                data-edge={(26 + i) % 6 === 5 ? 'r' : undefined}
                aria-label={d}
                className="before:content-[attr(data-k)]"
                onClick={() => type(d)}
              />
            ))}
            <Key className="col-span-2 text-base" onClick={() => type(' ')}>
              空格
            </Key>
            <Key className="col-span-2 text-base" onClick={() => setText((t) => t.slice(0, -1))}>
              删除
            </Key>
            <Key className="col-span-2 text-base" data-edge="r" onClick={() => setText('')}>
              清空
            </Key>
          </div>

          {/* 联想片名 / 最近搜索 */}
          <div className="min-w-0 flex flex-col">
            <div className="text-sm text-faint mb-2 h-5">
              {debounced
                ? suggest.isFetching && items.length === 0
                  ? '正在联想…'
                  : items.length
                    ? '按 OK 直接搜索'
                    : '没有联想结果，换个写法试试'
                : recent.length
                  ? '最近搜索'
                  : ''}
            </div>
            <div className="flex flex-col gap-1.5 max-h-[22rem] overflow-y-auto scrollbar-thin pr-1">
              {debounced
                ? items.map((it) => (
                    <SuggestRow key={it.title} title={it.title} sub={it.sub} onClick={() => onSearch(it.title)} />
                  ))
                : recent.map((t) => <SuggestRow key={t} title={t} onClick={() => onSearch(t)} />)}
              {debounced && mode === 'en' && (
                <SuggestRow title={`直接搜「${debounced}」`} onClick={() => onSearch(debounced)} muted />
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

type KeyProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  'data-k'?: string;
  'data-edge'?: string;
  ref?: React.Ref<HTMLButtonElement>;
};

function Key({ className, children, ref, ...rest }: KeyProps) {
  return (
    <button
      ref={ref}
      type="button"
      className={cn(
        'h-12 rounded-lg bg-chip text-xl font-semibold text-content hover:bg-hover active:brightness-90 transition-colors',
        className
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

function SuggestRow({ title, sub, onClick, muted }: { title: string; sub?: string; onClick: () => void; muted?: boolean }) {
  return (
    <button
      type="button"
      data-suggest=""
      className={cn(
        'w-full text-left px-4 py-2 rounded-lg bg-chip hover:bg-hover transition-colors',
        muted ? 'text-muted text-base' : 'text-content text-lg'
      )}
      onClick={onClick}
    >
      {/* 开头的零宽空格（textContent 里有、不占位置）：电视层会把文字是「第…」/ 纯数字的按钮当成剧集按钮自动抢焦点（如「第二十条」「1917」） */}
      <span className="hidden">{'\u200B'}</span>
      <span className="block truncate">{title}</span>
      {sub && <span className="block text-xs text-faint truncate">{sub}</span>}
    </button>
  );
}

/** 电视上替代输入框的大按钮：按 OK 打开遥控器键盘 */
export function TvSearchButton({ query, onOpen }: { query: string; onOpen: () => void }) {
  return (
    <button
      type="button"
      data-tv-search=""
      onClick={onOpen}
      className="w-full max-w-2xl h-14 px-5 flex items-center gap-3 rounded-xl border border-line bg-chip text-left hover:border-accent transition-colors"
    >
      <Icon name="search" className="w-6 h-6 text-accent shrink-0" />
      {query ? (
        <span className="flex-1 min-w-0 truncate text-lg text-content">
          {query}
          <span className="ml-3 text-sm text-faint">按 OK 重新搜索</span>
        </span>
      ) : (
        <span className="flex-1 min-w-0 truncate text-lg text-muted">搜索：拼音首字母 / 英文（按 OK）</span>
      )}
    </button>
  );
}
