import { normalizeSourceUrl } from './shared-history';
import { presetSiteNumbers } from './source-keys';
import type { SourceConfig } from './types';

/** DEFAULT_SOURCES 里的一个站（还没有 key）；position：它第一次出现的位置 */
type ParsedSite = Omit<SourceConfig, 'key'> & { position: number };

/**
 * 部署者通过 DEFAULT_SOURCES 环境变量预置的采集站（片源文件经 parse-sources.js 转成它）。
 * 格式为 JSON 数组：[{"name":"源名","url":"https://.../api.php/provide/vod","detail":"https://...","isAdult":false}]
 * 解析失败时告警并整体忽略，不影响站点运行。
 * 同一个地址写了几次只算一个站（用第一次的名字和详情页；任何一次标了 18+ 就是 18+）。这只管手写的 DEFAULT_SOURCES：
 * 片源文件经 parse-sources.js 时，同一个地址后面的行直接不要了，所以片源文件里 [18+] 要标在这个地址的第一行。
 */
function parseEnvSites(): { sites: ParsedSite[]; total: number } {
  const raw = process.env.DEFAULT_SOURCES;
  if (!raw || !raw.trim()) return { sites: [], total: 0 };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('必须是 JSON 数组');
    const sites: ParsedSite[] = [];
    const byUrl = new Map<string, ParsedSite>();
    parsed.forEach((item, i) => {
      if (typeof item !== 'object' || item === null) {
        throw new Error(`第 ${i + 1} 项不是对象`);
      }
      const { name, url, detail, isAdult } = item as Record<string, unknown>;
      if (typeof name !== 'string' || !name.trim()) {
        throw new Error(`第 ${i + 1} 项缺少 name`);
      }
      if (typeof url !== 'string' || !/^https?:\/\//.test(url.trim())) {
        throw new Error(`第 ${i + 1} 项的 url 必须以 http:// 或 https:// 开头`);
      }
      const site: ParsedSite = {
        name: name.trim(),
        url: url.trim().replace(/\/+$/, ''),
        detail: typeof detail === 'string' && detail.trim() ? detail.trim() : undefined,
        isAdult: isAdult === true,
        position: i,
      };
      const same = byUrl.get(normalizeSourceUrl(site.url));
      if (same) {
        if (site.isAdult) same.isAdult = true;
        return;
      }
      byUrl.set(normalizeSourceUrl(site.url), site);
      sites.push(site);
    });
    return { sites, total: parsed.length };
  } catch (err) {
    console.warn('[LibreTV] DEFAULT_SOURCES 解析失败，已忽略：', err instanceof Error ? err.message : err);
    return { sites: [], total: 0 };
  }
}

/**
 * 预置采集站。key 是 `env_<编号>`：编号跟着源地址走，片源文件里删、注释、加、挪行都不会让一个站换 key
 * （见 source-keys.ts；第一次启动时编号就是站在文件里的位置，和以前的 key 一样）。
 */
export function getEnvSources(): SourceConfig[] {
  const { sites, total } = parseEnvSites();
  if (sites.length === 0) return [];
  const numbers = presetSiteNumbers(
    sites.map((s) => s.url),
    sites.map((s) => s.position),
    total
  );
  return sites.map(({ name, url, detail, isAdult }, i) => ({ key: `env_${numbers[i]}`, name, url, detail, isAdult }));
}

/** 预置采集站里标了 18+ 的地址（规范化）：不用编号，不碰编号文件 */
export function presetAdultUrls(): Set<string> {
  return new Set(
    parseEnvSites()
      .sites.filter((s) => s.isAdult)
      .map((s) => normalizeSourceUrl(s.url))
  );
}
