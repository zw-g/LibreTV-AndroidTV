import type { SourceConfig } from './types';
import { SYNC_OFF_EVENT } from './sync-queue';

/**
 * 共享观看历史开没开：问服务端（/api/status 的 sharedHistory）。开着就开始同步；
 * 关着、问不到（服务器连不上）、或是没有这个功能的旧版服务端：隔一会儿再问——回到前台时、网络恢复时、
 * 在前台每 5 分钟一次；页面在后台时不问。已经在同步时不问（服务端关掉共享时同步自己会收到 404 并停下，
 * 停下后又回到这里隔一会儿再问）。所以服务端回滚再升级、电视上的页面一直开着，也不用重新打开就能接着同步。
 */

export const STATUS_RECHECK_MS = 5 * 60_000;

export interface SyncStatus {
  sharedHistory?: boolean;
  defaultSources?: SourceConfig[];
}

export interface StatusWatchDeps {
  /** 问一次 /api/status */
  check: () => Promise<SyncStatus>;
  /** 开始同步 */
  start: (envSources: SourceConfig[]) => void;
  /** 服务端说关着：本机不留同步状态 */
  off: () => void;
  /** 同步正在跑 */
  isRunning: () => boolean;
}

/** 开始看着；返回停止的函数 */
export function watchSyncStatus(deps: StatusWatchDeps): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let busy = false;
  const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const later = () => {
    clear();
    if (stopped || hidden() || deps.isRunning()) return;
    timer = setTimeout(() => void check(), STATUS_RECHECK_MS);
  };
  const check = async () => {
    clear();
    if (stopped || busy || hidden() || deps.isRunning()) return;
    busy = true;
    try {
      const status = await deps.check();
      if (stopped) return;
      if (status.sharedHistory === true) deps.start(status.defaultSources ?? []);
      else deps.off();
    } catch {
      /* 问不到（服务器连不上）：本机照常记，改动先攒着，过一会儿再问 */
    } finally {
      busy = false;
      later();
    }
  };
  const onVisibility = () => {
    if (hidden()) clear();
    else void check();
  };
  const onOnline = () => void check();
  const onSyncOff = () => later();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onOnline);
  window.addEventListener(SYNC_OFF_EVENT, onSyncOff);
  void check();
  return () => {
    stopped = true;
    clear();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onOnline);
    window.removeEventListener(SYNC_OFF_EVENT, onSyncOff);
  };
}
