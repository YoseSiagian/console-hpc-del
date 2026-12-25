# MC Panel: audit and improvement plan (2026-12-20)

## How it was checked

- Read all of `panel/src` and `panel/public`.
- Ran the real panel code locally against a fake Docker, RCON and Minecraft server, on desktop and at 375 px wide.
- The panel's own tests: 10 of 10 pass. On Windows, two fail under Git Bash because its `tar` cannot handle `C:` paths; put `C:\Windows\System32` first in PATH.
- **Not checked:** the live site, the real Docker/Purpur server, and the Cloudflare setup. `172.22.44.36` did not answer on ports 80, 3000 or 8080 from this PC.

"Reproduced" means it was seen happening locally. "Code" means it was found by reading only.

## Status

Phase 1 is done: bugs 1 to 9 are fixed and covered by `panel/test/data-safety.test.js`. Also done: bugs 10 to 15 and 18, a full file manager with trash (`files_manage` permission), and a searchable Server Config built from the settings Purpur 26.3 really reads (`panel/src/settingsCatalog.js`). Still open: bugs 16 and 17, and the rest of Phases 3 and 4. Line numbers below refer to the original code (the first git commit).

Live setup: `ssh ta-vps`, folder `/home/yose/apps/minecraft-server`, container `mc-panel`, behind `mc-panel-cloudflared` (172.28.0.6). When updating Purpur to a new version, check `settingsCatalog.js` against the new jar.

### Before deploying Phase 1

1. Set `PANEL_TRUSTED_PROXIES` to the address the Cloudflare tunnel connects from (IPs or CIDR ranges, comma-separated). The default trusts only `127.0.0.1` and `::1`. If it is missing, login still works, but everyone behind the tunnel shares one lockout per username. The panel log prints the address to add. Do not trust the whole campus range.
2. Copy `/panel-data/panel.db` first. The database gains four columns on first start.
3. Everyone has to log in again once.
4. Only the 3 newest safety (pre-restore) backups are kept, separately from the normal limit. Older ones are removed at the next backup.

## Multi-server panel and hosting plans (2026-12-25)

**Done locally (v1.3.0, not deployed):** one panel can manage several Minecraft servers. After login, users pick a server they were given, then reach its console and settings. Admins register servers (an existing itzg/minecraft-server container plus its data folder) and share each server with users, with permissions per server. The current server became `main`; earlier users, backups and the backup schedule moved to it automatically. Tests: `panel/test/servers.test.js`.

**To add a second server on the live host:** run it as another container in the compose project, mount its data under `./servers/<id>` into the panel container as `/servers/<id>` (allowed roots: `PANEL_SERVER_ROOTS`, default `/mc-data,/servers`), give it its own published port and frp entry, then add it in the panel. The panel reads its RCON password from the container.

**Pterodactyl (or its successor Pelican): not a fit now.**
- The host is an unprivileged Proxmox LXC (CT 712). `yose` needs a password for sudo, and Wings must be installed and run as root.
- Pterodactyl needs PHP, MariaDB, Redis and a queue worker, plus Wings, a second public HTTPS endpoint for the browser console, and a raw TCP port for SFTP. Cloudflare's HTTP tunnel cannot carry SFTP.
- Migrating would drop this panel's own features: the TA lock, background backups, the settings list, the AuthMe notes and the modpack page.
- It would still only add game servers on this one 8-core / 16 GB host, which also runs the thesis (TA) stack.

Revisit it if root on a dedicated machine becomes available. Pelican or Pterodactyl with a billing panel such as Paymenter is the usual "buy a game server" stack, with eggs for many games (Minecraft, FiveM for GTA, Rust and others).

**Proxmox VPS hosting: not possible from here.** CT 712 has no `/dev/kvm` and cannot reach the Proxmox API (port 8006 refused at the gateway). Selling VPSs needs Proxmox admin access from campus IT (for example Convoy or VirtFusion on top of Proxmox). Renting out campus HPC resources commercially also needs explicit permission from the university.

## Bugs

### Critical: can lose data

| # | Problem | Evidence | Where |
|---|---|---|---|
| 1 | Restoring the oldest backup when the backup limit is reached deletes that backup, then the restore fails and the server stays off. The safety backup triggers the cleanup before the archive is extracted. The current world survives. | Reproduced | `src/backupService.js:175`, `:270` |
| 2 | Lowering "Max Simpan Backup" deletes the extra backups at once, with no warning. | Reproduced (3 backups to 1) | `src/server.js:876` |
| 3 | Safety backups count toward the same limit, so restores, uploads and resets push out real backups. | Reproduced | `src/backupService.js:175` |

### High

| # | Problem | Evidence | Where |
|---|---|---|---|
| 4 | Login lockout can be bypassed by changing the `CF-Connecting-IP` header, if the panel can be reached without Cloudflare. | Reproduced | `src/auth.js:109` |
| 5 | Resetting or changing a password does not log out old sessions (valid up to 24 h). An open console also stays connected after the user is disabled. | Reproduced | `src/auth.js:41`, `:173` |
| 6 | Backup fails if `save-all flush` takes over 4 s. Commands that time out are also sent twice. | Reproduced | `src/rconService.js:91`, `:211` |
| 7 | Restore fails when the archive's file list is over about 1 MB (tested with 25,000 files). | Reproduced | `src/backupService.js:238` |
| 8 | World upload: if the final request fails in the browser, the page sends a cancel that deletes the upload while the server is still installing it. The install fails and the server stays off. A proxy timeout on a big world could trigger this. | Reproduced by sending the cancel by hand | `public/app.js:1449` |
| 9 | The weekly backup is marked done before it runs, so one failure or a busy minute skips the whole week. Nothing shows in the panel. | Code | `src/backupService.js:361` |
| 10 | Six settings probably do nothing on 26.3: allow-nether, pvp, spawn-monsters and enable-command-block became game rules; spawn-animals and spawn-npcs were reportedly removed earlier. | Web sources, not tested on the server | `src/mcDataService.js:44-94` |

### Medium

| # | Problem | Evidence | Where |
|---|---|---|---|
| 11 | The gamemode and TP menus on the dashboard reset every 4 s. Pick Creative, wait, and Set GM sends Survival. | Reproduced | `public/app.js:261`, `:1156` |
| 12 | Switching tabs discards unsaved edits in Server Config and the config file editor. | Reproduced | `public/app.js:1119` |
| 13 | Stop and Restart act immediately, even with players online. | Stop reproduced; Restart from code | `public/app.js:1193`, `:1204` |
| 14 | Messages appear at the top of the page, so they are invisible when scrolled down. They also push the page down 56 px. | Reproduced | `public/styles.css:140` |
| 15 | Failed Remove, Deop and Unban clicks show no error. | Remove reproduced; the others share its code | `public/app.js:580` |
| 16 | Docker or RCON being down only shows "Internal server error". | Reproduced | `src/server.js:1049` |
| 17 | The console loads, clears and reloads after 3 s. It duplicates lines after reconnecting while offline, and opened at the oldest line. | Reproduced | `src/server.js:1103`, `public/app.js:149` |
| 18 | The config editor accepts broken YAML, which could stop the server from starting. | Saving reproduced | `src/worldFilesService.js:760` |

### Low

- Button text contrast is under 4.5:1: blue 3.68, green 3.30, yellow 2.94.
- On mobile, player buttons are 18 px tall, and the header and tabs take 354 px before any content.
- No tab roles, no screen-reader announcement for messages, and 15 fields have no label.
- Refreshing always returns to the first tab. The login form can flash before the session check finishes.
- Indonesian and English are mixed.
- No CSP or frame-protection headers. `npm audit` reports 2 moderate issues (`uuid`, through `dockerode`).
- The Dockerfile does not copy `package-lock.json`, so builds can pull different versions.

## Missing from the project folder

- **No git**, so there is no history or undo.
- **No compose file or env example.** The panel expects containers, mounts and secrets that are not documented here.
- **Outdated docs.** `SETUP_REPORT.md` describes a native systemd server bound to localhost, whitelist on, RCON off. The panel expects a Docker container `mc-server` with RCON and a public address.
- **Docker access on the thesis server.** The panel uses the Docker socket, which is effectively root on the host that also runs the TA services. Worth restricting with a socket proxy.
- **To confirm on the live server:** AuthMe (or similar) is installed if the server is public with `online-mode=false`; the panel port is only reachable through Cloudflare; files written by the panel are still writable by the Minecraft container.

## Plan

### Phase 1: protect data and access (done locally)
1. Start git and add a `.gitignore`.
2. Never clean up the backup being restored; give safety backups their own limit; confirm before a lower limit deletes anything (1, 2, 3).
3. Long timeout and no automatic resend for `save-all flush`; raise the file-list limit (6, 7).
4. End old sessions on password change; close the console of disabled users; trust the Cloudflare header only from Cloudflare (4, 5).
5. Run backup, restore and upload as background jobs with progress, so a timeout cannot break them (8).
6. Retry failed weekly backups and show the last result (9).
7. Added while fixing: Start and Restart are refused while a backup or world change is running, because starting mid-swap could corrupt the world.

Done when each bug above has a test that fails before the fix and passes after.

### Phase 2: fix daily annoyances
1. Update the player list without rebuilding open menus (11).
2. Confirm Stop and Restart, naming who is online (13).
3. Floating messages, with errors that stay until closed (14, 15).
4. Warn about unsaved changes and keep them across tabs (12).
5. Clear errors such as "Docker is not reachable" (16).
6. Stable console that opens at the newest line (17).
7. Move the dead settings to live game rules, after checking names on the server (10).
8. Check YAML before saving and keep the previous version (18).

### Phase 3: better UI
1. Dashboard led by one clear status: state, who is online, address, and the one useful action.
2. Player actions in a menu per player, with Ban separated from the rest.
3. Mobile: one-row scrolling tabs, compact header, 44 px touch targets.
4. On/off switches instead of true/false dropdowns, with a sticky Save bar and a lasting "restart needed" notice.
5. One language, plain labels ("Stop" instead of "Graceful Stop").
6. Readable button colours, visible focus, proper labels.
7. Remember the open tab in the URL.

### Phase 4: nice to have
- TPS, memory and player history charts.
- Activity log: who stopped, banned or restored, and when.
- Command history in the console.
- Off-server backup copy.
