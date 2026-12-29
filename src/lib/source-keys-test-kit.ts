/**
 * 预置采集站编号（source-keys.json）测试用的小工具：一个像家里那样的片源文件（地址都是编出来的）、
 * 片源文件 → DEFAULT_SOURCES（用仓库里的 parse-sources.js，和 scripts/home-server.mjs 一样）、服务端重启。
 * 每个服务端有自己的数据目录（LIBRETV_DATA_DIR 指向 mkdtemp 的目录），不在仓库的 data/ 里留东西。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEnvSources } from './env-sources';
import type { SourceConfig } from './types';

export const NORMAL = 25;
export const ADULT = 11;
export const normalLine = (i: number) => `普通站${i} https://vod${i}.example.com/api.php/provide/vod`;
export const adultLine = (i: number) => `[18+] 成人站${i} https://adult${i}.example.net/api.php/provide/vod`;

/** 像家里那样的片源文件：25 个普通站在前，11 个 [18+] 站排在最后（env_0…env_24 普通，env_25…env_35 是 18+） */
export const householdLines = (): string[] => [
  ...Array.from({ length: NORMAL }, (_, i) => normalLine(i)),
  ...Array.from({ length: ADULT }, (_, i) => adultLine(i)),
];

export const urlOf = (line: string): string => (line.match(/https?:\/\/\S+/) as RegExpMatchArray)[0];
export const envKeys = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `env_${from + i}`);

export interface TestServer {
  home: string;
  dataDir: string;
  /** 换片源文件并重启服务端，返回它给设备的预置站（/api/status 的 defaultSources） */
  serve(lines: string[]): SourceConfig[];
  /** 直接给 DEFAULT_SOURCES（手写的 JSON，可以有重复地址）并重启 */
  serveJson(list: unknown[]): SourceConfig[];
  /** 服务端重启：进程里记的编号文件内容清掉，下次重新读 */
  restart(): void;
  cleanup(): void;
}

export function makeServer(): TestServer {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ltv-source-keys-'));
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir);
  process.env.LIBRETV_DATA_DIR = dataDir;
  const restart = () => {
    delete (globalThis as Record<string, unknown>).__libretvSourceKeys;
  };
  const serveJson = (list: unknown[]) => {
    process.env.DEFAULT_SOURCES = JSON.stringify(list);
    restart();
    return getEnvSources();
  };
  return {
    home,
    dataDir,
    restart,
    serveJson,
    serve(lines) {
      const file = path.join(home, 'sources.txt');
      fs.writeFileSync(file, lines.join('\n') + '\n');
      const out = execFileSync(process.execPath, [path.join(process.cwd(), 'parse-sources.js'), file], { encoding: 'utf8' });
      return serveJson(JSON.parse(out.split('\n')[0]) as unknown[]);
    },
    cleanup() {
      restart();
      delete process.env.LIBRETV_DATA_DIR;
      delete process.env.DEFAULT_SOURCES;
      try {
        fs.chmodSync(dataDir, 0o755);
      } catch {
        /* 已经删了 */
      }
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}
