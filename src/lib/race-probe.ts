import { decryptAes128CbcPrefix, looksLikeMp4, parseMp4VideoResolution, parseTsVideoResolution } from './codec-parse';
import { cmsRequestHeaders } from './cms-parser';
import { fetchUpstreamWithMeta } from './fetch-utils';
import { inferHeightFromBitrate } from './quality';
import { defaultIv, parseMediaPlaylist, readTextPrefix, resolveUrl } from './quality-probe';
import type { RaceItem, RaceResult } from './types';
import { fetchVodDetail, VodDetailError } from './vod-detail';

/**
 * 抢线：同一部片的每条线路都按「播放器起播」的同一条路走一遍——
 * 详情 → 播放列表 →（多码率时的子列表）→（AES 密钥）→ 首个分片，
 * 记下首分片首字节到达的耗时（起播速度）和下载速度，再从分片里读出分辨率。
 *
 * 为什么在服务端测：
 * 1. 电视与这台服务器在同一个家庭网络、同一个出口 IP，地区封锁 / 防盗链 / 线路死活的结论一致；
 * 2. 浏览器跨域拿不到失败原因（403「The region has been denied」在前端只是一个 CORS 错误），
 *    服务端能直接告诉用户「地区限制」还是「资源失效」；
 * 3. 一次请求流式推回全部结果，电视（WebView）只处理一个连接，不会被几十路并发拖慢正在播的画面。
 *
 * 请求头模仿电视上的浏览器（UA + 本站 Origin / Referer），这样测出的「能不能直连、要不要走代理」
 * 和真正播放时一致。只测，不转发媒体：测完播放器照常直连源站。
 */

/** 单条线路的总时限：超过这个时间还没拿到首分片的线路，播放器多半也要缓冲很久 */
export const RACE_TIMEOUT_MS = 9000;

/** 首分片只读这么多：够测速度、够解析分辨率（SPS / moov 在分片开头） */
const SEGMENT_SAMPLE_BYTES = 256 * 1024;

/** 播放列表读取上限（与画质探测一致） */
const PLAYLIST_MAX_BYTES = 64 * 1024;

type Reason = NonNullable<RaceResult['reason']>;

class RaceFail extends Error {
  reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * 档位高度：按「短边」与「长边 × 9/16」取大。
 * 宽银幕电影常见 1920×800、3840×1600 这种裁掉黑边的编码，只看高度会把 1080P 认成 720P。
 */
export function classHeight(width?: number, height?: number): number | undefined {
  if (!height) return undefined;
  if (!width) return height;
  const short = Math.min(width, height);
  const long = Math.max(width, height);
  return Math.round(Math.max(short, (long * 9) / 16));
}

/** HTTP 失败 → 给人看的原因。403 页面里写着「region has been denied」的是地区封锁 */
async function httpFailure(res: Response, what: string): Promise<RaceFail> {
  let body = '';
  try {
    body = (await readTextPrefix(res, 2048)).slice(0, 2048);
  } catch {
    /* 读不到正文也无所谓 */
  }
  if (res.status === 403 && /region|country|地区|区域|海外|overseas/i.test(body)) {
    return new RaceFail('geo', '地区限制（海外 IP 被拒）');
  }
  if (res.status === 401 || res.status === 403) return new RaceFail('forbidden', `${what}被拒绝（HTTP ${res.status}）`);
  if (res.status === 404 || res.status === 410) return new RaceFail('notfound', '资源已失效（404）');
  if (res.status >= 500) return new RaceFail('server', `源站出错（HTTP ${res.status}）`);
  return new RaceFail('http', `${what}失败（HTTP ${res.status}）`);
}

/** 网络层异常 → 原因：超时 / 证书或端口不通 / 连接被拒 */
function networkFailure(err: unknown, timedOut: boolean): RaceFail {
  if (err instanceof RaceFail) return err;
  if (err instanceof VodDetailError) {
    return new RaceFail(err.status === 404 ? 'nores' : 'invalid', err.status === 404 ? '这条线路没有播放地址' : err.message);
  }
  if (timedOut) return new RaceFail('timeout', '超时（太慢）');
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError') return new RaceFail('timeout', '超时（太慢）');
  const cause = String((err as { cause?: { code?: string; message?: string } })?.cause?.code ?? '');
  if (/SSL|TLS|CERT/i.test(cause)) return new RaceFail('network', '连不上（证书 / 端口不通）');
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH/.test(cause)) {
    return new RaceFail('network', '连不上（服务器拒绝或不存在）');
  }
  return new RaceFail('network', '连不上');
}

/** 读首分片的前 maxBytes 字节，记首字节时刻与读完时刻 */
async function readSample(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; firstByteAt: number; endAt: number }> {
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    const now = Date.now();
    return { bytes: buf.subarray(0, maxBytes), firstByteAt: now, endAt: now };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let firstByteAt = 0;
  const reader = res.body.getReader();
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!firstByteAt) firstByteAt = Date.now();
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: out, firstByteAt: firstByteAt || Date.now(), endAt: Date.now() };
}

/** master playlist 里挑最高档（播放器 ABR 最终会升到的档位） */
function pickBestVariant(text: string, base: string): { url?: string; height?: number } {
  const lines = text.split('\n').map((l) => l.trim());
  let best: { url?: string; height?: number; bandwidth: number } = { bandwidth: -1 };
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const bandwidth = parseInt(lines[i].match(/BANDWIDTH=(\d+)/)?.[1] || '0', 10);
    const res = lines[i].match(/RESOLUTION=(\d+)x(\d+)/);
    const height = res
      ? classHeight(parseInt(res[1], 10), parseInt(res[2], 10))
      : bandwidth > 0
        ? inferHeightFromBitrate(bandwidth)
        : undefined;
    const ref = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (!ref) continue;
    if ((height ?? 0) * 1e9 + bandwidth > (best.height ?? 0) * 1e9 + best.bandwidth) {
      best = { url: resolveUrl(base, ref), height, bandwidth };
    }
  }
  return { url: best.url, height: best.height };
}

/** 首个分片的 EXTINF 时长（秒）：算码率用 */
function firstSegmentDuration(text: string): number | undefined {
  const m = text.match(/#EXTINF:\s*([\d.]+)/);
  const v = m ? parseFloat(m[1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

export interface RaceOptions {
  signal?: AbortSignal;
  /** 本站对外的 origin（电视里页面的地址）：带上它测出的跨域头才和真实播放一致 */
  origin?: string;
}

/**
 * 测一条线路。ok=false 一律带人话原因；被客户端中止（关页面）时抛 AbortError。
 */
export async function raceOne(item: RaceItem, index: number, opts: RaceOptions = {}): Promise<RaceResult> {
  const { source, id } = item;
  const { signal, origin } = opts;
  const base: RaceResult = { sourceKey: source.key, vodId: id, ok: false };
  const started = Date.now();
  const deadline = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    deadline.abort(new DOMException('抢线超时', 'TimeoutError'));
  }, RACE_TIMEOUT_MS);
  const merged = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const left = () => Math.max(500, RACE_TIMEOUT_MS - (Date.now() - started));
  const headers = (extra?: Record<string, string>): Record<string, string> => ({
    'User-Agent': cmsRequestHeaders()['User-Agent'],
    Accept: '*/*',
    ...(origin ? { Origin: origin, Referer: `${origin}/` } : {}),
    ...extra,
  });
  // 跨域：任何一跳缺 Access-Control-Allow-Origin，浏览器直连就会失败（得走本站代理）
  let cors = true;
  const checkCors = (res: Response) => {
    if (!origin) return;
    const acao = res.headers.get('access-control-allow-origin');
    if (acao !== '*' && acao !== origin) cors = false;
  };

  let withEp: RaceResult = base;
  try {
    const detail = await fetchVodDetail(source, id, { timeoutMs: left(), signal: merged });
    const total = detail.episodes.length;
    if (index >= total) {
      return { ...base, episodes: total, error: `这条线路只有 ${total} 集`, reason: 'nores' };
    }
    const idx = Math.max(index, 0);
    const epUrl = detail.episodes[idx];
    withEp = { ...base, episodes: total, index: idx, url: epUrl };

    // mp4 直链：没有播放列表，首字节就是起播
    const isDirectFile = /\.(mp4|mkv|flv|webm)([?#]|$)/i.test(epUrl);
    let segUrl = epUrl;
    let height: number | undefined;
    let segDuration: number | undefined;
    let key: { bytes: Uint8Array; iv: Uint8Array } | undefined;

    if (!isDirectFile) {
      const pl = await fetchUpstreamWithMeta(epUrl, { timeoutMs: left(), headers: headers(), signal: merged });
      if (!pl.res.ok) throw await httpFailure(pl.res, '播放列表');
      checkCors(pl.res);
      let text = await readTextPrefix(pl.res, PLAYLIST_MAX_BYTES);
      let playlistUrl = pl.finalUrl;
      if (!/#EXTM3U/.test(text.slice(0, 1024))) {
        throw new RaceFail('invalid', /<html|<!doctype/i.test(text.slice(0, 512)) ? '播放地址返回的是网页，不是视频' : '播放地址不是视频');
      }
      if (text.includes('#EXT-X-STREAM-INF')) {
        const v = pickBestVariant(text, playlistUrl);
        if (!v.url) throw new RaceFail('invalid', '播放列表为空');
        height = v.height;
        const sub = await fetchUpstreamWithMeta(v.url, { timeoutMs: left(), headers: headers(), signal: merged });
        if (!sub.res.ok) throw await httpFailure(sub.res, '子播放列表');
        checkCors(sub.res);
        text = await readTextPrefix(sub.res, PLAYLIST_MAX_BYTES);
        playlistUrl = sub.finalUrl;
      }
      const media = parseMediaPlaylist(text);
      if (!media.firstSegment) throw new RaceFail('invalid', '播放列表里没有分片');
      segUrl = resolveUrl(playlistUrl, media.firstSegment) || '';
      if (!segUrl) throw new RaceFail('invalid', '分片地址无效');
      segDuration = firstSegmentDuration(text);
      // AES-128：播放器起播前也要先拿密钥，同样计入起播耗时；拿到后顺带解密前缀读分辨率
      if (media.keyMethod === 'AES-128' && media.keyUri) {
        const keyUrl = resolveUrl(playlistUrl, media.keyUri);
        if (keyUrl) {
          const k = await fetchUpstreamWithMeta(keyUrl, { timeoutMs: left(), headers: headers(), signal: merged });
          if (!k.res.ok) throw await httpFailure(k.res, '解密密钥');
          checkCors(k.res);
          const kb = new Uint8Array(await k.res.arrayBuffer());
          if (kb.length >= 16) key = { bytes: kb, iv: media.keyIv ?? defaultIv(media.mediaSequence) };
        }
      }
    }

    const seg = await fetchUpstreamWithMeta(segUrl, { timeoutMs: left(), headers: headers(), signal: merged });
    if (!seg.res.ok) throw await httpFailure(seg.res, '视频分片');
    checkCors(seg.res);
    const segBytes = parseInt(seg.res.headers.get('content-length') || '', 10);
    const sample = await readSample(seg.res, SEGMENT_SAMPLE_BYTES);
    if (sample.bytes.length === 0) throw new RaceFail('invalid', '视频分片是空的');
    if (/^\s*<(!doctype|html)/i.test(new TextDecoder().decode(sample.bytes.subarray(0, 64)))) {
      throw new RaceFail('invalid', '视频分片返回的是网页');
    }

    const ms = sample.firstByteAt - started;
    const span = Math.max(1, sample.endAt - sample.firstByteAt);
    // 样本太小时（不到 64KB）测速没有意义：首字节之后几毫秒就读完，会算出离谱的高速
    const kbps = sample.bytes.length >= 64 * 1024 ? Math.round((sample.bytes.length * 8) / span) : undefined;
    const bitrate =
      segDuration && Number.isFinite(segBytes) && segBytes > 0 ? Math.round((segBytes * 8) / segDuration / 1000) : undefined;

    if (height === undefined) {
      let buf = sample.bytes;
      if (key) buf = decryptAes128CbcPrefix(buf, key.bytes, key.iv);
      try {
        const r = looksLikeMp4(buf) ? parseMp4VideoResolution(buf) : parseTsVideoResolution(buf);
        height = classHeight(r?.width, r?.height);
      } catch {
        height = undefined;
      }
    }
    return { ...withEp, ok: true, ms, kbps, bitrate, height, cors: origin ? cors : undefined };
  } catch (err) {
    if (signal?.aborted) throw new DOMException('已取消', 'AbortError');
    const f = networkFailure(err, timedOut);
    return { ...withEp, ok: false, error: f.message, reason: f.reason, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}
