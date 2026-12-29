# INSTALL.md: set up LibreTV on a home Android TV (written for AI agents)

You are an AI agent asked to set this up for the owner of a home Android TV. Read this file to the end
before running anything, then follow it in order. Every step was run end to end on macOS; Linux and
Windows differences are noted where they exist.

## What you are installing

- **The server: this repository.** A Next.js app on a computer at home that stays on (Mac, Linux box or
  Windows PC). It searches the video sites listed in `sources.txt`, races their stream lines, keeps a
  tested live-TV channel library, and serves the pages the TV shows. It stores no video: streams go from
  the sites straight to the TV, and the server proxies only when direct playback fails.
- **The TV app: LibreTV-TV** ([GreyLane/LibreTV-TV](https://github.com/GreyLane/LibreTV-TV), AGPL-3.0,
  Android 7 or newer, also Fire TV). A full-screen WebView with a remote-control layer. It appends
  `LibreTV-TV` to its User-Agent, and every TV feature of this fork is switched on by that string, so a
  browser on the TV is no substitute.
- Server and TV must be on the same home network. Nothing here is reachable from outside the home, and it
  should stay that way: never port-forward it.

What this fork adds to upstream LibreSpark/LibreTV 2.19.7 (in the TV app; a computer's browser gets the
upstream pages): Douban browsing with filters on the home page, a remote keyboard with pinyin-initial
search, one OK from a result to playback on the fastest line (lines raced, automatic failover, resume where
you left off), a full-screen remote player, a server-side live-TV library (merged, classified and
stream-tested, with search and favourites on the TV), one watch history shared by every TV and browser logged
into the server, and an opt-in 18+ zone. Details: README.md.

## Ask the owner first, in one message

1. **`sources.txt`**: the catalog file that came with this repository (for example as an email
   attachment). Without it the app runs with an empty catalog. Never commit it or post it anywhere.
2. **A password of 4-6 digits.** It is entered once per device at login, and on the TV's number pad each
   time the 18+ zone is opened, so digits only.
3. **Which computer stays on** and runs the server (usually the one you run on). It must not sleep and
   must keep its LAN address (see "Keep it running").
4. **TV preparation** with the remote ("TV, step 1"), including pressing *Allow* when the TV asks about
   debugging.

## Server

Requirements: Node.js 22 or newer (tested on 22 and 26), npm, git, about 1 GB of disk.

```bash
git clone https://github.com/zw-g/LibreTV-AndroidTV.git
cd LibreTV-AndroidTV
npm ci --ignore-scripts --no-audit --no-fund     # no package needs its install script
NEXT_TELEMETRY_DISABLED=1 npm run build          # 1-3 minutes
cp .env.example .env                             # then set PASSWORD=<the digits> in .env
cp /path/to/sources.txt ./sources.txt
./start.sh                                       # macOS / Linux: runs in the background, log in libretv.log
```

On Windows run `node scripts/home-server.mjs` (foreground; start-at-boot below), or use WSL.

Once the server answers, `start.sh` prints something like:

```
[libretv] ready: 36 video sites (11 marked 18+), 2 subscriptions, 31 live lists
[libretv] server address for the TV: http://192.168.1.23:8080/
```

The counts must match the file; a warning about `sources.txt` means it is not in the repository folder.
When several addresses are printed, the TV needs the one on the home network (ignore VPN and Docker
interfaces).

Check from the LAN address, not only localhost; this catches binding and firewall problems:

```bash
curl -s http://<lan-ip>:8080/api/status     # JSON with "passwordRequired":true and the preset lists
```

If that fails while `http://127.0.0.1:8080/api/status` works, a firewall blocks port 8080. macOS asks once
whether node may accept incoming connections (allow it; System Settings → Network → Firewall); Linux:
`sudo ufw allow 8080/tcp`; Windows:
`netsh advfirewall firewall add rule name="LibreTV" dir=in action=allow protocol=TCP localport=8080`.

The launcher (`scripts/home-server.mjs`) sets `COOKIE_SECURE=false` (plain http on the LAN; without it the
login page keeps coming back), `DEFAULT_RECOMMEND_SOURCE=douban`, `PORT=8080` and `SOURCES_FILE=sources.txt`.
Any of them can be overridden in `.env`; the other options are listed in `.env.example`.

On the first start the server downloads every live list and tests each stream in the background, about 20
streams a second: the first full pass takes roughly 20 minutes, and runs only while the server does. The TV's
live page fills in as channels pass. Results persist in `data/`.

## TV

### Step 1: turn on debugging (the owner, with the remote)

- **Google TV / Android TV 11 or newer**: Settings → System → About → select *Android TV OS build* seven
  times ("You are now a developer"). Back to Settings → System → Developer options: turn on
  *USB debugging* and *Wireless debugging*. Open *Wireless debugging* → *Pair device with pairing code* and
  keep that dialog open: it shows a six-digit code and an `IP address & Port`.
- **Older Android TV** (no Wireless debugging): Developer options → *USB debugging* (and *Network debugging*
  if listed); adb then connects on port 5555.
- **Fire TV**: Settings → My Fire TV → About → select the device name seven times; then Developer options →
  *ADB debugging* on. Port 5555, no pairing code.

Menu names vary a little by brand. The TV's IP address is also under Settings → Network.

### Step 2: connect adb from the server computer

Install Google's platform-tools (https://developer.android.com/tools/releases/platform-tools; on macOS also
`brew install --cask android-platform-tools`).

```bash
adb pair <tv-ip>:<pairing-port> <six-digit-code>   # Google TV only, once; port from the pairing dialog
adb connect <tv-ip>:<port>   # Google TV: the port on the main Wireless debugging screen, not the pairing port
                             # Fire TV and older TVs: 5555
adb devices                  # must say "device"; "unauthorized" = the TV is asking, the owner presses Allow
```

The connect port changes whenever wireless debugging restarts; `adb mdns services` shows the current one.
If `adb connect` fails with "No route to host" on macOS while `ping` works, macOS Local Network privacy is
blocking your terminal app: System Settings → Privacy & Security → Local Network → allow it.
Optional, so the TV doesn't forget this computer after a week unused:
`adb shell settings put global adb_allowed_connection_time 0`.

### Step 3: install the TV app

```bash
curl -L -o LibreTV-TV-1.0.0.apk https://github.com/GreyLane/LibreTV-TV/releases/download/v1.0.0/LibreTV-TV-1.0.0.apk
shasum -a 256 LibreTV-TV-1.0.0.apk
# must print a0acd0feaac32f2217d32c218a6dd9136263a77af19e400075135eaca7b5fe53 (the audited build; stop if not)
adb install -r LibreTV-TV-1.0.0.apk
```

Linux: `sha256sum`; Windows: `certutil -hashfile LibreTV-TV-1.0.0.apk SHA256`. The same file, with its
source, is mirrored on this repository's Releases page.

### Step 4: point it at the server and log in

```bash
adb shell am start -n com.greylane.libretv/.MainActivity --es url http://<server-lan-ip>:8080/
```

The app saves the address, so nobody types it with the remote. The TV then shows the password page
(访问验证). The owner enters the digits with the remote, or you do it: `adb shell input keyevent DPAD_CENTER`
on the focused field, then `adb shell input text <digits>` and `adb shell input keyevent ENTER`. A login lasts
90 days.

Look at the TV to confirm: `adb exec-out screencap -p > tv.png`, then view the image. Success is a home page
of posters under filter rows (分类 / 类型 / 地区 …). The TV's home screen gets two tiles from the one app:
LibreTV (films and series) and LibreTV 直播 (live TV).

To restart the app later (after a change to sources.txt, for example): `adb shell am force-stop
com.greylane.libretv`, then the same `am start` without `--es url …`. Changing the server address without adb:
long-press the remote's Menu key in the app, or pick 更换服务器 on its connection-error page.

## Keep it running

- **One address for good.** The TV stores `http://<ip>:8080/`, and its login, watch history and favourites
  belong to that address: if the server's IP changes, the TV can't connect, and re-pointing it starts all of
  them over (with shared watch history on, history and favourites come back from the server after the new
  login; settings don't). Give the server a DHCP reservation in the router, or use Ethernet. On a Mac on
  Wi-Fi also turn off System Settings → Wi-Fi → (i) next to the home network → *Private Wi-Fi address*, or
  the Mac can come back with a new random MAC and a new IP.
- **No sleep.** macOS: System Settings → Energy (laptops: Battery → Options) → prevent automatic sleeping when
  the display is off, or `sudo pmset -a sleep 0`. Windows: Power → Sleep: Never.
- **Start at boot** instead of `./start.sh` (use one or the other, not both):
  - macOS LaunchAgent (runs once the user is logged in, so turn on automatic login or stay logged in). Save as
    `~/Library/LaunchAgents/com.libretv.home.plist` with absolute paths (`which node`):

    ```xml
    <?xml version="1.0" encoding="UTF-8"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0"><dict>
      <key>Label</key><string>com.libretv.home</string>
      <key>ProgramArguments</key><array>
        <string>/ABS/PATH/TO/node</string>
        <string>/ABS/PATH/TO/LibreTV-AndroidTV/scripts/home-server.mjs</string>
      </array>
      <key>RunAtLoad</key><true/>
      <key>KeepAlive</key><true/>
      <key>StandardOutPath</key><string>/ABS/PATH/TO/LibreTV-AndroidTV/libretv.log</string>
      <key>StandardErrorPath</key><string>/ABS/PATH/TO/LibreTV-AndroidTV/libretv.log</string>
    </dict></plist>
    ```

    Load: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.libretv.home.plist`.
    Stop: `launchctl bootout gui/$(id -u)/com.libretv.home`.
  - Linux systemd, `/etc/systemd/system/libretv.service`, then `sudo systemctl enable --now libretv`:

    ```ini
    [Unit]
    Description=LibreTV
    After=network-online.target
    Wants=network-online.target

    [Service]
    User=<user>
    ExecStart=/usr/bin/node /ABS/PATH/TO/LibreTV-AndroidTV/scripts/home-server.mjs
    Restart=always

    [Install]
    WantedBy=multi-user.target
    ```

  - Windows: `schtasks /Create /TN LibreTV /SC ONLOGON /TR "\"C:\Program Files\nodejs\node.exe\" C:\ABS\PATH\TO\LibreTV-AndroidTV\scripts\home-server.mjs"`.

  The launcher changes into the repository folder by itself, so no working directory needs setting.
- No full-tunnel VPN on the server computer: the server tests lines from its own address, which the TV shares.

## Using it (tell the owner)

README.md → 遥控器怎么用 has the full list. In short: the search button sits at the top of the home page (pinyin
initials work: QYN → 庆余年); OK on a poster searches that title, OK on a result plays it at once. In the player:
OK pause, ←/→ seek, ↓ episodes, ↑ lines, Back twice to leave. Live TV: OK opens the channel list, ↑↓ change
channel, ←→ change line, long OK adds a favourite.

**18+ zone**: off by default; turn it on only when the owner asks. 设置 (the gear button) → 首页与内容过滤 →
18+ 专区. A 🔞 button then appears next to the TV's search button. Every visit asks for the password on a number
pad; the unlock ends after 30 minutes or when the app closes; nothing is written to watch history. It shows only
the sites marked `[18+]` in sources.txt, and those never appear in normal search.

## Shared watch history

Every TV and browser logged into this server shares one watch history: the 观看历史 list (one row per title:
episode, line, position), resume points per title and episode (so another TV resumes at the same spot even on a
different line), and live TV ★ 收藏 and 最近看. Each device keeps its own settings, search history, last live
channel, remembered live lines and quality preference. Nothing watched in the 18+ zone, and no progress on a
`[18+]` site, is shared: it stays on that device. Resume points of a line on a site this device does not know as a
normal site (one no longer in the source list, which may have been `[18+]`, or one only another device has) stay on
that device too.

- **On by default.** To turn it off, add `SHARED_HISTORY=0` to `.env` and restart the server; devices then keep
  their own history as before. When it is turned back on, each device merges its local history again. A page that
  is open while sharing is off asks the server again when it comes to the front, when the network comes back, and
  every 5 minutes while in front, and starts sharing without a reload.
- **First sync.** The first time a device syncs, it merges its own data into the shared copy: one row per title,
  the newest wins, 100 rows at most. Rows a device cannot share and that were never on the server stay on that
  device and are never removed or overwritten by sharing: rows on an `[18+]` site, rows on a site no longer in the
  source list, and old rows saved without a site address. Per-line resume points (the player's record for one line)
  are never uploaded and the first sync does not touch them.
- **A title listed twice.** After its first sync a TV can list a title twice: the row it kept on a site no longer in
  the list, and the shared row from the other devices (different episode and time). ✕ on the kept row removes it
  on this TV only, and 撤销 brings it back on this TV only. ✕ on the shared row removes the title on every device,
  and 撤销 brings it back everywhere; the kept row stays. Playing the title on this TV leaves one row.
- **Rows from a site this device lacks.** A row another device shared on a site this device does not have (its own
  custom source, a newer source list) is listed, and follows the other devices' changes, deletes and clears. Opened
  here, it plays from the row's own site address; the resume points of that play stay on this device. When the
  device merges its data again (after a restore or a reset), it takes such a row along.
- **The server's snapshot of each device.** Before merging, the server saves one JSON file per device in
  `data/shared-history/snapshots/`; nothing deletes these files. A snapshot holds exactly: every history row on a
  site this device knows as a normal site (all rows of a title, not only the newest), the per-title resume points
  that such a row vouches for, live ★ 收藏 and 最近看, and two counts (rows left out, resume points kept on the
  device). It leaves out everything in the list above (18+, unknown sites, rows without a site address), resume
  points no history row vouches for (they could be from the 18+ zone; they stay on the device), and all per-line
  resume points (they are keyed by the site's key, not its address, and a subscription's keys still move when its
  list changes, so they cannot be checked for 18+).
- **The device's own copy.** Before the first sync changes anything, the device also saves everything it held to
  one key in its own storage, `libretv-sync-before`: all history rows, all per-line resume points
  (`[key, position, duration, updatedAt]`), both per-title maps (`libretv-tv-progress`, and
  `libretv-tv-progress-local` for 18+ and unattributed ones), and live ★ 收藏 and 最近看. It is written once (a later
  re-merge does not replace it), never uploaded and never deleted by the app; clearing the app's data removes it.
  It is about 310,000 characters for 100 rows, 300 per-title keys and 5000 per-line rows, about 6% of what Chrome
  lets one site keep there (5.24 million characters); if the whole copy does not fit, the per-line resume points are
  left out of it (`progressLeftOut` says how many). To read it:
  - In a computer browser: DevTools → Application → Local Storage → the server's address → `libretv-sync-before`,
    or in the console `copy(localStorage.getItem('libretv-sync-before'))`.
  - On a TV (adb connected, the LibreTV app in front):
    `PID=$(adb shell pidof com.greylane.libretv | tr -d '\r'); adb forward tcp:9333 localabstract:webview_devtools_remote_$PID`,
    then in Chrome on the computer open `chrome://inspect`, *Configure…*, add `127.0.0.1:9333`, *inspect* the
    LibreTV page and run the same `copy(...)` in its console. `adb forward --remove tcp:9333` afterwards. Without
    the page: `adb shell am force-stop com.greylane.libretv`, then
    `adb exec-out 'run-as com.greylane.libretv tar -cf - app_webview 2>/dev/null' > tv-webview.tar`; the value is in
    `app_webview/Default/Local Storage/leveldb/` (Chinese text is stored as UTF-16).
- **Where the data is.** `data/shared-history/store.json` is the shared copy, flushed to disk and then renamed into
  place. `data/shared-history.rev.json`, outside that folder, records the highest revision the server has reached.
  To back up, copy the `data/shared-history/` folder, also while the server runs.
- **Restore a backup.** Stop the server, put the backed-up `data/shared-history/` folder in place (not
  `data/shared-history.rev.json`), start the server. The server sees that `store.json` is older than the revision it
  reached and starts a new epoch, so every device merges its own data into it again on its next contact (one more
  snapshot each), whatever it had seen before; what was deleted after the backup was taken can come back from a
  device that still holds it. If the server cannot write the folder at that moment (permissions, a full disk), sync
  requests fail and the restored files stay as they are until it can; then it notices the restore as above. If the
  revision file was put back too, or is missing, the server cannot tell: a device notices only while its own revision
  is ahead of the store's, and once another device has merged again and pushed the store's revision past it, it
  takes increments from there and may miss changes. To make every device merge again in that case, switch sharing
  off and on as under Rolling back (2) below.
- **Reset.** 观看历史 → 清空 on any one device clears history and resume points on every device (live favourites
  stay; rows a device kept, as under First sync, stay on it). Deleting `store.json` (with the server stopped) clears nothing:
  every device merges its own data back on its next sync, so entries deleted earlier can come back from a device
  that still holds them. A `store.json` that is not valid JSON is kept as `store.json.unreadable-<time>` and the
  server starts a new one, with the same effect; one it cannot read for another reason (permissions, disk error),
  or cannot move aside, is left alone and sync requests fail until it can be read or moved.
- **Deletes stick.** A device that was off or offline while an entry was deleted or cleared does not bring it back
  (except after a reset or a restore, above). Delete records are kept 180 days; a device that comes back after
  longer takes the server's list as it is.
- **Server down.** The TV plays and records as before, and uploads its changes when the server is back.
- **Traffic.** While playing, one small upload every 12 s plus one on pause, episode change and leaving the
  player; a small pull every 15 s while the app is in front, none while it is in the background.
- **Rolling back to a build without shared history, and forward again.** Three things are not carried over.
  (1) Per-title resume points that the first sync could not tie to a history row were moved to
  `libretv-tv-progress-local`, and resume points of lines on sites the device does not know as normal are written
  there; older builds do not read it: on the old build those titles resume from the per-line record (same line) or
  start over. (2) What is watched while rolled back stays on that device if its app
  was restarted on the old build: the old build queues nothing and a device that already synced does not merge
  again, so it reaches the other devices only when the title is played again on the new build, or after sharing is
  switched off and on (`SHARED_HISTORY=0`, restart, open the app on each device, then remove the line, restart:
  every device merges what it holds and writes a new snapshot). An app left open through the rollback and back
  merges by itself. (3) After 180 days delete records are pruned; a device that merges again (after sharing was
  off, a reset or a restore) then has its rows older than the newest pruned delete refused, and they leave its
  list (they are in that merge's snapshot). These are not fixed in code: each would need the app to tell old-build
  writes from its own or the server to keep every title's delete time for ever. Older builds ignore the `synced`
  mark and `data/shared-history.rev.json`. They keep the mark when they update a row, but their 撤销 writes the row
  back without it: back on this build, such a row on a site the device lacks becomes a row the device keeps (it
  stays on that device and no longer follows the other devices).

## Editing sources.txt

Removing, commenting out, adding or reordering lines in sources.txt no longer moves anyone's ticks. A device
remembers which video sites are ticked, and its pauses, line-quality notes and per-line resume points, by a key such
as `env_12`. The server gives every site address a number of its own and keeps it in `data/source-keys.json`:

- **First start of this version** (no file yet): the numbers are the sites' current positions in the file, which
  are the keys every device already holds, so nothing changes on the TVs. Start once with sources.txt as it was
  before you edit it: an edit made before that first start is numbered as it stands.
- **After that** a known address keeps its number whatever happens to the other lines; a new address gets a number
  never used before; a removed address keeps its number, so the site comes back with its old ticks, and a number
  never names another site. An address written on two lines counts once: the later line is ignored, so a `[18+]`
  mark goes on its first line.
- **18+**: with 成人内容过滤 on, the normal search (the search page, the TV's line race, 切换资源) never asks a site
  marked `[18+]`, whatever is ticked. A ticked site that later gets `[18+]` stays ticked, but is not searched while
  the filter is on. The 18+ zone works as before.
- **A file the server cannot read** (damaged, wrong owner or permissions): the server still serves the sites, but
  numbered by position for that run, logs one warning (it names `source-keys.json`) and leaves the file as it is.
  After any removal or move of a line, ticks, pauses, line-quality notes and per-line resume points then belong to
  other sites for that run, and what a device writes during it (a pause, a quality note, a resume point) stays under
  those keys. **Cannot write**: it keeps the numbers in memory for that run, but if the file was never written, every
  start numbers by position, as before this version. So when the log shows that warning, fix the file (its owner and
  permissions, or put back a backup) before you edit sources.txt.
- **Deleting `data/source-keys.json`** makes the next start number the sites by their current positions again. If
  lines were removed or moved since the file was first written, the sites below them change keys once: ticks, pauses
  and per-line resume points then belong to other sites (history rows still open by address, and sites marked
  `[18+]` stay out of the normal search). Back it up with the rest of `data/`; do not delete it.
- **Rolling back** to a version without this file: that version ignores it and numbers the sites by position. If
  sources.txt only gained lines at the end since the update, the keys match; after any other edit they move again
  under that version, which is the old problem (a ticked key can name a site marked `[18+]`, and that version's
  normal search asks it). Updating again later uses the file as it was.
- **Subscription and custom sites** keep their keys as before: a subscription's sites are numbered by their place in
  its list (ticks follow the address when the list refreshes), and custom sites get the lowest free `custom_<n>` on
  each device.

## Troubleshooting

- **The TV says it can't connect**: is the server up (`curl http://<lan-ip>:8080/api/status`)? Did the server's
  IP change (compare with the address on the error page)? Bring the old address back rather than re-pointing the
  TV. Is a VPN on the TV routing LAN traffic away?
- **Password accepted, but the login page comes back**: `COOKIE_SECURE` must be `false` on plain http (the
  launcher sets it unless `.env` says otherwise).
- **A title won't play, or keeps switching lines**: many of these sites refuse some countries or networks, and
  the player skips dead lines by itself. If every line of every title fails, check the server's internet access.
- **Live page empty right after the first start**: the background test is still running; give it ~20 minutes.
- **sources.txt changed but the TV shows the old list**: restart the server (`./stop.sh && ./start.sh`), then the
  TV app (step 4). A device takes the server's presets when the app starts.
- Logs: `libretv.log` (start.sh or launchd), `journalctl -u libretv` (systemd).

## Updating

```bash
git pull
npm ci --ignore-scripts --no-audit --no-fund
NEXT_TELEMETRY_DISABLED=1 npm run build
./stop.sh && ./start.sh        # or restart the service
```

The first start of the version that adds `data/source-keys.json` must see sources.txt as the TVs last saw it (see
Editing sources.txt); edit the file after that start.

## Notes

- Content: this project hosts nothing. The sites in sources.txt are third parties chosen by the owner, and their
  streams may carry ads (the player filters ad segments). Don't add sources the owner didn't give you.
- Don't press the app's publish button for the source list (发布 / 分享源列表): it posts the list publicly to a
  paste site.
- The upstream Dockerfile is still here but untested with this fork (the live library needs a volume for
  `/app/data`); use the Node steps above.
- Who the server talks to besides the sites in sources.txt: Douban, iQiyi suggest and Wikidata (home page and
  search suggestions), iptv-org and i.mjh.nz (live-channel metadata), GitHub (version check).
- License: AGPL-3.0, like upstream LibreSpark/LibreTV.
