import { describe, expect, it } from 'vitest';
import { adultCategoryOf, isBlockedCategory, isBlockedTitle } from './adult-catalog';

describe('18+ 专区：高风险内容一律不收', () => {
  it('分类名：未成年 / 偷拍 / 强奸 / 乱伦 / 动漫 / 换脸 / 网曝 等整类不要', () => {
    for (const name of [
      '萝莉少女', '少女萝莉', '学生校园', '可爱学生', '淫乱学生妹', '少女破处', '童颜巨乳', '福利姬',
      '强奸乱伦', '暴力强奸', '欺辱凌辱', '家庭乱伦', '国产乱伦', '熟女乱伦',
      '自拍偷拍', '偷拍自拍', '街拍偷拍', '国产盗摄', '监控摄像头',
      '卡通动漫', '成人动漫', '3D动漫', '同人动漫', '禁漫', '卡通漫画',
      'AI换脸', '明星换脸', '人兽性交', '人兽典藏', '网曝门', '网爆黑料', '黑料吃瓜', '网红流出',
      '国产自拍', '网友自拍', '素人自拍', '国产裸聊', '探花嫖娼', '91探花', '嫖妓全过程', '重口味', '重咸口味',
    ]) {
      expect(isBlockedCategory(name), name).toBe(true);
      expect(adultCategoryOf(name), name).toBeNull();
    }
  });
  it('片名：命中高风险关键词的单条也剔掉', () => {
    expect(isBlockedTitle('某某 校服 合集')).toBe(true);
    expect(isBlockedTitle('JK 制服')).toBe(true);
    expect(isBlockedTitle('偷拍 某酒店')).toBe(true);
    expect(isBlockedTitle('Teen something')).toBe(true);
    expect(isBlockedTitle('某女优 新作 中文字幕')).toBe(false);
    // 英文单词里的 jk 不算
    expect(isBlockedTitle('JKLMNO')).toBe(false);
    // 「幼」：幼女 / 幼齿等一律剔掉；幼师 / 幼稚是成年人语境，不误伤
    expect(isBlockedTitle('某某幼')).toBe(true);
    expect(isBlockedTitle('幼师 某某')).toBe(false);
  });
});

describe('18+ 专区：各站分类归到统一分类', () => {
  it('按分类名归类', () => {
    expect(adultCategoryOf('中文字幕')).toBe('cnsub');
    expect(adultCategoryOf('日韩无码')).toBe('uncen');
    expect(adultCategoryOf('HEYZO')).toBe('uncen');
    expect(adultCategoryOf('日本有码')).toBe('jav');
    expect(adultCategoryOf('AV明星')).toBe('jav');
    expect(adultCategoryOf('欧美性爱')).toBe('west');
    expect(adultCategoryOf('欧美无码')).toBe('west');
    expect(adultCategoryOf('麻豆传媒')).toBe('studio');
    expect(adultCategoryOf('天美传媒')).toBe('studio');
    expect(adultCategoryOf('三级伦理')).toBe('cat3');
    expect(adultCategoryOf('女同性恋')).toBe('lgbt');
    expect(adultCategoryOf('人妖系列')).toBe('lgbt');
    expect(adultCategoryOf('美女主播')).toBe('cam');
    expect(adultCategoryOf('熟女人妻')).toBe('milf');
    expect(adultCategoryOf('巨乳美乳')).toBe('busty');
    expect(adultCategoryOf('制服丝袜')).toBe('uniform');
    expect(adultCategoryOf('SM调教')).toBe('group');
    expect(adultCategoryOf('台湾辣妹')).toBe('asia');
    expect(adultCategoryOf('国产精品')).toBe('cn');
  });
  it('认不出的归「精选 · 其他」', () => {
    expect(adultCategoryOf('精品推荐')).toBe('other');
  });
});
