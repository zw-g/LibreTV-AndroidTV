'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from './auth';
import { api, STATUS_QUERY_KEY } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { startSync, stopSync, syncRunning } from '@/lib/sync-engine';
import { setSyncEnabled } from '@/lib/sync-queue';
import { watchSyncStatus } from '@/lib/sync-status-watch';

/**
 * 共享观看历史的开关：登录了、本机设置读出来了、服务端说开着（/api/status 的 sharedHistory），
 * 才开始同步；服务端关着（或是没有这个功能的旧服务端）就和以前一样各记各的，什么都不发，
 * 隔一会儿再问（回到前台、网络恢复、在前台每 5 分钟，见 lib/sync-status-watch.ts）。
 * 电视和电脑浏览器走同一条路。
 */
export function SharedHistorySync() {
  const { verified } = useAuth();
  const queryClient = useQueryClient();
  const [hydrated, setHydrated] = useState(() => useAppStore.persist.hasHydrated());

  useEffect(() => {
    if (useAppStore.persist.hasHydrated()) setHydrated(true);
    return useAppStore.persist.onFinishHydration(() => setHydrated(true));
  }, []);

  useEffect(() => {
    if (!verified || !hydrated) return;
    const stopWatching = watchSyncStatus({
      check: () => queryClient.fetchQuery({ queryKey: STATUS_QUERY_KEY, queryFn: () => api.status(), staleTime: 0 }),
      start: startSync,
      off: () => setSyncEnabled(false),
      isRunning: syncRunning,
    });
    return () => {
      stopWatching();
      stopSync();
    };
  }, [verified, hydrated, queryClient]);

  return null;
}
