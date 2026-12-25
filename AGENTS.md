# AGENTS.md

Setting this up on someone's home Android TV? Follow [INSTALL.md](INSTALL.md) from top to bottom: the
server on a home computer, the TV app over adb, start at boot, troubleshooting.

Before you start, ask the owner for: the `sources.txt` catalog that came with this repository (never
commit or publish it), a password of 4-6 digits, which computer stays on, and debugging turned on on
the TV (INSTALL.md → TV, step 1).

Working on the code instead: `npm ci --ignore-scripts`, then `npm run typecheck`, `npm run lint`,
`npm run test`, `npm run build`. The TV-only UI switches on when the User-Agent contains `LibreTV-TV`
(the GreyLane/LibreTV-TV app adds it).
