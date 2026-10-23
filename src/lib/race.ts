import type { RaceResult } from './types';

/**
 * 线路分档与排序（纯函数，便于单测）。
 *
 * 抢线测出每条线路的「起播耗时 / 下载速度 / 分辨率」后，这里决定：
 * - 它属于哪一档（4K / 1080P / 720P / 画质未知 / 标清）；
 * - 「自动」时挑哪一条：画质优先，但高一档最多只值 CLASS_STEP_MS 的等待；
 * - 什么时候可以不等剩下的线路、直接开播（settle）。
 */

export type QualityClass = '4k' | '1080' | '720' | 'unknown' | 'sd';
export type ClassPreference = 'auto' | QualityClass;

/** 档位从好到差。「画质未知」多为 H.265 分片（读不出分辨率），通常不差，排在 720P 之后、标清之前 */
export const CLASS_ORDER: readonly QualityClass[] = ['4k', '1080', '720', 'unknown', 'sd'];

export const CLASS_LABEL: Record<QualityClass, string> = {
  '4k': '4K',
  '1080': '1080P',
  '720': '720P',
  unknown: '画质未知',
  sd: '标清',
};

export function isQualityClass(v: unknown): v is QualityClass {
  return typeof v === 'string' && (CLASS_ORDER as readonly string[]).includes(v);
}

export function parsePreference(v: string | null | undefined): ClassPreference | null {
  if (v === 'auto') return 'auto';
  return isQualityClass(v) ? v : null;
}

/** 高度 → 档位。下限放宽，覆盖采集站常见的裁边（1920×1040、3840×1600 已在服务端按 16:9 折算） */
export function classOf(height?: number): QualityClass {
  if (!height || height <= 0) return 'unknown';
  if (height >= 1800) return '4k';
  if (height >= 900) return '1080';
  if (height >= 650) return '720';
  return 'sd';
}

/** 线路标识：与画质缓存的 qualityKey 同一格式 */
export const lineKey = (sourceKey: string, vodId: string) => `${sourceKey}:${vodId}`;
export const resultKey = (r: Pick<RaceResult, 'sourceKey' | 'vodId'>) => lineKey(r.sourceKey, r.vodId);

/** 自动挑线时，高一档画质最多值这么多毫秒的额外等待（4K 慢 3 秒仍选 4K，慢 5 秒就选 1080P） */
export const CLASS_STEP_MS = 4000;

/** 下载速度跟不上码率的线路（看着看着会卡）：当作慢这么多 */
export const SLOW_PENALTY_MS = 6000;

/** 没测到耗时的成功线路，按这个值算 */
const UNKNOWN_MS = 9000;

/** 下载速度明显跟不上：低于 1.5Mbps，或低于码流码率的 1.5 倍 */
export function isSlow(r: RaceResult): boolean {
  if (!r.ok || r.kbps === undefined) return false;
  return r.kbps < Math.max(1500, (r.bitrate ?? 0) * 1.5);
}

/** 用户自己点进来的那条线路：自动挑线时让它这么多毫秒（差不多时尊重用户的选择） */
export const FAVOR_MS = 1500;

export interface RankOptions {
  /** 不参与排序的线路（已经试过、播不了，或集数对不上） */
  exclude?: ReadonlySet<string>;
  /** 偏好的线路（用户点进来的那条） */
  favor?: string;
}

/** 自动模式的综合分：越小越好 */
export function lineScore(r: RaceResult, favor?: string): number {
  const rank = CLASS_ORDER.indexOf(classOf(r.height));
  return (
    rank * CLASS_STEP_MS +
    (r.ms ?? UNKNOWN_MS) +
    (isSlow(r) ? SLOW_PENALTY_MS : 0) -
    (favor && resultKey(r) === favor ? FAVOR_MS : 0)
  );
}

/**
 * 可播线路排序。
 * - auto：按综合分（画质档位 + 起播耗时 + 卡顿惩罚）；
 * - 指定档位：该档的线路排最前（档内按快慢），其余按综合分跟在后面作为备选。
 */
export function rankLines(
  results: Iterable<RaceResult>,
  prefer: ClassPreference = 'auto',
  opts: RankOptions = {}
): RaceResult[] {
  const { exclude, favor } = opts;
  const ok = [...results].filter((r) => r.ok && !exclude?.has(resultKey(r)));
  return ok.sort((a, b) => {
    if (prefer !== 'auto') {
      const pa = classOf(a.height) === prefer ? 0 : 1;
      const pb = classOf(b.height) === prefer ? 0 : 1;
      if (pa !== pb) return pa - pb;
      if (pa === 0) {
        const slow = Number(isSlow(a)) - Number(isSlow(b));
        if (slow !== 0) return slow;
        return (a.ms ?? UNKNOWN_MS) - (b.ms ?? UNKNOWN_MS);
      }
    }
    return lineScore(a, favor) - lineScore(b, favor);
  });
}

export interface RaceProgress {
  /** 已有结论的线路 */
  results: RaceResult[];
  /** 本轮要测的线路总数 */
  total: number;
  /** 服务端流已结束 */
  done: boolean;
  startedAt: number;
  /** 第一条可播线路到达的时刻 */
  firstOkAt?: number;
}

/** 第一条可播线路到达后，再等这么久看有没有更清晰的 */
export const SETTLE_GRACE_MS = 1500;
/** 最多等这么久：之后有什么播什么，剩下没回来的线路多半很慢 */
export const SETTLE_CAP_MS = 7000;

/**
 * 能不能开播了、播哪条。
 * 结果按完成先后推送，完成得早 ≈ 起播快：指定了档位时，该档第一条到达的就是最快的，立刻开播；
 * 自动模式要等一小会儿，看有没有更高一档的线路。
 * 返回 settled=true 且 pick 为空：全部线路都播不了。
 */
export function settle(
  p: RaceProgress,
  prefer: ClassPreference,
  now: number,
  opts: RankOptions = {}
): { settled: boolean; pick?: RaceResult } {
  const ranked = rankLines(p.results, prefer, opts);
  if (prefer !== 'auto') {
    const hit = ranked.find((r) => classOf(r.height) === prefer && !isSlow(r));
    if (hit) return { settled: true, pick: hit };
  }
  const allIn = p.done || p.results.length >= p.total;
  if (allIn) return { settled: true, pick: ranked[0] };
  if (ranked.length === 0) return { settled: false };
  const firstOkAt = p.firstOkAt ?? now;
  if (now - firstOkAt >= SETTLE_GRACE_MS || now - p.startedAt >= SETTLE_CAP_MS) {
    return { settled: true, pick: ranked[0] };
  }
  return { settled: false };
}

/** 失败原因 → 两三个字的标签（列表里用） */
export const REASON_LABEL: Record<NonNullable<RaceResult['reason']>, string> = {
  geo: '地区限制',
  forbidden: '被拒绝',
  notfound: '已失效',
  server: '源站出错',
  http: '请求失败',
  timeout: '太慢',
  network: '连不上',
  invalid: '地址无效',
  nores: '没有这一集',
  key: '密钥失败',
};

export function failureLabel(r: RaceResult): string {
  return r.reason ? REASON_LABEL[r.reason] : '播不了';
}

/** 这些原因说明线路确定播不了，不用等播放器自己超时 */
export function isDefinitiveFailure(r: RaceResult): boolean {
  return !r.ok && r.reason !== undefined && r.reason !== 'timeout';
}

/** 起播耗时 → 「2.6 秒」 */
export function speedLabel(ms?: number): string {
  if (ms === undefined) return '';
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} 秒`;
}

export interface RaceSummary {
  /** 各档可播线路（档内已按快慢排好） */
  byClass: Partial<Record<QualityClass, RaceResult[]>>;
  /** 有线路的档位，从好到差 */
  classes: QualityClass[];
  ok: number;
  failed: RaceResult[];
  /** 失败原因计数，按数量从多到少 */
  reasons: Array<{ label: string; count: number }>;
}

export function summarize(results: Iterable<RaceResult>): RaceSummary {
  const all = [...results];
  const byClass: Partial<Record<QualityClass, RaceResult[]>> = {};
  for (const r of rankLines(all, 'auto')) (byClass[classOf(r.height)] ??= []).push(r);
  for (const list of Object.values(byClass)) list?.sort((a, b) => Number(isSlow(a)) - Number(isSlow(b)) || (a.ms ?? UNKNOWN_MS) - (b.ms ?? UNKNOWN_MS));
  const failed = all.filter((r) => !r.ok);
  const counts = new Map<string, number>();
  for (const r of failed) counts.set(failureLabel(r), (counts.get(failureLabel(r)) ?? 0) + 1);
  return {
    byClass,
    classes: CLASS_ORDER.filter((c) => (byClass[c]?.length ?? 0) > 0),
    ok: all.length - failed.length,
    failed,
    reasons: [...counts].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
  };
}
