import { describe, expect, it } from 'vitest';
import { pinyinKeys } from './live-pinyin';
import { buildSearchIndex, normText, searchChannels } from './live-search';

const section = (cat: string) =>
  cat.startsWith('local:') ? 'local' : cat.startsWith('lang:') ? 'other' : cat.startsWith('en-') ? 'en' : 'zh';

const CHANNELS = [
  { id: 'zh:cctv-1', name: 'CCTV-1 综合', cat: 'cctv' },
  { id: 'zh:cctv-5', name: 'CCTV-5 体育', cat: 'cctv' },
  { id: 'zh:cctv-5+', name: 'CCTV-5+ 体育赛事', cat: 'cctv' },
  { id: 'zh:湖南卫视', name: '湖南卫视', cat: 'satellite' },
  { id: 'zh:重庆卫视', name: '重庆卫视', cat: 'satellite' },
  { id: 'zh:河南卫视', name: '河南卫视', cat: 'satellite' },
  { id: 'zh:长沙新闻综合', name: '长沙新闻综合', cat: 'local:湖南' },
  { id: 'zh:凤凰卫视中文台', name: '凤凰卫视中文台', cat: 'hktw' },
  { id: 'en:cnn', name: 'CNN', cat: 'en-news' },
  { id: 'en:cnnheadlines', name: 'CNN Headlines', cat: 'en-news' },
  { id: 'en:cbsnews247', name: 'CBS News 24/7', cat: 'en-news' },
  { id: 'en:nbcnewsnow', name: 'NBC News NOW', cat: 'en-news' },
  { id: 'spa:cnnenespanol', name: 'CNN en Español', cat: 'lang:spa' },
].map((c) => ({ ...c, py: pinyinKeys(c.name) }));

const index = buildSearchIndex(CHANNELS, section);
const names = (q: string, fav?: string[]) =>
  searchChannels(index, q, { favorites: fav ? new Set(fav) : undefined }).ids.map(
    (id) => CHANNELS.find((c) => c.id === id)!.name
  );

describe('拼音搜索键', () => {
  it('首字母和全拼都有', () => {
    const k = pinyinKeys('湖南卫视')!;
    expect(k).toContain('hnws');
    expect(k).toContain('hunanweishi');
  });
  it('多音字按词判断，另一个读音也能搜到', () => {
    expect(pinyinKeys('重庆卫视')).toEqual(expect.arrayContaining(['cqws', 'chongqingweishi', 'zqws']));
    expect(pinyinKeys('长沙新闻综合')).toEqual(expect.arrayContaining(['csxwzh', 'changshaxinwenzonghe']));
  });
  it('英文数字原样保留，纯英文台不给拼音键', () => {
    expect(pinyinKeys('CCTV-5+ 体育赛事')).toEqual(expect.arrayContaining(['cctv5tyss', 'cctv5tiyusaishi']));
    expect(pinyinKeys('CNN Headlines')).toBeUndefined();
  });
});

describe('搜台', () => {
  it('拼音首字母', () => {
    expect(names('hnws')[0]).toBe('湖南卫视');
    expect(names('cqws')[0]).toBe('重庆卫视');
    expect(names('fhws')[0]).toBe('凤凰卫视中文台');
  });
  it('全拼前缀', () => {
    expect(names('hunan')[0]).toBe('湖南卫视');
    expect(names('henan')[0]).toBe('河南卫视');
  });
  it('拼音开头和英文台名开头同一档：中文卫视排在英文名的同一个台前面', () => {
    const extra = [...CHANNELS, { id: 'zh:hunantv', name: 'Hunan TV', cat: 'zh-other', py: undefined }];
    const idx = buildSearchIndex(extra, section);
    const ids = searchChannels(idx, 'hunan').ids;
    expect(ids.indexOf('zh:湖南卫视')).toBeLessThan(ids.indexOf('zh:hunantv'));
  });
  it('台号：cctv5 先出体育，再出体育赛事', () => {
    expect(names('cctv5')).toEqual(['CCTV-5 体育', 'CCTV-5+ 体育赛事']);
    expect(names('cctv1')[0]).toBe('CCTV-1 综合');
  });
  it('英文：完全一样的排第一，中文 / 英文在其他语言前面', () => {
    expect(names('cnn')).toEqual(['CNN', 'CNN Headlines', 'CNN en Español']);
  });
  it('英文台名里的某个词', () => {
    expect(names('news')).toEqual(expect.arrayContaining(['CBS News 24/7', 'NBC News NOW']));
  });
  it('拼音里包含（中间几个字）', () => {
    expect(names('tyss')).toEqual(['CCTV-5+ 体育赛事']);
  });
  it('收藏的排在同一档前面', () => {
    // CBS News 24/7 和 NBC News NOW 都是「某个词开头一样」那一档：收藏了 NBC 就排它在前
    expect(names('news').slice(0, 2)).toEqual(['CBS News 24/7', 'NBC News NOW']);
    expect(names('news', ['en:nbcnewsnow']).slice(0, 2)).toEqual(['NBC News NOW', 'CBS News 24/7']);
    // 不同档之间不受影响：完全一样的「CNN」还是第一
    expect(names('cnn', ['en:cnnheadlines'])[0]).toBe('CNN');
  });
  it('空查询 / 只有符号：没有结果', () => {
    expect(names('')).toEqual([]);
    expect(normText(' -+ ')).toBe('');
  });
});
