import fs from 'node:fs';
import path from 'node:path';
import { normalizeSourceUrl } from './shared-history';

/**
 * 预置采集站（DEFAULT_SOURCES，也就是片源文件里的采集站）的稳定编号：源地址 → 数字，key 是 `env_<数字>`。
 *
 * 以前 key 是采集站在片源文件里的位置：删掉、注释掉、插入、挪动一行，后面每个站的 key 都跟着变。设备按 key
 * 记勾选、停用（测活的暂停）、画质、观看记录和续播进度，于是一台电视勾过的普通站，换了片源文件就可能指向另一个站，
 * 比如排在最后的 [18+] 站，普通搜索就会去问它。现在 key 跟着源地址走：
 * - 第一次启动（还没有编号文件）：编号就是今天的位置，各设备已经存下的 key 一个都不用改；
 * - 之后认得的地址一直用它的编号，不管别的行怎么删、注释、加、挪、重新启用；新地址拿一个从没用过的编号；
 *   删掉的地址也留在文件里，编号永不复用，所以设备存的 key 不会指向另一个站。
 * 编号文件：数据目录下的 source-keys.json（和共享观看历史的 data/ 一样），先写临时文件再改名。
 * 读不了（坏了、没权限）：照常给出采集站，这次按位置编号，日志里警告一次，文件不动（从不覆盖读不了的文件）。
 * 写不进去：照常给出采集站，编号只在这个进程里有效，日志里警告一次。每个进程只读一次文件。
 */

export interface KeyRegistry {
  version: 1;
  /** 下一个没用过的编号 */
  next: number;
  /** 规范化的源地址 → 编号（删掉的地址也留着） */
  sites: Record<string, number>;
}

export interface Placement {
  /** 和传入的地址一一对应的编号 */
  numbers: number[];
  registry: KeyRegistry;
  /** 编号文件要不要写（第一次、或有新地址） */
  changed: boolean;
}

/**
 * 给预置采集站编号（纯函数）。urls：去重后的地址（按片源文件里的顺序）；positions：每个地址第一次出现的位置
 * （今天的 key）；total：DEFAULT_SOURCES 里的条数（重复的也算，它们的位置编号也不再给别的站）。
 * registry 为 null：还没有编号文件，用今天的位置。
 */
export function placePresetSites(urls: readonly string[], positions: readonly number[], total: number, registry: KeyRegistry | null): Placement {
  if (!registry) {
    const sites: Record<string, number> = {};
    urls.forEach((u, i) => {
      sites[normalizeSourceUrl(u)] = positions[i];
    });
    const next = Math.max(total, ...positions.map((p) => p + 1), 0);
    return { numbers: [...positions], registry: { version: 1, next, sites }, changed: true };
  }
  const sites = { ...registry.sites };
  let next = registry.next;
  let changed = false;
  const numbers = urls.map((u) => {
    const k = normalizeSourceUrl(u);
    if (k in sites) return sites[k];
    sites[k] = next;
    next += 1;
    changed = true;
    return sites[k];
  });
  return { numbers, registry: { version: 1, next, sites }, changed };
}

/** 读到的编号文件对不对：版本 1、编号是不重复的非负整数；next 不够大就补上（不算坏） */
export function checkRegistry(raw: unknown): KeyRegistry | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Partial<KeyRegistry>;
  if (o.version !== 1 || !o.sites || typeof o.sites !== 'object' || Array.isArray(o.sites)) return null;
  const sites: Record<string, number> = {};
  const used = new Set<number>();
  for (const [u, n] of Object.entries(o.sites)) {
    if (!Number.isSafeInteger(n) || n < 0 || used.has(n) || !u) return null;
    used.add(n);
    sites[u] = n;
  }
  const max = Math.max(-1, ...used);
  const next = Number.isSafeInteger(o.next) && (o.next as number) > max ? (o.next as number) : max + 1;
  return { version: 1, next, sites };
}

// —— 服务端：读写编号文件（每个进程只读一次）——

interface Runtime {
  /** 读过的数据目录（测试里会换） */
  dir: string | null;
  /** 'ok'：有文件或还没有；'unreadable'：读不了，按位置编号、不写；'unwritable'：写不进去，只在内存里 */
  mode: 'ok' | 'unreadable' | 'unwritable';
  registry: KeyRegistry | null;
}

const G = globalThis as unknown as { __libretvSourceKeys?: Runtime };
const R = (): Runtime => (G.__libretvSourceKeys ??= { dir: null, mode: 'ok', registry: null });

const dataDir = () => process.env.LIBRETV_DATA_DIR || path.join(process.cwd(), 'data');
export const registryFile = (dir = dataDir()) => path.join(dir, 'source-keys.json');

function warn(what: string, err: unknown) {
  console.warn(`[LibreTV] 预置采集站编号文件 source-keys.json ${what}：`, err instanceof Error ? err.message : err);
}

function load(rt: Runtime, dir: string): void {
  rt.dir = dir;
  rt.mode = 'ok';
  rt.registry = null;
  let text: string;
  try {
    text = fs.readFileSync(registryFile(dir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return; // 第一次启动
    rt.mode = 'unreadable';
    warn('读不了，这次按片源文件里的位置编号，文件不动', err);
    return;
  }
  let reg: KeyRegistry | null = null;
  try {
    reg = checkRegistry(JSON.parse(text));
  } catch {
    reg = null;
  }
  if (!reg) {
    rt.mode = 'unreadable';
    warn('内容不对，这次按片源文件里的位置编号，文件不动', new Error('不是编号文件'));
    return;
  }
  rt.registry = reg;
}

function save(dir: string, reg: KeyRegistry): void {
  fs.mkdirSync(dir, { recursive: true });
  const file = registryFile(dir);
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(reg, null, 1));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/**
 * 预置采集站的编号（和 urls 一一对应）。`next build` 时不碰编号文件（按位置编号，构建不在 data/ 里留东西）。
 * 从不抛错：编号文件有问题时退回位置编号，或者只在内存里记。
 */
export function presetSiteNumbers(urls: readonly string[], positions: readonly number[], total: number): number[] {
  if (process.env.NEXT_PHASE === 'phase-production-build') return [...positions];
  const rt = R();
  const dir = dataDir();
  if (rt.dir !== dir) load(rt, dir);
  if (rt.mode === 'unreadable') return [...positions];
  const placed = placePresetSites(urls, positions, total, rt.registry);
  rt.registry = placed.registry;
  if (placed.changed && rt.mode === 'ok') {
    try {
      save(dir, placed.registry);
    } catch (err) {
      rt.mode = 'unwritable';
      warn('写不进去，编号这次只在内存里（新加的站重启后编号可能会变）', err);
    }
  }
  return placed.numbers;
}
