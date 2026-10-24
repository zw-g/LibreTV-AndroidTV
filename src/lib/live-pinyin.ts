import { pinyin, polyphonic } from 'pinyin-pro';

/**
 * 中文台名 → 拼音搜索键（服务端用；电视端只拿结果，不加载拼音库）。
 *
 * 每个台给两类键：首字母（湖南卫视 → hnws）和全拼（hunanweishi）。
 * 多音字（长沙 / 重庆 / 藏语 / 乐清 …）：先用 pinyin-pro 按词组判断的读音，
 * 再补一个其他读音，免得「读错了就搜不到」；组合数封顶，避免键太多。
 * 台名里的英文、数字原样保留（CCTV-5+ 体育赛事 → cctv5tyss / cctv5tiyusaishi）。
 */

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
/** 每个字最多几个读音、每类键最多几种组合 */
const MAX_READINGS = 2;
const MAX_COMBOS = 4;

interface Slot {
  zh: boolean;
  /** 候选读音，第一个是按上下文判断的主读音 */
  opts: string[];
}

const memo = new Map<string, string[] | undefined>();

export function pinyinKeys(name: string): string[] | undefined {
  if (memo.has(name)) return memo.get(name);
  const out = compute(name);
  if (memo.size > 50_000) memo.clear();
  memo.set(name, out);
  return out;
}

function compute(name: string): string[] | undefined {
  const text = name.normalize('NFKC');
  if (!CJK.test(text)) return undefined;
  const main = pinyin(text, { toneType: 'none', type: 'all', v: true });
  const poly = polyphonic(text, { toneType: 'none', type: 'array', v: true });
  if (main.length !== poly.length) return undefined;

  const slots: Slot[] = [];
  for (let i = 0; i < main.length; i++) {
    const m = main[i];
    if (!m.isZh) {
      const ch = m.origin.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (ch) slots.push({ zh: false, opts: [ch] });
      continue;
    }
    const readings = [m.pinyin, ...(poly[i] ?? [])]
      .map((p) => p.toLowerCase().replace(/[^a-z]/g, ''))
      .filter(Boolean);
    const uniq = [...new Set(readings)].slice(0, MAX_READINGS);
    if (uniq.length > 0) slots.push({ zh: true, opts: uniq });
  }
  if (!slots.some((s) => s.zh)) return undefined;

  const initials = combos(slots.map((s) => (s.zh ? [...new Set(s.opts.map((r) => r[0]))] : s.opts)));
  const full = combos(slots.map((s) => s.opts));
  return [...new Set([...initials, ...full])];
}

/** 按位置组合出几种拼法：主读音那种一定排第一，总数封顶 MAX_COMBOS */
function combos(slots: string[][]): string[] {
  let acc = [''];
  for (const options of slots) {
    const next: string[] = [];
    for (const prefix of acc) for (const o of options) next.push(prefix + o);
    acc = next.slice(0, MAX_COMBOS);
  }
  return acc;
}
