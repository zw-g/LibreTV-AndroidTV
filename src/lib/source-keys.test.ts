import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { getEnvSources } from './env-sources';
import { envKeys, householdLines, makeServer, normalLine, urlOf, type TestServer } from './source-keys-test-kit';
import type { SourceConfig } from './types';

/**
 * 预置采集站的 key 跟着源地址走：数据目录下的 source-keys.json 记「源地址 → 编号」，key 是 env_<编号>。
 * 以前 key 是站在片源文件里的位置，删、注释、加、挪一行，后面的站 key 全跟着变。
 */

let srv: TestServer;
let warn: MockInstance;

beforeEach(() => {
  srv = makeServer();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.NEXT_PHASE;
  srv.cleanup();
});

const registryFile = () => path.join(srv.dataDir, 'source-keys.json');
const keyByUrl = (list: SourceConfig[]) => new Map(list.map((s) => [s.url, s.key]));
/** 日志里关于编号文件的警告条数 */
const registryWarnings = () => warn.mock.calls.filter((c) => String(c[0]).includes('source-keys.json')).length;

describe('预置采集站的 key 跟着源地址走（source-keys.json）', () => {
  it('第一次启动（还没有编号文件）：key 就是今天的位置 env_0…env_35，编号文件照这个记下来，重启后不变', () => {
    const lines = householdLines();
    const list = srv.serve(lines);
    expect(list.map((s) => s.key)).toEqual(envKeys(0, 35));
    expect(list.filter((s) => s.isAdult).map((s) => s.key)).toEqual(envKeys(25, 35));
    const reg = JSON.parse(fs.readFileSync(registryFile(), 'utf8'));
    expect(reg.sites).toEqual(Object.fromEntries(lines.map((l, i) => [urlOf(l), i])));
    expect(reg.next).toBe(36);
    expect(srv.serve(lines).map((s) => s.key)).toEqual(envKeys(0, 35));
  });

  it.each([
    ['删掉', (lines: string[]) => lines.filter((_, i) => i !== 20)],
    ['注释掉', (lines: string[]) => lines.map((l, i) => (i === 20 ? `# ${l}` : l))],
  ])('18+ 那段上面的一行普通站%s：别的站 key 都不变，env_24 还是普通站，没有一个 key 换了站', (_, edit) => {
    const lines = householdLines();
    const before = keyByUrl(srv.serve(lines));
    const after = srv.serve(edit(lines));
    expect(after).toHaveLength(35);
    for (const s of after) expect(s.key).toBe(before.get(s.url));
    expect(after.find((s) => s.key === 'env_20')).toBeUndefined();
    expect(after.find((s) => s.key === 'env_24')?.isAdult).toBe(false);
    expect(after.filter((s) => s.isAdult).map((s) => s.key)).toEqual(envKeys(25, 35));
  });

  it('中间加一行：原来的站 key 不变，新站拿一个没用过的编号；拿掉它再加别的，编号也不重复用', () => {
    const lines = householdLines();
    const before = keyByUrl(srv.serve(lines));
    const added = [...lines.slice(0, 10), normalLine(90), ...lines.slice(10)];
    const after = srv.serve(added);
    for (const s of after) if (s.url !== urlOf(normalLine(90))) expect(s.key).toBe(before.get(s.url));
    expect(after.find((s) => s.url === urlOf(normalLine(90)))?.key).toBe('env_36');
    const again = srv.serve([...lines.slice(0, 10), normalLine(91), ...lines.slice(10)]);
    expect(again.find((s) => s.url === urlOf(normalLine(91)))?.key).toBe('env_37');
    for (const s of again) if (s.url !== urlOf(normalLine(91))) expect(s.key).toBe(before.get(s.url));
  });

  it('挪动顺序（整个倒过来、18+ 那段挪到最前）：key 跟着站走', () => {
    const lines = householdLines();
    const before = keyByUrl(srv.serve(lines));
    for (const moved of [[...lines].reverse(), [...lines.slice(25), ...lines.slice(0, 25)]]) {
      const after = srv.serve(moved);
      expect(after).toHaveLength(36);
      for (const s of after) expect(s.key).toBe(before.get(s.url));
    }
  });

  it('注释掉的站重新启用（去掉行首 #，名字里留着 [已停用：…]）：拿回原来的 key，期间新加的站也不变', () => {
    const lines = householdLines();
    const before = keyByUrl(srv.serve(lines));
    const out = srv.serve([...lines.map((l, i) => (i === 20 ? `# ${l}` : l)), normalLine(92)]);
    for (const s of out) if (before.has(s.url)) expect(s.key).toBe(before.get(s.url));
    const added = out.find((s) => s.url === urlOf(normalLine(92)))?.key;
    expect(added).toBe('env_36');
    const reenabled = lines.map((l, i) => (i === 20 ? l.replace('普通站20 ', '普通站20 [已停用：超时] ') : l));
    const after = srv.serve([...reenabled, normalLine(92)]);
    expect(after.find((s) => s.url === urlOf(lines[20]))?.key).toBe('env_20');
    expect(after.find((s) => s.url === urlOf(normalLine(92)))?.key).toBe(added);
    for (const s of after) if (before.has(s.url)) expect(s.key).toBe(before.get(s.url));
  });

  it('同一个地址写了两次（手写的 DEFAULT_SOURCES）：只算一个站、一个 key；有一次标了 18+ 就是 18+；第二个位置也不再给别的站', () => {
    const dup = 'https://dup.example.com/api.php/provide/vod';
    const list = srv.serveJson([
      { name: '甲', url: dup },
      { name: '乙', url: 'https://b.example.com/api.php/provide/vod' },
      { name: '甲又一次', url: dup + '/', isAdult: true },
    ]);
    expect(list.map((s) => [s.key, s.url, s.isAdult])).toEqual([
      ['env_0', dup, true],
      ['env_1', 'https://b.example.com/api.php/provide/vod', false],
    ]);
    const more = srv.serveJson([
      { name: '甲', url: dup },
      { name: '乙', url: 'https://b.example.com/api.php/provide/vod' },
      { name: '甲又一次', url: dup + '/', isAdult: true },
      { name: '丙', url: 'https://c.example.com/api.php/provide/vod' },
    ]);
    expect(more.map((s) => s.key)).toEqual(['env_0', 'env_1', 'env_3']);
  });

  it.each([
    ['内容坏了', () => fs.writeFileSync(registryFile(), '{"version":1,"sites":'), () => {}],
    ['没有读权限', () => fs.chmodSync(registryFile(), 0o000), () => fs.chmodSync(registryFile(), 0o644)],
  ])('编号文件读不了（%s）：照常给出采集站（这次按位置），日志只警告一次，不崩，文件不动', (_, breakIt, unbreak) => {
    const lines = householdLines();
    srv.serve(lines);
    // 弄坏之后的字节（没有读权限的那种先恢复权限读一下再拿走权限），最后要原样还在
    breakIt();
    unbreak();
    const bytes = fs.readFileSync(registryFile());
    breakIt();
    const list = srv.serve(lines.filter((_, i) => i !== 20));
    expect(list.map((s) => s.key)).toEqual(envKeys(0, 34));
    for (let i = 0; i < 3; i++) expect(getEnvSources()).toHaveLength(35);
    expect(registryWarnings()).toBe(1);
    unbreak();
    expect(fs.readFileSync(registryFile()).equals(bytes)).toBe(true);
  });

  it('编号文件写不进去（数据目录只读）：照常给出采集站，日志只警告一次，不崩；已有的编号照用，新站这次只记在内存里', () => {
    const lines = householdLines();
    fs.chmodSync(srv.dataDir, 0o555);
    expect(srv.serve(lines).map((s) => s.key)).toEqual(envKeys(0, 35));
    for (let i = 0; i < 3; i++) expect(getEnvSources()).toHaveLength(36);
    expect(registryWarnings()).toBe(1);
    expect(fs.existsSync(registryFile())).toBe(false);

    fs.chmodSync(srv.dataDir, 0o755);
    srv.serve(lines);
    const bytes = fs.readFileSync(registryFile());
    fs.chmodSync(srv.dataDir, 0o555);
    warn.mockClear();
    const after = srv.serve([...lines.filter((_, i) => i !== 20), normalLine(93)]);
    expect(after.find((s) => s.url === urlOf(lines[24]))?.key).toBe('env_24');
    expect(after.find((s) => s.url === urlOf(normalLine(93)))?.key).toBe('env_36');
    expect(getEnvSources().find((s) => s.url === urlOf(normalLine(93)))?.key).toBe('env_36');
    expect(registryWarnings()).toBe(1);
    expect(fs.readFileSync(registryFile()).equals(bytes)).toBe(true);
  });

  it('每个进程只读一次编号文件，不是每个请求都读', () => {
    const lines = householdLines();
    srv.serve(lines);
    const read = vi.spyOn(fs, 'readFileSync');
    srv.restart();
    for (let i = 0; i < 5; i++) expect(getEnvSources()).toHaveLength(36);
    expect(read.mock.calls.filter((c) => String(c[0]).endsWith('source-keys.json'))).toHaveLength(1);
  });

  it('构建时（next build）不碰编号文件；服务端第一次给出采集站时才记下来', () => {
    process.env.NEXT_PHASE = 'phase-production-build';
    expect(srv.serve(householdLines()).map((s) => s.key)).toEqual(envKeys(0, 35));
    expect(fs.readdirSync(srv.dataDir)).toEqual([]);
    delete process.env.NEXT_PHASE;
    srv.restart();
    expect(getEnvSources()).toHaveLength(36);
    expect(fs.readdirSync(srv.dataDir)).toEqual(['source-keys.json']);
  });
});
