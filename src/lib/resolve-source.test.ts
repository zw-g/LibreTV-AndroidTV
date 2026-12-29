import { describe, expect, it } from 'vitest';
import { resolveSource } from './store';
import type { SourceConfig } from './types';

/**
 * 观看历史里的一条按它记下的源地址打开（N-c、F5）：这台设备同 key 的源换了地址（片源文件改过、列表挪了位置），
 * 或者那是别的设备记的 key，就按地址找这台设备的源；找不到用记录里的地址。
 */

const A = 'https://site-a.example/api.php/provide/vod';
const B = 'https://site-b.example/api.php/provide/vod';
const X = 'https://only-elsewhere.example/api.php/provide/vod';
const lists: { customAPIs: SourceConfig[]; envSources: SourceConfig[] } = {
  customAPIs: [{ key: 'custom_0', name: '自己加的', url: 'https://mine.example/api.php/provide/vod' }],
  envSources: [
    { key: 'env_3', name: 'B 站', url: B },
    { key: 'env_4', name: 'A 站', url: A },
  ],
};

describe('a history row opens on its own site (N-c, F5)', () => {
  it('the same key is another site on this device now: the source with the row’s address is used', () => {
    const s = resolveSource(lists, 'env_3', { url: A });
    expect({ key: s?.key, url: s?.url }).toEqual({ key: 'env_4', url: A });
  });

  it('no source of this device has the row’s address: the row’s address, under the row’s key', () => {
    const s = resolveSource(lists, 'env_3', { url: X, name: '共享过来的' });
    expect({ key: s?.key, url: s?.url, name: s?.name }).toEqual({ key: 'env_3', url: X, name: '共享过来的' });
  });

  it('the same key with the same address (a trailing slash aside), or no address given: this device’s source as before', () => {
    expect(resolveSource(lists, 'env_3', { url: `${B}/` })?.name).toBe('B 站');
    expect(resolveSource(lists, 'env_3')?.url).toBe(B);
    expect(resolveSource(lists, 'custom_0', { url: 'https://mine.example/api.php/provide/vod' })?.name).toBe('自己加的');
    expect(resolveSource(lists, 'env_9')).toBeUndefined();
  });
});
