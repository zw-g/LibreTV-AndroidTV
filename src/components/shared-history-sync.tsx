'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAuth } from './auth';
import { api, STATUS_QUERY_KEY } from '@/lib/client-api';
import { useAppStore } from '@/lib/store';
import { startSync, stopSync } from '@/lib/sync-engine';
import { setSyncEnabled } from '@/lib/sync-queue';

/**
 * 共享观看历史的开关：登录了、本机设置读出来了、服务端说开着（/api/status 的 sharedHistory），
 * 才开始同步；服务端关着（或是没有这个功能的旧服务端）就和以前一样各记各的，什么都不发。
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
    let cancelled = false;
    queryClient
      .fetchQuery({ queryKey: STATUS_QUERY_KEY, queryFn: () => api.status() })
      .then((status) => {
        if (cancelled) return;
        if (status.sharedHistory === true) startSync(status.defaultSources ?? []);
        else setSyncEnabled(false);
      })
      .catch(() => {
        /* 服务器连不上：本机照常记，改动先攒着 */
      });
    return () => {
      cancelled = true;
      stopSync();
    };
  }, [verified, hydrated, queryClient]);

  return null;
}
