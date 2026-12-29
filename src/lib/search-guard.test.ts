import { describe, expect, it } from 'vitest';
import { adultUrlsOf, isAdultSource, splitAdultSources } from './search-guard';

/** 普通搜索的 18+ 守卫：成人内容过滤开着时，不管勾了什么，标了 18+ 的源都不问 */

const PRESET = [
  { key: 'env_0', name: '普通', url: 'https://plain.example.com/api.php/provide/vod' },
  { key: 'env_1', name: '成人', url: 'https://adult.example.net/api.php/provide/vod', isAdult: true },
];
const ADULT_URLS = adultUrlsOf(PRESET);

describe('search-guard', () => {
  it('过滤开着：源自己标了 18+ 的、地址是预置 18+ 站的（不管 key 和 isAdult 怎么写）都放进 skipped，其余照原顺序', () => {
    const sent = [
      { key: 'env_24', url: 'https://adult.example.net/api.php/provide/vod/' },
      { key: 'env_0', url: 'https://plain.example.com/api.php/provide/vod' },
      { key: 'custom_0', url: 'https://custom.example.org/api.php/provide/vod', isAdult: true },
      { key: 'sub_x_1', url: 'https://other.example.org/api.php/provide/vod' },
    ];
    const { keep, skipped } = splitAdultSources(sent, true, ADULT_URLS);
    expect(keep.map((s) => s.key)).toEqual(['env_0', 'sub_x_1']);
    expect(skipped.map((s) => s.key)).toEqual(['env_24', 'custom_0']);
  });

  it('过滤关着（18+ 专区里抢线）：原样都问', () => {
    const sent = [PRESET[1], PRESET[0]];
    expect(splitAdultSources(sent, false, ADULT_URLS)).toEqual({ keep: sent, skipped: [] });
  });

  it('没有预置站列表时只看源自己标的 isAdult；地址比较去掉首尾空白和结尾的 /', () => {
    expect(isAdultSource({ url: 'https://adult.example.net/api.php/provide/vod' })).toBe(false);
    expect(isAdultSource({ url: 'https://x.example.org', isAdult: true })).toBe(true);
    expect(isAdultSource({ url: ' https://adult.example.net/api.php/provide/vod// ' }, ADULT_URLS)).toBe(true);
    expect(adultUrlsOf([{ url: 'https://a.example.com/', isAdult: true }, { url: 'https://b.example.com' }])).toEqual(
      new Set(['https://a.example.com'])
    );
  });
});
