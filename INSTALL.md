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
`[18+]` site, is shared: it stays on that device.

- **On by default.** To turn it off, add `SHARED_HISTORY=0` to `.env` and restart the server; devices then keep
  their own history as before. When it is turned back on, each device merges its local history again.
- **First sync.** Before a device first applies anything from the server, it uploads its existing local history,
  which the server saves as one JSON file per device in `data/shared-history/snapshots/`. Nothing deletes these
  files: they are the backup of each TV's old history. Then every device's history is merged: one row per
  title, the newest wins, 100 rows at most.
- **Where the data is.** `data/shared-history/store.json` is the shared copy, written atomically (temporary file,
  then rename). To back up, copy the `data/shared-history/` folder, also while the server runs.
- **Reset.** 观看历史 → 清空 on any one device clears history and resume points on every device (live favourites
  stay). Deleting `store.json` clears nothing: each device merges its local history back on its next sync.
- **Deletes stick.** A device that was off or offline while an entry was deleted or cleared does not bring it back.
  Delete records are kept 180 days; a device that comes back after longer takes the server's list as it is.
- **Server down.** The TV plays and records as before, and uploads its changes when the server is back.
- **Traffic.** While playing, one small upload every 12 s plus one on pause, episode change and leaving the
  player; a small pull every 15 s while the app is in front, none while it is in the background.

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
