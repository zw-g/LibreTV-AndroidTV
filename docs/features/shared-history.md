# Shared watch history

Every TV and browser logged into the same LibreTV server sees one watch history. Play episode 2 of a series on
one TV, and within about 30 seconds the other TV's 观看历史 lists the title at 第 2 集; OK there resumes episode 2
where the first TV stopped, even when that TV picks another line. Removing an entry or 清空 on one device removes
it everywhere, live TV ★ 收藏 and 最近看 follow too, and nothing watched in the 18+ zone leaves the device it was
watched on.

## Sub-features

- `shared-history-list` 观看历史 is the same on every device: one row per title, with the newest episode, line and position.
- `shared-history-resume` Resume points are kept per title and episode, so another device resumes at the same spot on any line.
- `shared-history-entry` OK on a search result starts at the shared episode (the TV's autoplay entry reads the shared history): the newest row of that title, unless the row's line is in another same-name result card with a different year (a real remake).
- `shared-history-delete` Removing one row, and 清空, reach every device; a device that was offline does not bring them back.
- `shared-history-first-sync` The first time a device syncs, it first saves everything it holds to `libretv-sync-before` in its own storage (never uploaded), then the server saves a snapshot of what it can share and merges it (newest row per title, 100 rows at most). The snapshot holds the rows on sites the device knows as normal sites, the per-title resume points they vouch for, ★ 收藏 and 最近看; it leaves out 18+ rows, rows on sites no longer in the list, rows without a site address, unvouched resume points and all per-line resume points. Rows the device cannot share and that were never on the server are never removed by sharing; rows sharing brought from another device (even on a site this device lacks) follow that device's changes, deletes and clears.
- `shared-history-kept-row` A TV can list a title twice: the row it kept on a site no longer in the list, and the shared row. ✕ and 撤销 on the kept row act on this TV only; on the shared row they reach every device.
- `shared-history-live` Live TV ★ 收藏 and 最近看 are shared; the last channel and remembered lines stay per device.
- `shared-history-adult` Nothing from the 18+ zone or from a `[18+]` site is shared, and no resume point of a line on a site the device does not know as normal (no longer in the list, which may have been `[18+]`, or only on another device).
- `shared-history-offline` With the server unreachable, playback and local history work as before; changes upload when it is back.
- `shared-history-off` `SHARED_HISTORY=0` on the server turns it off; devices keep their own history as before.

## How to get to it (user POV)

- TV: the clock button (观看历史) in the header of the home page; OK on a row plays it from the shared position.
- TV: OK on a search result for a title in the history starts at its episode and position.
- TV live page: OK opens the channel list; the ★ 收藏 and 最近看 groups.
- Computer browser: the clock button (观看历史) in the header.
- Server: `data/shared-history/store.json` (the shared copy) and `data/shared-history/snapshots/` (first-sync backups); `SHARED_HISTORY` in `.env`.

## Driving it with two browser profiles and curl

Preconditions:

- A test server from this branch on a spare port with its own `data/` (`.env`: `PORT=8099`, `PASSWORD=<digits>`), started with `./start.sh`.
- Two devices: two headless Chrome instances, each with its own `--user-data-dir` and `--remote-debugging-port`. For TV pages, give each page the TV app's user agent suffix ` LibreTV-TV/1.0` and inject the app's `assets/tv.css` and `assets/tv.js` (from the TV APK) after each load.
- A recent series that plays from your network; old titles can fail on every line.

- **Log in on both.** Each device logs in once (password page, or `POST /api/auth` with `{"password":"<digits>"}`). `GET /api/status` shows `"sharedHistory":true`.
- **Watch on device A.** Search the series, OK on the result, ↓ and pick episode 2, seek to about 3:00, OK to pause. The pause uploads at once.
- **See it on device B.** Open 观看历史 on B (wait up to 30 s, or bring B's page to the front). The row shows the title, 第 2/N 集 and about 03:00.
- **Resume on B.** OK on the row: episode 2 plays from about 3:00.
- **Remove and clear.** On A, ✕ on the row in 观看历史: it disappears from B within 15 s. 清空 on B empties A.
- **Confirm from the server.** `curl -s -c jar -H 'content-type: application/json' -d '{"password":"<digits>"}' http://127.0.0.1:8099/api/auth`, then `curl -s -b jar 'http://127.0.0.1:8099/api/sync?since=0'`: `records` lists the live rows (`"kind":"h"` history, `"kind":"p"` resume points), `fav` and `recent` the live lists. Without the cookie it answers 401.
- **Proof.** Screenshot B's 观看历史 and keep a copy of `data/shared-history/store.json`.

## Gotchas

- Tabs of one browser share cookies and storage: two tabs are one device. Use two browser instances or two browser contexts.
- A device syncs only after login, and only when `/api/status` says `"sharedHistory":true`; while it is off (or the check fails) a page asks again when it comes to the front, when the network comes back, and every 5 minutes in front.
- Pulls run every 15 s and only while the page is visible; a page in the background pulls when it comes back to the front.
- With the server unreachable, a device retries after 15 s, 30 s, 60 s, then every 2 minutes (a request with no answer is dropped after 20 s), so after a server restart a change can take up to about 2 minutes to arrive; bringing the page to the front, or the network coming back, tries at once.
- Each device's first sync writes a file to `data/shared-history/snapshots/`. Deleting `store.json` does not clear history: every device seeds it again from its own data (and writes another snapshot), and entries deleted earlier can come back from a device that still holds them. Putting back an older copy of `data/shared-history/` (server stopped) makes every device seed again on its next contact: the server keeps its highest revision in `data/shared-history.rev.json` (outside that folder; do not put it back) and starts a new epoch when `store.json` is below it. A seed carries the rows sharing brought from another device, also on a site this device lacks (never a row on an 18+ site). If the server cannot write the folder when it notices the restore, or cannot move an unreadable `store.json` aside, sync requests fail and the files stay as they are until it can.
- The device's own copy is `localStorage['libretv-sync-before']`, written once before the first sync changes anything; reading it on a TV is in INSTALL.md.
- 18+ checks: count rows and compare totals; never print titles or open covers, and hide images before screenshots.
