// 把片源文件（sources.txt，格式见 sources.example.txt）转成 LibreTV 的三个预置变量，输出三行 JSON：
// 用法：node parse-sources.js sources.txt（scripts/home-server.mjs 启动时会自动调用）
//   1. DEFAULT_SOURCES        采集站接口（含 provide/vod）
//   2. DEFAULT_SUBSCRIPTIONS  订阅链接（LibreTV 源列表 / TVBox 配置）
//   3. DEFAULT_LIVE_SOURCES   直播源（.m3u / .m3u8）
// 每行可写成「名字 地址」；以 # 开头的行忽略。
// 名字前写 [18+] 的采集站标为成人源（设置里「成人内容过滤」开着时不参与搜索）；
// 名字里的 [已停用：…] 备注（去掉行首 # 重新启用时留下的）不进源名。
const fs = require('fs');
const file = process.argv[2];
let text = '';
try { text = fs.readFileSync(file, 'utf8'); } catch {}
const sources = [], subs = [], live = [], seen = new Set();
const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ''; } };
for (const raw of text.split(/\r?\n/)) {
  const line = raw.trim();
  if (!line || line.startsWith('#')) continue;
  const m = line.match(/https?:\/\/[^\s，。；]+/);
  if (!m) continue;
  const url = m[0].replace(/[,;]+$/, '').replace(/\/+$/, '');
  if (seen.has(url)) continue;
  seen.add(url);
  const rawLabel = line.slice(0, m.index).trim();
  const adult = /\[18\+\]/.test(rawLabel);
  const label = rawLabel.replace(/\[(?:已停用|18\+)[^\]]*\]/g, '').trim();
  let path = '';
  try { path = decodeURIComponent(new URL(url).pathname); } catch {}
  if (/provide\/vod|\/inc\/api(?:json)?\.php/i.test(url)) {
    const s = { name: label || hostOf(url) || '源' + (sources.length + 1), url };
    if (adult) s.isAdult = true;
    sources.push(s);
  } else if (/\.m3u8?$/i.test(path)) {
    live.push({ name: label || (hostOf(url) + path.replace(/\.m3u8?$/i, '')), url });
  } else {
    subs.push(label ? { url, name: label } : url);
  }
}
process.stdout.write([sources, subs, live].map((x) => JSON.stringify(x)).join('\n') + '\n');
