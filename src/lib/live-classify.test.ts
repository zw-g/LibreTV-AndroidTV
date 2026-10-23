import { describe, expect, it } from 'vitest';
import { cctvChannel, classifyChannel, cleanName, englishCategory, provinceOf } from './live-classify';

const zhList = 'https://raw.githubusercontent.com/vbskycn/iptv/master/tv/iptv4.m3u';
const pluto = 'https://raw.githubusercontent.com/BuddyChewChew/app-m3u-generator/main/playlists/plutotv_all.m3u';
const iptvOrg = 'https://iptv-org.github.io/iptv/index.m3u';

const zh = (name: string, group = '') => classifyChannel({ name, group, url: 'http://1.2.3.4/a.m3u8', srcUrl: zhList });

describe('cleanName', () => {
  it('去掉画质、地区限制、来源这类尾巴', () => {
    expect(cleanName('ABC News Live (1080p) [Geo-blocked]')).toBe('ABC News Live');
    expect(cleanName('睛彩广场舞「移动」')).toBe('睛彩广场舞');
    expect(cleanName('湖南卫视 高清')).toBe('湖南卫视');
    expect(cleanName('Kanali 7 Ⓢ')).toBe('Kanali 7');
  });
  it('有意义的括号保留', () => {
    expect(cleanName('BSTV (Hong Kong) (576p)')).toBe('BSTV (Hong Kong)');
  });
});

describe('央视', () => {
  it('各种写法统一成「CCTV-n 名称」，按台号排', () => {
    expect(cctvChannel('CCTV1')?.display).toBe('CCTV-1 综合');
    expect(cctvChannel('CCTV-5+体育赛事')?.display).toBe('CCTV-5+ 体育赛事');
    expect(cctvChannel('cctv 13 新闻')?.display).toBe('CCTV-13 新闻');
    expect(cctvChannel('CCTV4K')?.display).toBe('CCTV-4K 超高清');
    expect(cctvChannel('CCTV-2')!.order).toBeLessThan(cctvChannel('CCTV-10')!.order);
    expect(cctvChannel('CCTV-99')).toBeUndefined();
  });
  it('同一个台的不同写法合并成一个频道', () => {
    expect(zh('CCTV1').key).toBe(zh('CCTV-1综合').key);
    expect(zh('CCTV-1 高清').key).toBe(zh('CCTV1').key);
  });
});

describe('中文分类', () => {
  it('卫视按人气排，湖南卫视在最前', () => {
    const hn = zh('湖南卫视');
    expect(hn.cat).toBe('satellite');
    expect(hn.order).toBeLessThan(zh('西藏卫视').order);
  });
  it('港澳台 / 体育 / 少儿 / 春晚', () => {
    expect(zh('翡翠台').cat).toBe('hktw');
    expect(zh('凤凰资讯').cat).toBe('hktw');
    expect(zh('五星体育').cat).toBe('zh-sports');
    expect(zh('金鹰卡通').cat).toBe('zh-kids');
    expect(zh('春晚1987').cat).toBe('zh-gala');
  });
  it('县市台归到所在省份（名字里没写省，看分组）', () => {
    expect(zh('杭州综合').cat).toBe('local:浙江');
    expect(zh('衢江新闻综合', '☘️浙江频道').cat).toBe('local:浙江');
    expect(zh('湖南张家界天门山西线玻璃栈道').cat).toBe('local:湖南');
  });
  it('省份：取名字里最早出现的地名', () => {
    expect(provinceOf('湖南张家界天门山西线')).toBe('湖南');
    expect(provinceOf('石家庄生活')).toBe('河北');
  });
});

describe('剔除', () => {
  it('网页碎片、更新时间、YouTube、成人', () => {
    expect(zh('div>').exclude).toBeTruthy();
    expect(zh('更新时间: 2026-10-23 06:47:52').exclude).toBeTruthy();
    expect(classifyChannel({ name: 'Some TV', url: 'https://www.youtube.com/watch?v=x', srcUrl: iptvOrg }).exclude).toBeTruthy();
    expect(classifyChannel({ name: 'XXX Channel', group: 'XXX', url: 'https://a.com/x.m3u8', srcUrl: iptvOrg }).exclude).toBe('成人');
  });
});

describe('英文', () => {
  it('FAST 服务的类型映射到固定分类', () => {
    expect(englishCategory('True Crime')).toBe('en-crime');
    expect(englishCategory('National News')).toBe('en-news');
    expect(englishCategory('Sports On Now')).toBe('en-sports');
    expect(englishCategory('Movies;Series')).toBe('en-movies');
    expect(englishCategory('Kids')).toBe('en-kids');
    expect(englishCategory('Daytime + Game Shows')).toBe('en-reality');
  });
  it('Pluto 美国台：用元数据里的类型', () => {
    const c = classifyChannel(
      { name: 'FailArmy', group: 'United States', tvgId: 'abc', url: 'https://jmp2.uk/plu-abc.m3u8', srcUrl: pluto },
      { fast: new Map([['abc', { region: 'us', genre: 'Comedy' }]]) }
    );
    expect(c.lang).toBe('en');
    expect(c.cat).toBe('en-comedy');
  });
  it('Pluto 西班牙地区的同名台归到西班牙语，不混进英文', () => {
    const c = classifyChannel(
      { name: 'FailArmy', group: 'Spain', tvgId: 'es1', url: 'https://jmp2.uk/plu-es1.m3u8', srcUrl: pluto },
      { fast: new Map([['es1', { region: 'es', genre: 'Comedia' }]]) }
    );
    expect(c.lang).toBe('spa');
    expect(c.cat).toBe('lang:spa');
  });
  it('名字就能看出类型的', () => {
    const c = classifyChannel({ name: 'CBS News 24/7', group: 'General', url: 'https://a.com/x.m3u8', srcUrl: pluto });
    expect(c.cat).toBe('en-news');
  });
});
