'use client';

import { useEffect } from 'react';

/**
 * 电视遥控器「按住方向键」节流。
 *
 * 遥控器按住时每秒会发 20~30 次方向键。电视外壳（tv.js）每次都把焦点挪一格，再平滑滚动过去，
 * 而一次平滑滚动要 350~450ms：结果是焦点飞快地跑出屏幕，画面跟不上、原地抖，松手后才一下跳到头。
 *
 * 这里在电视外壳之前（window 捕获阶段）拦住「按住不放」产生的重复按键，
 * 只放行间隔够长的那几次：上下每 HOLD_V_MS 走一行，左右每 HOLD_H_MS 走一格，
 * 每一行都能停下来看清楚。单按（非重复）一律放行，不影响正常操作。
 *
 * 播放页 / 文字输入框 / 搜索键盘自己处理按住（快进、连续删字等），不在这里节流。
 */

/** 按住 ↑↓：每行停留时间（实测平滑滚动一行约 0.4 秒，再留 0.25 秒看清这一行） */
export const HOLD_V_MS = 650;
/** 按住 ←→：每格停留时间（横向不滚动，可以快一点） */
export const HOLD_H_MS = 280;

const VERTICAL = new Set(['ArrowUp', 'ArrowDown']);
const HORIZONTAL = new Set(['ArrowLeft', 'ArrowRight']);

/** 纯函数，便于单测：这次按键要不要放行 */
export function shouldPassKey(
  key: string,
  repeat: boolean,
  now: number,
  last: { key: string; at: number } | null
): boolean {
  if (!repeat) return true;
  const gap = VERTICAL.has(key) ? HOLD_V_MS : HORIZONTAL.has(key) ? HOLD_H_MS : 0;
  if (gap === 0) return true;
  if (!last || last.key !== key) return true;
  return now - last.at >= gap;
}

function isTvShell(): boolean {
  return /LibreTV-TV/.test(navigator.userAgent) || document.documentElement.classList.contains('tv');
}

function exempt(target: EventTarget | null): boolean {
  const root = document.documentElement;
  // 播放页（快进快退自己限速）
  if (root.classList.contains('tv-watch')) return true;
  const el = target as HTMLElement | null;
  if (!el || !el.closest) return false;
  if (el.isContentEditable) return true;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  // 频道列表 / 搜索键盘 / 自带按住逻辑的区域
  return !!el.closest('[data-hold-native]');
}

export function TvKeyRepeatGuard() {
  useEffect(() => {
    if (!isTvShell()) return;
    let last: { key: string; at: number } | null = null;
    const onKey = (e: KeyboardEvent) => {
      if (!VERTICAL.has(e.key) && !HORIZONTAL.has(e.key)) return;
      if (exempt(e.target)) return;
      const now = performance.now();
      if (shouldPassKey(e.key, e.repeat, now, last)) {
        last = { key: e.key, at: now };
        return;
      }
      // 吞掉这次重复按键：外壳（document 捕获阶段）和页面都收不到
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  return null;
}
