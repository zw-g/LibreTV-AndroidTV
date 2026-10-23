/**
 * 直播频道整理（纯函数，供服务端频道库 live-catalog.ts 使用）：
 * - 清洗台名（去掉 (1080p)、[Geo-blocked]、emoji、「移动」之类的尾巴）；
 * - 判断语言（中文 / 英文 / 其他语言），归到固定的几类里；
 * - 生成合并键：不同列表里的同一个台合成一个频道，多条地址互为备用线路；
 * - 剔除明显不是频道的条目（成人、更新时间、网页注释、YouTube 等播不了的）。
 */

export interface ClassifyInput {
  name: string;
  group?: string;
  tvgId?: string;
  url: string;
  /** 所属 M3U 列表的地址 */
  srcUrl: string;
}

export interface ClassifyMeta {
  /** iptv-org 频道：id（不含 @feed）→ 国家 / 分类 / 是否成人 */
  iptvChannels?: Map<string, { country: string; categories: string[]; nsfw: boolean }>;
  /** iptv-org 语言：「频道id@feed」或「频道id」（主 feed）→ ISO 639-3 语言 */
  iptvLangs?: Map<string, string[]>;
  /** FAST 服务（Pluto / Samsung / Roku / Tubi / Plex）频道 id → 地区、类型 */
  fast?: Map<string, { region?: string; genre?: string }>;
  /** 英文台名（归一化）→ 类型：给没写类型的台（Plex 等）借用同名台的类型 */
  nameGenre?: Map<string, string>;
}

export interface Classified {
  /** 合并键：同一个台（同语言、同名）的多个地址合成一个频道 */
  key: string;
  /** 显示名 */
  name: string;
  /** 语言：zh / en / ISO 639-3（其他语言）/ xx（不明） */
  lang: string;
  /** 分类 id（见 CATEGORY_DEFS） */
  cat: string;
  /** 分类内的固定排序权重（越小越靠前；没有固定顺序的为 1000） */
  order: number;
  /** 不收录的原因（有值即剔除） */
  exclude?: string;
}

/** 笼统的分类：同一个台的多条线路分类不一致时，优先采用更具体的那个 */
export const GENERIC_CATS = new Set(['en-general', 'en-ent', 'en-other', 'zh-other', 'local:其他']);

export interface CategoryDef {
  id: string;
  label: string;
  section: 'zh' | 'local' | 'en' | 'other';
}

/** 分区顺序 */
export const SECTION_LABEL: Record<CategoryDef['section'], string> = {
  zh: '中文',
  local: '地方台',
  en: '英文',
  other: '其他语言',
};

const ZH_CATS: Array<[string, string]> = [
  ['cctv', '央视'],
  ['satellite', '卫视'],
  ['hktw', '港澳台'],
  ['zh-movie', '电影 · 剧场'],
  ['zh-sports', '体育'],
  ['zh-kids', '少儿'],
  ['zh-gala', '春晚'],
  ['zh-other', '其他中文'],
];

const EN_CATS: Array<[string, string]> = [
  ['en-news', '新闻'],
  ['en-sports', '体育'],
  ['en-movies', '电影'],
  ['en-series', '剧集'],
  ['en-reality', '真人秀'],
  ['en-crime', '犯罪 · 悬疑'],
  ['en-comedy', '喜剧'],
  ['en-kids', '少儿 · 动画'],
  ['en-docs', '纪录 · 科学'],
  ['en-life', '生活 · 美食'],
  ['en-music', '音乐'],
  ['en-ent', '综合娱乐'],
  ['en-general', '综合台'],
  ['en-other', '其他'],
];

export const PROVINCES = [
  '北京', '天津', '河北', '山西', '内蒙古', '辽宁', '吉林', '黑龙江', '上海', '江苏', '浙江', '安徽', '福建', '江西',
  '山东', '河南', '湖北', '湖南', '广东', '广西', '海南', '重庆', '四川', '贵州', '云南', '西藏', '陕西', '甘肃',
  '青海', '宁夏', '新疆',
] as const;

/** 常见城市 → 省份（地方台名里多半只有城市名） */
const CITY_PROVINCE: Record<string, string> = {
  杭州: '浙江', 宁波: '浙江', 温州: '浙江', 绍兴: '浙江', 金华: '浙江', 台州: '浙江', 嘉兴: '浙江', 湖州: '浙江', 丽水: '浙江', 衢州: '浙江', 舟山: '浙江', 义乌: '浙江',
  南京: '江苏', 苏州: '江苏', 无锡: '江苏', 常州: '江苏', 徐州: '江苏', 扬州: '江苏', 南通: '江苏', 镇江: '江苏', 泰州: '江苏', 盐城: '江苏', 淮安: '江苏', 连云港: '江苏', 宿迁: '江苏', 昆山: '江苏', 江阴: '江苏',
  广州: '广东', 深圳: '广东', 佛山: '广东', 东莞: '广东', 珠海: '广东', 汕头: '广东', 惠州: '广东', 中山: '广东', 江门: '广东', 湛江: '广东', 茂名: '广东', 梅州: '广东', 揭阳: '广东', 清远: '广东', 南方: '广东', 珠江: '广东', 岭南: '广东', 大湾区: '广东',
  成都: '四川', 绵阳: '四川', 乐山: '四川', 宜宾: '四川', 南充: '四川', 峨眉: '四川',
  武汉: '湖北', 宜昌: '湖北', 襄阳: '湖北', 荆州: '湖北', 十堰: '湖北', 黄石: '湖北',
  长沙: '湖南', 株洲: '湖南', 湘潭: '湖南', 衡阳: '湖南', 岳阳: '湖南', 常德: '湖南', 金鹰: '湖南', 芒果: '湖南',
  郑州: '河南', 洛阳: '河南', 开封: '河南', 新乡: '河南', 南阳: '河南', 安阳: '河南', 商丘: '河南', 许昌: '河南', 平顶山: '河南', 焦作: '河南', 信阳: '河南', 周口: '河南', 驻马店: '河南', 濮阳: '河南', 漯河: '河南', 三门峡: '河南', 鹤壁: '河南',
  济南: '山东', 青岛: '山东', 烟台: '山东', 潍坊: '山东', 临沂: '山东', 淄博: '山东', 济宁: '山东', 威海: '山东', 泰安: '山东', 齐鲁: '山东',
  西安: '陕西', 宝鸡: '陕西', 咸阳: '陕西', 延安: '陕西', 汉中: '陕西', 榆林: '陕西',
  沈阳: '辽宁', 大连: '辽宁', 鞍山: '辽宁', 抚顺: '辽宁', 锦州: '辽宁', 丹东: '辽宁',
  哈尔滨: '黑龙江', 大庆: '黑龙江', 齐齐哈尔: '黑龙江', 牡丹江: '黑龙江', 佳木斯: '黑龙江',
  长春: '吉林', 延边: '吉林', 四平: '吉林', 松原: '吉林', 通化: '吉林',
  石家庄: '河北', 唐山: '河北', 保定: '河北', 邯郸: '河北', 廊坊: '河北', 沧州: '河北', 秦皇岛: '河北', 衡水: '河北', 邢台: '河北', 张家口: '河北', 承德: '河北',
  太原: '山西', 大同: '山西', 运城: '山西', 长治: '山西', 晋城: '山西', 临汾: '山西', 晋中: '山西', 黄河: '山西',
  合肥: '安徽', 芜湖: '安徽', 蚌埠: '安徽', 安庆: '安徽', 黄山: '安徽', 阜阳: '安徽', 马鞍山: '安徽', 淮南: '安徽', 六安: '安徽',
  福州: '福建', 厦门: '福建', 泉州: '福建', 漳州: '福建', 莆田: '福建', 东南: '福建', 海峡: '福建',
  南昌: '江西', 九江: '江西', 赣州: '江西', 景德镇: '江西', 上饶: '江西',
  南宁: '广西', 桂林: '广西', 柳州: '广西', 北海: '广西',
  海口: '海南', 三亚: '海南', 三沙: '海南',
  贵阳: '贵州', 遵义: '贵州',
  昆明: '云南', 大理: '云南', 西双版纳: '云南',
  兰州: '甘肃', 天水: '甘肃',
  西宁: '青海',
  银川: '宁夏',
  乌鲁木齐: '新疆', 兵团: '新疆',
  拉萨: '西藏', 康巴: '四川',
  呼和浩特: '内蒙古', 包头: '内蒙古', 鄂尔多斯: '内蒙古', 内蒙: '内蒙古',
  第一财经: '上海', 哈哈炫动: '上海', 五星体育: '上海', 纪实人文: '上海', 东方影视: '上海', 上视: '上海',
  BRTV: '北京', 卡酷: '北京',
  天津卫视: '天津',
  重庆卫视: '重庆',
};

/** 地方台按省份分类：local:浙江 …；数量太少的省份由 live-catalog 合并进 local:其他 */
export function localCatId(province: string): string {
  return `local:${province}`;
}

const OTHER_LANG_LABEL: Record<string, string> = {
  spa: '西班牙语', por: '葡萄牙语', fra: '法语', deu: '德语', ita: '意大利语', kor: '韩语', jpn: '日语', rus: '俄语',
  ara: '阿拉伯语', hin: '印度', vie: '越南语', tha: '泰语', ind: '印尼语', msa: '马来语', tur: '土耳其语', nld: '荷兰语',
  pol: '波兰语', swe: '瑞典语', dan: '丹麦语', nor: '挪威语', fin: '芬兰语', ell: '希腊语', ukr: '乌克兰语', fas: '波斯语',
  heb: '希伯来语', ron: '罗马尼亚语', hun: '匈牙利语', ces: '捷克语', sqi: '阿尔巴尼亚语', srp: '塞尔维亚语', hrv: '克罗地亚语',
  bul: '保加利亚语', mon: '蒙古语', tgl: '菲律宾语', urd: '乌尔都语', ben: '孟加拉语', tam: '泰米尔语',
};

export function otherLangCatId(lang: string): string {
  return `lang:${lang}`;
}

export function categoryLabel(id: string): string {
  if (id.startsWith('local:')) return id.slice(6);
  if (id.startsWith('lang:')) {
    const code = id.slice(5);
    return OTHER_LANG_LABEL[code] ?? (code === 'misc' ? '其他语言' : code);
  }
  return ([...ZH_CATS, ...EN_CATS].find(([k]) => k === id)?.[1]) ?? id;
}

export function categorySection(id: string): CategoryDef['section'] {
  if (id.startsWith('local:')) return 'local';
  if (id.startsWith('lang:')) return 'other';
  if (id.startsWith('en-')) return 'en';
  return 'zh';
}

/** 固定分类在各自分区里的顺序；地方台 / 其他语言按频道数排 */
export function categoryOrder(id: string): number {
  const zh = ZH_CATS.findIndex(([k]) => k === id);
  if (zh >= 0) return zh;
  const en = EN_CATS.findIndex(([k]) => k === id);
  if (en >= 0) return en;
  return 1000;
}

// —— 语言 ——

/** ISO 639-3（iptv-org）→ 本站语言码：中文各方言统一成 zh，英文 en，其余保留 */
export function normalizeLang(code: string | undefined): string | undefined {
  if (!code) return undefined;
  const c = code.toLowerCase();
  if (['zho', 'yue', 'cmn', 'nan', 'wuu', 'hak', 'chi', 'zh'].includes(c)) return 'zh';
  if (['eng', 'en'].includes(c)) return 'en';
  return c;
}

/** FAST 服务地区 → 语言 */
const REGION_LANG: Record<string, string> = {
  us: 'en', gb: 'en', uk: 'en', ca: 'en', au: 'en', nz: 'en', ie: 'en', in: 'en',
  de: 'deu', at: 'deu', ch: 'deu', es: 'spa', mx: 'spa', ar: 'spa', cl: 'spa', co: 'spa', pe: 'spa',
  fr: 'fra', it: 'ita', br: 'por', pt: 'por', kr: 'kor', jp: 'jpn', dk: 'dan', se: 'swe', no: 'nor', fi: 'fin',
};

/** 列表里写的国家名（Samsung / Pluto / Free-TV 的 group-title）→ 语言 */
const COUNTRY_LANG: Record<string, string> = {
  'united states': 'en', usa: 'en', us: 'en', 'united kingdom': 'en', uk: 'en', canada: 'en', ireland: 'en', australia: 'en',
  'new zealand': 'en', germany: 'deu', austria: 'deu', switzerland: 'deu', spain: 'spa', mexico: 'spa', argentina: 'spa',
  chile: 'spa', colombia: 'spa', peru: 'spa', france: 'fra', italy: 'ita', brazil: 'por', portugal: 'por', 'south korea': 'kor',
  korea: 'kor', japan: 'jpn', denmark: 'dan', sweden: 'swe', norway: 'nor', finland: 'fin', russia: 'rus', ukraine: 'ukr',
  greece: 'ell', hungary: 'hun', mongolia: 'mon', 'united arab emirates': 'ara', 'saudi arabia': 'ara', egypt: 'ara',
  turkey: 'tur', poland: 'pol', netherlands: 'nld', romania: 'ron', 'czech republic': 'ces', albania: 'sqi', serbia: 'srp',
  croatia: 'hrv', bulgaria: 'bul', israel: 'heb', iran: 'fas', india: 'hin', pakistan: 'urd', vietnam: 'vie', thailand: 'tha',
  indonesia: 'ind', malaysia: 'msa', philippines: 'tgl', china: 'zh', 'hong kong': 'zh', taiwan: 'zh', macau: 'zh',
};

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const HANGUL = /[\uac00-\ud7af]/;
const KANA = /[\u3040-\u30ff]/;
const CYRILLIC = /[\u0400-\u04ff]/;
const ARABIC = /[\u0600-\u06ff]/;
const THAI = /[\u0e00-\u0e7f]/;
const DEVANAGARI = /[\u0900-\u097f]/;
const GREEK = /[\u0370-\u03ff]/;
const HEBREW = /[\u0590-\u05ff]/;

function scriptLang(name: string): string | undefined {
  if (KANA.test(name)) return 'jpn';
  if (HANGUL.test(name)) return 'kor';
  if (CJK.test(name)) return 'zh';
  if (CYRILLIC.test(name)) return 'rus';
  if (ARABIC.test(name)) return 'ara';
  if (THAI.test(name)) return 'tha';
  if (DEVANAGARI.test(name)) return 'hin';
  if (GREEK.test(name)) return 'ell';
  if (HEBREW.test(name)) return 'heb';
  return undefined;
}

/** 列表本身的性质：iptv-org / FAST / Free-TV / 中文 IPTV 列表 */
type ListKind = 'iptv-org' | 'fast' | 'freetv' | 'zh';

function listKind(srcUrl: string): ListKind {
  const u = srcUrl.toLowerCase();
  if (u.includes('iptv-org.github.io')) return 'iptv-org';
  if (u.includes('free-tv/iptv')) return 'freetv';
  if (/app-m3u-generator|rw1986|i\.mjh\.nz|jmp2\.uk/.test(u)) return 'fast';
  return 'zh';
}

/** BuddyChewChew 文件名里的地区（plutotv_us / samsungtvplus_kr / plex_gb …） */
function regionFromSrc(srcUrl: string): string | undefined {
  const m = srcUrl.toLowerCase().match(/_(us|gb|ca|kr|de|es|fr|it|br|mx|in|at|ch|dk|se|no|au|nz|all)\.m3u/);
  return m && m[1] !== 'all' ? m[1] : undefined;
}

// —— 台名清洗 ——

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u2460-\u24ff\u2600-\u27bf\ufe0f\u200d•·]/gu;

/** 去掉画质 / 地区限制 / 来源之类的尾巴，保留真正的台名 */
export function cleanName(raw: string): string {
  let s = raw.replace(EMOJI, ' ');
  // (1080p) (576i) [Geo-blocked] [Not 24/7] 【高清】 「移动」 『…』
  s = s.replace(/\s*[([（【「『][^)\]）】」』]{0,24}[)\]）】」』]/g, (m) => {
    // 保留有意义的括号：(Hong Kong) (Spain) 这种地区说明保留，画质 / 标记去掉
    const inner = m.replace(/^\s*[([（【「『]|[)\]）】」』]$/g, '').trim();
    if (/^(\d{3,4}[pi]|4k|8k|hd|fhd|uhd|sd|geo-?blocked|not 24\/7|移动|电信|联通|ipv[46]|备用|直播|高清|超清|标清|蓝光|测试|源\d*|\d+)$/i.test(inner)) return '';
    return m;
  });
  // 尾巴上的画质词：CCTV1 HD、湖南卫视高清、xxx 1080P
  s = s.replace(/[\s\-_|]*(?:fhd|uhd|hd|sd|高清|超清|标清|蓝光|1080p?|720p?|576[pi]?|hevc|h\.?265|ipv[46])\s*$/i, '');
  s = s.replace(/[\s\-_|]*(?:fhd|uhd|hd|sd|高清|超清|标清|蓝光|1080p?|720p?|576[pi]?|hevc|h\.?265|ipv[46])\s*$/i, '');
  return s.replace(/\s+/g, ' ').trim();
}

// —— 央视 ——

const CCTV_NAMES: Record<string, string> = {
  '1': '综合', '2': '财经', '3': '综艺', '4': '中文国际', '5': '体育', '5+': '体育赛事', '6': '电影', '7': '国防军事',
  '8': '电视剧', '9': '纪录', '10': '科教', '11': '戏曲', '12': '社会与法', '13': '新闻', '14': '少儿', '15': '音乐',
  '16': '奥林匹克', '17': '农业农村', '4k': '超高清', '8k': '超高清',
};
const CCTV_ORDER = ['1', '2', '3', '4', '5', '5+', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '4k', '8k'];

/** CCTV1 / CCTV-1综合 / CCTV 5+ / CCTV4K → 统一成「CCTV-1 综合」；不是数字频道返回 undefined */
export function cctvChannel(name: string): { num: string; display: string; order: number } | undefined {
  const m = name.replace(/\s+/g, '').match(/^cctv[-_]?(4k|8k|\d{1,2}\+?)(?![0-9])/i);
  if (!m) return undefined;
  let num = m[1].toLowerCase();
  if (/^\d+$/.test(num) && (Number(num) < 1 || Number(num) > 17)) return undefined;
  if (num === '5+' || num === '5＋') num = '5+';
  const label = CCTV_NAMES[num];
  if (!label) return undefined;
  return { num, display: `CCTV-${num.toUpperCase()} ${label}`, order: CCTV_ORDER.indexOf(num) };
}

/** 卫视的大致人气顺序（遥控器翻台时常看的靠前） */
const SATELLITE_ORDER = [
  '湖南', '浙江', '东方', '江苏', '北京', '深圳', '广东', '安徽', '山东', '天津', '湖北', '江西', '辽宁', '黑龙江', '四川',
  '重庆', '河南', '河北', '东南', '广西', '贵州', '云南', '吉林', '山西', '陕西', '甘肃', '宁夏', '青海', '内蒙古', '新疆',
  '西藏', '海南', '兵团', '厦门', '三沙', '大湾区', '康巴', '延边', '海峡',
];

// —— 中文分类 ——

const HKTW_RE =
  /港|澳门|澳門|澳视|澳視|台湾|台灣|翡翠|明珠|tvb|viutv|无线|無綫|凤凰|鳳凰|有线|有線|rthk|中天|东森|東森|三立|民视|民視|台视|台視|华视|華視|公视|公視|八大|纬来|緯來|tvbs|年代|寰宇|龙华|龍華|靖天|美亚|美亞|星卫|星衛|hoy|now\s|icable|j2|千禧|爱达|愛達|好消息|大爱|大愛|人间卫视|人間衛視|镜电视|鏡電視/i;
const ZH_SPORTS_RE = /体育|體育|赛事|賽事|足球|篮球|籃球|nba|cba|劲爆|勁爆|高尔夫|高爾夫|台球|撞球|斯诺克|咪咕|睛彩|电竞|電競|游戏|遊戲|英超|欧冠|中超|网球|網球|搏击|搏擊|武术|武術/i;
const ZH_KIDS_RE = /少儿|少兒|卡通|动画|動畫|动漫|動漫|儿童|兒童|炫动|炫動|嘉佳|优漫|優漫|卡酷|宝宝|寶寶|幼儿|幼兒|亲子|親子/;
const ZH_GALA_RE = /春晚|晚会|晚會/;
const ZH_MOVIE_RE = /电影|電影|影院|剧场|劇場|影视|影視|轮播|輪播|chc|热剧|熱劇|好剧|好劇|追剧|追劇|港剧|港劇|韩剧|韓劇|美剧|美劇|经典|經典|怀旧|懷舊|电视剧|電視劇|剧集|劇集|戏曲|戲曲|大片|院线|院線|首播/i;
const ZH_LOCAL_GROUP_RE = /地方|直播中国|直播中國|县|縣|市级|市級/;

const PLACE_TO_PROVINCE: Array<[string, string]> = [
  ...PROVINCES.map((p) => [p, p] as [string, string]),
  ['内蒙', '内蒙古'],
  ...Object.entries(CITY_PROVINCE),
];

/** 名字里最靠前出现的省 / 市（同位置取更长的那个） */
export function provinceOf(text: string): string | undefined {
  let best: { at: number; len: number; p: string } | undefined;
  for (const [place, p] of PLACE_TO_PROVINCE) {
    const at = text.indexOf(place);
    if (at < 0) continue;
    if (!best || at < best.at || (at === best.at && place.length > best.len)) best = { at, len: place.length, p };
  }
  return best?.p;
}

function zhCategory(name: string, group: string, country?: string): { cat: string; order: number; display?: string } {
  const cctv = cctvChannel(name);
  if (cctv) return { cat: 'cctv', order: cctv.order, display: cctv.display };
  if (/^cctv|央视|央視|中央电视台|中央電視台|风云剧场|風雲劇場|第一剧场|第一劇場|怀旧剧场|懷舊劇場|风云音乐|風雲音樂|风云足球|風雲足球|兵器科技|世界地理|央视台球|央視台球|高尔夫网球|高爾夫網球|女性时尚|電視指南|电视指南|卫生健康|文化精品|中视购物|中視購物/i.test(name) || /央视|央視/.test(group)) {
    return { cat: 'cctv', order: 100 };
  }
  if (/卫视|衛視/.test(name)) {
    const p = SATELLITE_ORDER.findIndex((s) => name.includes(s));
    return { cat: 'satellite', order: (p >= 0 ? p : 60) * 2 + (/4k|8k/i.test(name) ? 1 : 0) };
  }
  if (HKTW_RE.test(name) || /港|澳|台湾|台灣|海外/.test(group) || country === 'HK' || country === 'TW' || country === 'MO') {
    return { cat: 'hktw', order: 1000 };
  }
  if (ZH_GALA_RE.test(name) || ZH_GALA_RE.test(group)) return { cat: 'zh-gala', order: 1000 };
  if (ZH_SPORTS_RE.test(name) || /体育|體育|赛事|賽事/.test(group)) return { cat: 'zh-sports', order: 1000 };
  if (ZH_KIDS_RE.test(name) || ZH_KIDS_RE.test(group)) return { cat: 'zh-kids', order: 1000 };
  // 名字里有省市的是地方台（「浙江经视」「杭州综合」）；名字里没有、但分组是「浙江频道」的也是
  const province = provinceOf(name) ?? provinceOf(group);
  if (province) return { cat: localCatId(province), order: 1000 };
  if (ZH_MOVIE_RE.test(name) || ZH_MOVIE_RE.test(group)) return { cat: 'zh-movie', order: 1000 };
  if (ZH_LOCAL_GROUP_RE.test(group)) return { cat: localCatId('其他'), order: 1000 };
  return { cat: 'zh-other', order: 1000 };
}

// —— 英文分类 ——

const EN_RULES: Array<[RegExp, string]> = [
  [/xxx|adult|erotic/, 'adult'],
  [/true crime|crime|cops|police|detective|mystery|justice|court|forensic/, 'en-crime'],
  [/\bnews\b|weather|business|financ|legislative|politic|opinion|current affairs/, 'en-news'],
  [/sport|golf|fight|wrestl|\bmma\b|boxing|martial|nfl|nba|mlb|nhl|soccer|football|rugby|cricket|tennis|racing|motor|poker|fishing|hunting|baseball|basketball|hockey|surf|olympic|extreme/, 'en-sports'],
  [/kid|child|animation|animated|anime|cartoon|family|teen|toon|preschool/, 'en-kids'],
  [/reality|game show|games & competition|competition|dating|daytime|talk/, 'en-reality'],
  [/comedy|stand-?up|sitcom|funny|laugh/, 'en-comedy'],
  [/movie|film|cinema|western|horror|thriller|\baction\b/, 'en-movies'],
  [/series|tv shows?|drama|classic tv|sci-?fi|fantasy|soap|binge|novela/, 'en-series'],
  [/documentar|science|nature|history|education|curiosity|learning|knowledge|discovery|space|animals?\b|wildlife/, 'en-docs'],
  [/lifestyle|cooking|food|home|travel|outdoor|auto\b|cars?\b|garden|diy|fashion|health|fitness|wellness|medical|beauty|design/, 'en-life'],
  [/music|ambient|ambiance|radio|karaoke|concert|hits/, 'en-music'],
  [/entertainment|pop culture|gaming|\bgames?\b|variety|celebrit|interactive|special|tv & entertainment/, 'en-ent'],
  [/general/, 'en-general'],
  [/religio|faith|christian|church|gospel|islam|bible|catholic|shop|public|relax|local|undefined|other/, 'en-other'],
];

/** 把类型 / 分类字符串（可能是 "Movies;Series"、"Sports On Now"）归到英文分类；认不出返回 undefined */
export function englishCategory(...hints: Array<string | undefined>): string | undefined {
  for (const h of hints) {
    if (!h) continue;
    const text = h.toLowerCase();
    // 多个分类用 ; 分隔时以第一个为准
    for (const part of text.split(/[;,/|]/)) {
      for (const [re, cat] of EN_RULES) if (re.test(part.trim())) return cat;
    }
  }
  return undefined;
}

/** 名字本身就能看出类型的（"CBS News 24/7"、"24 Hour Free Movies"） */
function englishCategoryFromName(name: string): string | undefined {
  const n = name.toLowerCase();
  if (/纪录|紀錄|documentar/.test(n)) return 'en-docs';
  if (/新闻|新聞/.test(n)) return 'en-news';
  if (/\bnews\b|weather|cnbc|bloomberg|cnn|msnbc|newsmax|c-span/.test(n)) return 'en-news';
  if (/sports?\b|\bnfl\b|\bnba\b|\bmlb\b|\bnhl\b|golf|fight|wrestl|boxing|racing|\bespn/.test(n)) return 'en-sports';
  if (/movies?\b|cinema|films?\b|westerns?\b|horror/.test(n)) return 'en-movies';
  if (/kids?\b|cartoon|anime|toon|junior|baby/.test(n)) return 'en-kids';
  if (/comedy|laugh|funny/.test(n)) return 'en-comedy';
  if (/crime|cops|forensic|detective|mystery|court/.test(n)) return 'en-crime';
  if (/music|hits\b|radio|karaoke/.test(n)) return 'en-music';
  if (/docu|science|nature|history|discovery|wild|animal/.test(n)) return 'en-docs';
  if (/cook|food|kitchen|travel|home|garden|design/.test(n)) return 'en-life';
  return undefined;
}

// —— 合并键 ——

/** 名字归一：小写、去空白和标点；中文保留 */
export function nameKey(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[\s\-_.·•:：'"’!！?？&+＋,，/|()（）[\]【】「」『』]/g, '')
    .replace(/(?:高清|超清|标清|频道|頻道|tv$)/g, (m) => (m === 'tv' ? '' : m === '频道' || m === '頻道' ? '' : ''));
}

// —— 剔除规则 ——

const BAD_HOSTS = /(^|\.)(youtube\.com|youtu\.be|twitch\.tv|facebook\.com|dailymotion\.com|tiktok\.com|bilibili\.com|douyin\.com)$/i;

function excludeReason(input: ClassifyInput, name: string): string | undefined {
  if (!name) return '没有台名';
  if (/<!--|-->|<\/?script|^\s*script/i.test(input.name)) return '网页注释';
  if (/^(?:<?\/?(?:div|span|slot|style|script|a|p|li|ul|br|img|link|meta|iframe|section|template)\b|[<>/])|>\s*$|^未命名频道$/i.test(name)) return '网页碎片';
  if (/^(更新时间|更新於|更新于|update)|^\d{4}[-/]\d{1,2}[-/]\d{1,2}(\s|$)|有效期|频道更新|测试频道|^test$/i.test(name)) return '不是频道';
  let host = '';
  try {
    host = new URL(input.url).hostname;
  } catch {
    return '地址无效';
  }
  if (BAD_HOSTS.test(host)) return '网页视频（电视播放器放不了）';
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost$|0\.0\.0\.0)/.test(host)) return '内网地址';
  return undefined;
}

// —— 主函数 ——

export function classifyChannel(input: ClassifyInput, meta: ClassifyMeta = {}): Classified {
  const kind = listKind(input.srcUrl);
  const group = (input.group || '').trim();
  const name = cleanName(input.name);
  const base: Pick<Classified, 'name'> = { name };

  const exclude = excludeReason(input, name);

  // iptv-org 元数据（iptv-org 列表和 Free-TV 都用 iptv-org 的 tvg-id）
  const tvgId = (input.tvgId || '').trim();
  const iptvId = tvgId.split('@')[0];
  const iptv = iptvId ? meta.iptvChannels?.get(iptvId) : undefined;
  const fast = tvgId ? meta.fast?.get(tvgId) : undefined;

  if (iptv?.nsfw || iptv?.categories.includes('xxx') || /\bxxx\b|adult|18\+|成人|午夜|激情|福利/i.test(`${group} ${input.name}`)) {
    return { ...base, key: '', lang: 'xx', cat: '', order: 0, exclude: '成人' };
  }

  // —— 语言 ——
  const script = scriptLang(name);
  let lang: string | undefined;
  if (iptv) {
    lang =
      normalizeLang(meta.iptvLangs?.get(tvgId)?.[0]) ??
      normalizeLang(meta.iptvLangs?.get(iptvId)?.[0]) ??
      (iptv.country ? normalizeLang(COUNTRY_LANG[iptv.country.toLowerCase()]) ?? countryCodeLang(iptv.country) : undefined);
  }
  if (!lang && fast?.region) lang = REGION_LANG[fast.region];
  if (!lang && kind === 'fast') {
    const region = regionFromSrc(input.srcUrl);
    lang = (region && REGION_LANG[region]) || COUNTRY_LANG[group.toLowerCase()];
    // RW1986 / Tubi / Roku / Plex 都是美国的服务；全球列表里分组不是国家名的也按英语
    if (!lang && !script) lang = 'en';
  }
  if (!lang && kind === 'freetv') lang = COUNTRY_LANG[group.toLowerCase().replace(/^vod\s+/, '')];
  if (script && script !== 'zh') lang = script;
  if (!lang && script === 'zh') lang = 'zh';
  if (!lang && kind === 'zh') {
    // 中文 IPTV 列表里的英文缩写台（BRTV、SiTV、CHC…）也是中文台；CGTN / CNA 是英文台
    lang = /^(cgtn|cna\b|cna\s)/i.test(name) ? 'en' : 'zh';
  }
  if (lang === 'zh' && /^cgtn(?!.*(中文|西语|法语|俄语|阿语))/i.test(name)) lang = 'en';
  if (!lang) lang = 'xx';

  // —— 分类 ——
  if (lang === 'zh') {
    const c = zhCategory(name, group, iptv?.country);
    const display = c.display ?? name;
    const key = `zh:${c.cat === 'cctv' && c.display ? display.split(' ')[0].toLowerCase() : nameKey(display)}`;
    return { key, name: display, lang, cat: c.cat, order: c.order, exclude };
  }

  if (lang === 'en') {
    const genre =
      fast?.genre ??
      (iptv ? iptv.categories.join(';') : undefined) ??
      // FAST / RW1986 / Tubi / Roku 的 group-title 就是类型；Samsung / Pluto / Plex 的是国家名，跳过
      (COUNTRY_LANG[group.toLowerCase()] ? undefined : group) ??
      meta.nameGenre?.get(nameKey(name));
    // 名字就看得出类型的（「CBS News 24/7」「24 Hour Free Movies」）比列表写的笼统分组（General）更准
    const fromGenre = englishCategory(genre);
    const fromName = englishCategoryFromName(name);
    let cat =
      (fromGenre && !GENERIC_CATS.has(fromGenre) ? fromGenre : undefined) ??
      fromName ??
      fromGenre ??
      englishCategory(meta.nameGenre?.get(nameKey(name)));
    if (cat === 'adult') return { ...base, key: '', lang, cat: '', order: 0, exclude: '成人' };
    if (!cat) cat = kind === 'fast' ? 'en-series' : 'en-general';
    return { key: `en:${nameKey(name)}`, name, lang, cat, order: 1000, exclude };
  }

  const cat = otherLangCatId(OTHER_LANG_LABEL[lang] ? lang : 'misc');
  return { key: `${lang}:${nameKey(name)}`, name, lang, cat, order: 1000, exclude };
}

/** iptv-org 的国家代码（大写两位）→ 语言 */
function countryCodeLang(code: string): string | undefined {
  const c = code.toLowerCase();
  if (['cn', 'hk', 'tw', 'mo', 'sg'].includes(c)) return c === 'sg' ? undefined : 'zh';
  return REGION_LANG[c] ?? normalizeLang(
    {
      ru: 'rus', ua: 'ukr', gr: 'ell', hu: 'hun', mn: 'mon', ae: 'ara', sa: 'ara', eg: 'ara', tr: 'tur', pl: 'pol', nl: 'nld',
      ro: 'ron', cz: 'ces', al: 'sqi', rs: 'srp', hr: 'hrv', bg: 'bul', il: 'heb', ir: 'fas', pk: 'urd', vn: 'vie', th: 'tha',
      id: 'ind', my: 'msa', ph: 'tgl', ve: 'spa', ec: 'spa', do: 'spa', gt: 'spa', cr: 'spa', pa: 'spa', uy: 'spa', py: 'spa',
      bo: 'spa', sv: 'spa', hn: 'spa', ni: 'spa', cu: 'spa', pr: 'spa', za: 'en', ng: 'en', ke: 'en', gh: 'en', jm: 'en',
    }[c]
  );
}
