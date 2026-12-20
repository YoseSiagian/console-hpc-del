# Purpur Minecraft Server Setup Log (`TAIF-YOSE` / `172.22.44.36`)

## TA Baseline (Verified 2026-11-18)
- Host: `TAIF-YOSE` (Proxmox unprivileged LXC CT 712, Ubuntu 26.04, kernel `7.0.2-6-pve`, `x86_64`, 8 vCPU, 16 GiB RAM hard cap, 512 MiB swap, ~187 GiB free disk)
- `MemAvailable`: `14541 MiB`
- Active host services: `docker`, `ta-n8n-stack`, `ta-n8n-ngrok`
- Listening ports: `22`, `25`, `53`, `4040` (localhost), `5432` (localhost), `5678` (all)
- Containers (all `RestartCount=0`):
  - `n8n-assistant-addons-v2-sandbox-runner-1-1` (`running`, started `2026-11-17T09:44:43Z`)
  - `n8n-assistant-addons-v2-sandbox-api-1` (`running (healthy)`, started `2026-11-17T09:44:37Z`)
  - `n8n-assistant-addons-v2-sandbox-certs-1` (`exited(0)`, started `2026-11-17T09:44:36Z`)
  - `n8n-assistant-addons-v2-searxng-1` (`running`, started `2026-11-17T09:44:36Z`)
  - `n8n-fresh` (`running`, started `2026-11-17T09:44:36Z`)
  - `n8n-worker` (`running`, started `2026-11-17T09:44:36Z`)
  - `redis` (`running (healthy)`, started `2026-11-17T09:44:31Z`)
  - `postgres` (`running (healthy)`, started `2026-11-17T09:39:09Z`)

---

## Stage 0 — Install `tmux` & Query APIs (2026-11-18)
- Installed via `apt-get install -y --no-install-recommends tmux` (`NEEDRESTART_MODE=l`, `DEBIAN_FRONTEND=noninteractive`):
  - Installed `libevent-core-2.1-7t64` (`2.1.12-stable-10ubuntu0.2`) and `tmux` (`3.6a-2ubuntu0.2`), `/usr/bin/tmux` (`tmux 3.6`).
  - `0 upgraded, 0 to remove`, no existing services restarted.
- Queried official APIs:
  - Purpur `1.21.1` latest build: `2329` (MD5 `dc0026462cac76c869335feb43388a76`, marked `"Final 1.21.1 Upstream (Paper)"`).
  - Purpur latest version: `26.3` build `2659` (MD5 `e6010134e10554cfeb1952c4b520856c`).
  - Temurin 21 JRE: `21.0.13+9.0.LTS` (`OpenJDK21U-jre_x64_linux_hotspot_21.0.13_9.tar.gz`, SHA-256 `a535a1df9c6284d9618872984e026ae0352d1f7e9e0605425c0e6114f47351dd`).
- TA Baseline Comparison after Stage 0:
  - All 8 containers unchanged (`RestartCount=0`, identical `StartedAt`).
  - `docker`, `ta-n8n-stack`, `ta-n8n-ngrok`: `active`.
  - `MemAvailable`: `14544 MiB` (> 6 GiB). Disk `/`: `14G` used, `187G` avail.

## Stage 1 — Create `minecraft` User & SSH Key (2026-11-18)
- Generated ed25519 keypair on Windows at `C:\Users\ASUS V16\.ssh\minecraft_key` (`.pub` fingerprint `SHA256:jTflNb542nITt4f0zUFX5hnVh/Dxceb15XUIFB0vqbI`).
- Created user `minecraft` (`uid=1001`, `gid=1001`, `groups=1001`, shell `/bin/bash`, password locked, NOT in `sudo` or `docker`).
- Installed `.pub` to `/home/minecraft/.ssh/authorized_keys` (`750` home, `700` `.ssh`, `600` `authorized_keys`).
- Verified SSH login as `minecraft@172.22.44.36` and verified restrictions:
  - `ls -la /home/yose` -> `Permission denied`
  - `ls -la /opt/ta-n8n` -> `Permission denied`
  - `docker ps` -> `permission denied`
  - `sudo -n true` -> denied
- TA Baseline Comparison after Stage 1:
  - All 8 containers unchanged (`RestartCount=0`, identical `StartedAt`).
  - `docker`, `ta-n8n-stack`, `ta-n8n-ngrok`: `active`.
  - `MemAvailable`: `14523 MiB` (> 6 GiB).

## Stage 2 — Install Temurin 21 JRE (2026-11-18)
- Downloaded `OpenJDK21U-jre_x64_linux_hotspot_21.0.13_9.tar.gz` as user `minecraft`.
- Verified SHA-256 checksum (`OK`).
- Extracted to `/home/minecraft/java` (`openjdk version "21.0.13" 2026-10-20 LTS`).
- Verified host Java `/usr/bin/java` remains untouched (`openjdk version "25.0.4.1"`).
- TA Baseline Comparison after Stage 2:
  - All 8 containers unchanged (`RestartCount=0`, identical `StartedAt`).
  - `docker`, `ta-n8n-stack`, `ta-n8n-ngrok`: `active`.
  - `MemAvailable`: `14525 MiB` (> 6 GiB).

## Waiting for User Input (Stage 0 / Stage 3 Gate)
- Sent batched question for usernames (whitelist/op & friends), old world Minecraft version + mod status, Purpur version choice (`1.21.1` vs `26.3`), and Minecraft EULA confirmation (`https://aka.ms/MinecraftEULA`).

## Stage 3 — Install Purpur `26.3`, EULA & Temurin 25 JRE (2026-11-18)
- User selected latest Purpur (`26.3`), accepted Minecraft EULA (`I accept the EULA`), and reported old world version `1.21.11` (pure vanilla) and username `Aethyrnal` (note: `Aethyrnal` returned `404` on Mojang profile lookup, so `whitelist.json` and `ops.json` are temporarily `[]` with `online-mode=true` until confirmed).
- Downloaded Purpur `26.3` build `2659` to `/home/minecraft/server/purpur.jar` and verified MD5 (`e6010134e10554cfeb1952c4b520856c`: `OK`).
- Created `/home/minecraft/server/plugins` (empty) and `/home/minecraft/server/eula.txt` (`eula=true`).
- Verified `/home/minecraft/java` (Temurin 21) outputs `Minecraft 26.1 and newer requires running the server with Java 25 or above`.
- Downloaded **Temurin 25 JRE (`25.0.5+8.0.LTS`)** to `/home/minecraft/java25` (SHA-256 `6fac98f0c8202efc3135a9e9e42aa61963ec42d1c5cbb40caf231e7b14a24ef6`: `OK`); host `/usr/bin/java` left untouched.
- Verified Purpur `26.3-2659-9adcf2b` starts cleanly with Temurin 25 JRE and Aikar's G1 flags (without `AlwaysPreTouch`).
- TA Baseline Comparison after Stage 3: all 8 containers unchanged (`RestartCount=0`), `docker`/`ta-n8n-stack`/`ta-n8n-ngrok` `active`, `MemAvailable=14538 MiB`.

## Stage 4 — Server Config, `~/bin/mc`, Systemd Units & Backup Timer (2026-11-18)
- Wrote `/home/minecraft/server/server.properties` (`server-ip=127.0.0.1`, `server-port=25565`, `online-mode=true`, `white-list=true`, `enforce-whitelist=true`, `max-players=4`, `view-distance=8`, `simulation-distance=6`, `enable-rcon=false`, `level-name=world`).
- Wrote temporary empty `[]` in `whitelist.json` and `ops.json`.
- Created `/home/minecraft/bin/mc` (`console`, `status`, `logs`, `cmd`, `backup`).
- Created root-owned `/usr/local/libexec/mc-run.sh`, `/usr/local/libexec/mc-stop.sh`, `/etc/systemd/system/minecraft.service` (`MemoryMax=4608M`, `CPUQuota=300%`, `CPUWeight=50`, `Nice=5`, `OOMScoreAdjust=500`, `TasksMax=512`, `Restart=on-failure`, `StartLimitIntervalSec=300`, `StartLimitBurst=3`), `/etc/systemd/system/minecraft-backup.service`, and `/etc/systemd/system/minecraft-backup.timer` (enabled and active).
- `systemd-analyze verify` passed with zero errors/warnings on all 3 units.
- TA Baseline Comparison after Stage 4: all 8 containers unchanged (`RestartCount=0`), `docker`/`ta-n8n-stack`/`ta-n8n-ngrok` `active`, `MemAvailable=14536 MiB`.

## Stage 5 — First Start Test (3+ Minutes), Port & Clean Test World (2026-11-18)
- Started `minecraft.service` (`11:02:18 UTC`), Purpur reached `Done (13.774s)!` at `11:02:32 UTC`.
- Verified `ss -tlnp`: only `[::ffff:127.0.0.1]:25565` added; zero new `0.0.0.0` or `[::]` listeners.
- Verified kernel/cgroup enforcement on Java PID `851804`: `MemoryMax=4608M` (`4831838208`), `CPUQuota=300%`, `CPUWeight=50`, `Nice=5`, `OOMScoreAdjust=500`, `TasksMax=512`.
- Monitored for ~4 minutes (`11:02:18` -> `11:06:16 UTC`): `MemoryCurrent` stayed steady at `~1.017 GiB` (`1092374528` bytes), `MemAvailable` at `13531 MiB`, all 8 TA containers unchanged (`RestartCount=0`), all 3 TA services `active`.
- Stopped `minecraft.service` gracefully; verified `tmux` session `mc` closed cleanly and `latest.log` completed chunk/I/O save.
- Deleted generated test world files inside `/home/minecraft/server/world/` (including `level.dat`, `level.dat_old`, `session.lock`, `data/`, `datapacks/`, `players/`, `dimensions/minecraft/{overworld,the_nether,the_end}`), leaving `/home/minecraft/server/world/` empty. (Note: Purpur 26.3 stores all 3 dimensions under `world/dimensions/minecraft/` rather than separate `world_nether`/`world_the_end` folders.)
- TA Baseline Comparison after Stage 5 stop & cleanup: all 8 containers unchanged (`RestartCount=0`), `MemAvailable=14532 MiB`.

## Stage 6 — Windows SSH Aliases (2026-11-18)
- Backed up `C:\Users\ASUS V16\.ssh\config` to `C:\Users\ASUS V16\.ssh\config.bak-20261118` (`ta-vps` block untouched).
- Added `Host minecraft` (`172.22.44.36`, `User minecraft`, `IdentityFile ~/.ssh/minecraft_key`) and `Host minecraft-console` (same + `RequestTTY yes`, `RemoteCommand ~/bin/mc console`).
- Verified `ssh minecraft` (`whoami` -> `minecraft`, `~/bin/mc status`), `sftp minecraft` (`pwd` -> `/home/minecraft`), and `ssh -G minecraft-console` + `RemoteCommand ~/bin/mc console` execution.

## Stage 7 — Enable Start-on-Boot & Start Service (2026-11-18)
- Enabled and started `minecraft.service` (`Loaded: ... enabled`, `Active: active (running)` since `11:07:41 UTC`).
- Verified `Done (13.740s)!` at `11:07:55 UTC` and `[::ffff:127.0.0.1]:25565` listening.
- TA Baseline Comparison after Stage 7: all 8 containers unchanged (`RestartCount=0`), `docker`/`ta-n8n-stack`/`ta-n8n-ngrok` `active`, `MemAvailable=14222 MiB` (while `minecraft.service` is running!).

## Stage 8 — Install `playit.gg` Agent & Claim Gate (2026-11-18)
- Downloaded `playit-linux-amd64` (`v2.0.2`, SHA-256 `9d27a8dbb4d2d8a7107fcabfa33028c789a30a64c97a36447fe4afb94e08dde9` OK) as `/home/minecraft/bin/playit` and `playit-cli-linux-amd64` (`v2.0.2`, SHA-256 `28dbb93f52acda04af99418d03042659356b33fa4279ef8e431f22cf84378a36` OK) as `/home/minecraft/bin/playit-cli`.
- Verified campus network outbound HTTPS access to `https://api.playit.gg`.
- Created and enabled `/etc/systemd/system/playit.service` (`User=minecraft`, `UMask=0077`, `MemoryMax=256M`, `CPUQuota=50%`, `Nice=10`, `OOMScoreAdjust=500`), currently `active (running)`.
- Started `playit-cli -s setup` against IPC socket `/home/minecraft/.config/playit/playit.sock`; generated live claim URL `https://playit.gg/claim/7a281a12b0`.
- TA Baseline Comparison: all 8 containers unchanged (`RestartCount=0`), `docker`/`ta-n8n-stack`/`ta-n8n-ngrok`/`minecraft`/`playit` all `active`, `MemAvailable=13446 MiB`.
- Waiting for user to claim the agent, create the Minecraft Java tunnel to `127.0.0.1:25565`, reply `"done"` + public address, and clarify username `Aethyrnal`.

## Stage 8 (Update) & Stage 9 — Network Diagnosis, Offline Mode, Whitelist & Solo Tunnel Test (2026-11-18)
- User completed playit claim (`https://playit.gg/claim/7a281a12b0`); `playit.toml` created with mode `600` (`-rw-------`). Removed temporary `setup.log`.
- Diagnosed why playit dashboard showed `"Agent is offline"`:
  - `PLAYIT_LOG=debug` showed `https://api.playit.gg/` (`443/tcp`) succeeded, but `playitd` (`DualStackUdpSocket`) timed out pinging `209.25.142.1:5525` (`waited 2500ms for pong`) and IPv6 `[2602:fbaf:80c::1]:5525` returned `NetworkUnreachable` (no IPv6 route).
  - Outbound UDP probe to `162.159.200.1:123` (NTP) also timed out while `1.1.1.1:53` (DNS) succeeded -> campus firewall drops outbound UDP (`5525` blocked).
  - Stopped and disabled `playit.service` (`systemctl disable --now playit.service`) to prevent endless retry errors while keeping binaries and `playit.toml` (`600`) intact.
- Stopped `minecraft.service`, updated `/home/minecraft/server/server.properties` (`online-mode=false`, `enforce-secure-profile=false`, `spawn-protection=0`), started `minecraft.service`.
- Added `Aethyrnal` to `whitelist.json` and `ops.json` (`uuid: 59365233-7caf-3b7b-b56a-f129631af9a0`, level `4`) via `~/bin/mc cmd`.
- Verified Stage 9 solo tunnel (`ssh -N -L 127.0.0.1:25565:127.0.0.1:25565 minecraft`) with Minecraft Server List Ping -> returned `Purpur 26.3`, protocol `777`, `TAIF-YOSE Private Purpur Server`, `0/4` players.
- Verified clean `/home/yose` (no leftover temp scripts) and mutual isolation (`yose` cannot read `/home/minecraft`, `minecraft` cannot read `/home/yose` or `/opt/ta-n8n`).
- Final TA Baseline Comparison: all 8 containers unchanged (`RestartCount=0`, identical `StartedAt`), `docker`/`ta-n8n-stack`/`ta-n8n-ngrok`/`minecraft` `active`, `playit` `inactive`, `MemAvailable=13639 MiB`, Disk `/`: `14G` used / `187G` avail.
