#!/usr/bin/env node
// Home launcher for LibreTV (macOS, Linux, Windows). Runs in the foreground; Ctrl-C stops it.
//   1. loads .env.local and .env (KEY=value lines; variables already in the environment win)
//   2. turns the sources file (sources.txt, or $SOURCES_FILE) into DEFAULT_SOURCES /
//      DEFAULT_SUBSCRIPTIONS / DEFAULT_LIVE_SOURCES with parse-sources.js
//   3. serves the production build with `next start` on $LIBRETV_HOST:$PORT (default 0.0.0.0:8080)
// In the background with a pid file (macOS / Linux): ./start.sh and ./stop.sh.
// Start at boot (launchd / systemd / Task Scheduler): see AGENTS.md.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(ROOT); // the live-TV library keeps its state in ./data

const log = (msg) => console.log(`[libretv] ${msg}`);
const fail = (msg) => {
  console.error(`[libretv] error: ${msg}`);
  process.exit(1);
};

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) fail(`Node.js ${process.versions.node} is too old; install Node.js 22 or newer.`);

for (const name of ['.env.local', '.env']) {
  const file = path.join(ROOT, name);
  if (!fs.existsSync(file)) continue;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let value = m[2];
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

const env = process.env;
if (!env.PASSWORD) {
  fail('PASSWORD is not set. Copy .env.example to .env and set PASSWORD=<digits> ' +
    '(digits only: the TV opens the 18+ zone with a number pad).');
}
env.COOKIE_SECURE ??= 'false'; // plain http on the LAN: a Secure cookie would be dropped and login would loop
env.DEFAULT_RECOMMEND_SOURCE ??= 'douban'; // home page = Douban browsing with filters
env.NEXT_TELEMETRY_DISABLED ??= '1';
const PORT = env.PORT || '8080';
const HOST = env.LIBRETV_HOST || '0.0.0.0';

const sourcesFile = path.resolve(ROOT, env.SOURCES_FILE || 'sources.txt');
let summary = 'no sources file, empty catalog';
if (fs.existsSync(sourcesFile)) {
  const lines = execFileSync(process.execPath, [path.join(ROOT, 'parse-sources.js'), sourcesFile], {
    encoding: 'utf8',
  })
    .trim()
    .split('\n');
  [env.DEFAULT_SOURCES, env.DEFAULT_SUBSCRIPTIONS, env.DEFAULT_LIVE_SOURCES] = lines;
  const [sites, subs, live] = lines.map((l) => JSON.parse(l));
  const adult = sites.filter((s) => s.isAdult).length;
  summary = `${sites.length} video sites (${adult} marked 18+), ${subs.length} subscriptions, ${live.length} live lists`;
} else {
  log(`warning: ${path.relative(ROOT, sourcesFile) || sourcesFile} not found, starting with an empty catalog ` +
    '(format: sources.example.txt)');
}

if (!fs.existsSync(path.join(ROOT, 'node_modules', 'next'))) fail('dependencies missing: run `npm ci --ignore-scripts` first.');
if (!fs.existsSync(path.join(ROOT, '.next', 'BUILD_ID'))) fail('no production build: run `npm run build` first.');

const nextBin = path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
const child = spawn(process.execPath, [nextBin, 'start', '-H', HOST, '-p', PORT], { stdio: 'inherit', env });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    if (child.exitCode === null) child.kill(sig);
  });
}
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

// Report once the server answers, with every address a TV on the home network can use.
const probeHost = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
const lanAddresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal)
  .map((i) => i.address);
(async () => {
  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const res = await fetch(`http://${probeHost}:${PORT}/api/status`);
      if (res.ok) {
        log(`ready: ${summary}`);
        for (const ip of lanAddresses) log(`server address for the TV: http://${ip}:${PORT}/`);
        return;
      }
    } catch {
      // not listening yet
    }
  }
  log(`no answer on port ${PORT} after 180 s; see the output above`);
})();
