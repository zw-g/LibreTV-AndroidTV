import { cmsRequestHeaders, parseDetail, parseDetailPageHtml } from './cms-parser';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { checkUpstreamAllowed } from './ssrf';
import type { SourceConfig, VideoDetail } from './types';

/**
 * 服务端取影片详情（剧集地址列表）：/api/detail 与 /api/race 共用，且共用同一份缓存——
 * 播放页抢线时刚取过的详情，切到这条线时 /api/detail 直接命中，不再打一遍上游。
 *
 * 优先走列表接口 ?ac=videolist&ids=，拿不到播放地址时降级到详情页 HTML 提取。
 */

/** 详情结果短缓存：换源测速 / 抢线 / 多人观看同一影片时避免重复打上游 */
export const DETAIL_CACHE_TTL = 60 * 1000;

export class VodDetailError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function fetchVodDetail(
  source: SourceConfig,
  id: string,
  opts: { baseUrl?: string; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<VideoDetail> {
  if (!id || !/^[\w-]+$/.test(id)) throw new VodDetailError('无效的视频ID', 400);
  if (!/^https?:\/\//.test(source.url || '')) throw new VodDetailError('无效的点播源配置', 400);

  const timeoutMs = opts.timeoutMs ?? 10000;
  // 详情页根地址：显式 detail 优先，其次 baseUrl 参数，最后用接口地址的 origin 推导
  // （Apple CMS 的详情页通常与接口同域）。脏 URL 会让 new URL 抛错，由调用方兜底
  const detailRoot = (source.detail || opts.baseUrl || new URL(source.url).origin).replace(/\/+$/, '');
  const cacheKey = `detail:${source.url}|${detailRoot}|${id}`;
  const cached = getCache<VideoDetail>(cacheKey);
  if (cached) return cached;

  // 用户可控地址发起服务端请求，先过 SSRF 校验（协议白名单 + 内网/保留地址）
  const listVerdict = await checkUpstreamAllowed(source.url);
  if (!listVerdict.ok) throw new VodDetailError(listVerdict.reason, 400);

  let resolved: VideoDetail | null = null;

  // 1) 标准列表接口
  const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&ids=${encodeURIComponent(id)}`;
  const res = await fetchUpstream(api, { timeoutMs, headers: cmsRequestHeaders(), signal: opts.signal });
  if (res.ok) {
    try {
      const detail = parseDetail(await res.json(), source);
      // 有详情但无播放地址 → 继续尝试详情页
      if (detail.episodes.length > 0) resolved = detail;
    } catch {
      // 列表接口无内容 → 继续尝试详情页
    }
  }

  // 2) 详情页 HTML 提取
  if (!resolved && /^https?:\/\//.test(detailRoot)) {
    const detailVerdict = await checkUpstreamAllowed(detailRoot);
    if (!detailVerdict.ok) throw new VodDetailError(detailVerdict.reason, 400);
    const detailRes = await fetchUpstream(`${detailRoot}/index.php/vod/detail/id/${id}.html`, {
      timeoutMs,
      headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] },
      signal: opts.signal,
    });
    if (detailRes.ok) resolved = parseDetailPageHtml(await detailRes.text(), source);
  }

  if (!resolved || resolved.episodes.length === 0) throw new VodDetailError('未找到播放资源', 404);
  setCache(cacheKey, resolved, DETAIL_CACHE_TTL);
  return resolved;
}
