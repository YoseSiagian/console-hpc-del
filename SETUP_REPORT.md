# Laporan Setup Server Minecraft Purpur (`TAIF-YOSE` / `172.22.44.36`)

> **Pengingat Keamanan Penting:** Segera ganti password `sudo` akun `yose` di server (`ssh ta-vps` lalu jalankan `passwd`) karena password tersebut pernah tertulis di dalam prompt percakapan.

---

## 1. Ringkasan Apa yang Sudah Terpasang di Server

Server Minecraft dibangun secara **native** (bukan Docker) dan terisolasi penuh di bawah user Linux khusus `minecraft`:

- **User Linux terisolasi:** `minecraft` (`uid=1001`, `gid=1001`, tanpa password login, **bukan** anggota `sudo` dan **bukan** anggota `docker`). Akses hanya lewat kunci SSH khusus `ed25519`.
- **Java khusus user (host Java dibiarkan utuh):**
  - `/home/minecraft/java` → Temurin 21 JRE (`21.0.13+9-LTS`, terverifikasi SHA-256)
  - `/home/minecraft/java25` → Temurin 25 JRE (`25.0.5+8-LTS`, terverifikasi SHA-256) — **dipakai oleh Purpur `26.3`** karena Minecraft `26.1+` mewajibkan Java 25.
  - Java sistem (`/usr/bin/java` OpenJDK `25.0.4.1`) tidak diubah.
- **Server Software:** **Purpur `26.3`** (build `2659`, MD5 terverifikasi `e6010134e10554cfeb1952c4b520856c`), tanpa mod dan tanpa plugin (folder `plugins/` kosong).
- **Konfigurasi Server (`server.properties`):**
  - `server-ip=127.0.0.1` & `server-port=25565` (hanya listen lokal, tidak terekspos ke jaringan kampus/publik)
  - `online-mode=false` & `enforce-secure-profile=false` (mendukung launcher offline)
  - `white-list=true` & `enforce-whitelist=true` (`Aethyrnal` sudah masuk `whitelist.json` dan `ops.json` level 4)
  - `max-players=4`, `view-distance=8`, `simulation-distance=6`, `spawn-protection=0`, `enable-rcon=false`, `level-name=world`
- **Alat Bantu & Otomasi:**
  - `tmux 3.6` terpasang via `apt` (`NEEDRESTART_MODE=l`, tanpa upgrade paket lain).
  - Skrip manajemen `/home/minecraft/bin/mc` (`console`, `status`, `logs`, `cmd`, `backup`).
  - Unit systemd root-owned `/etc/systemd/system/minecraft.service` (**enabled & active**).
  - Backup otomatis harian jam 04:00 UTC via `/etc/systemd/system/minecraft-backup.timer` (**enabled & active**, menyimpan 7 arsip terbaru, otomatis batal jika sisa disk < 20 GiB).
- **Agent `playit.gg` (`v2.0.2`):**
  - Binary terpasang di `/home/minecraft/bin/playit` dan `/home/minecraft/bin/playit-cli`.
  - Klaim agen (`https://playit.gg/claim/7a281a12b0`) selesai dan secret tersimpan di `/home/minecraft/.config/playit/playit.toml` (`chmod 600`).
  - **Status saat ini: `disabled` & `inactive`** karena firewall jaringan kampus memblokir koneksi UDP keluar ke port `5525` (`209.25.142.1:5525` timeout). Penjelasan lengkap di Bagian 5.

---

## 2. Daftar Path & File Penting

| Komponen | Lokasi di Server (`TAIF-YOSE`) / Windows |
|---|---|
| Direktori Server Minecraft | `/home/minecraft/server/` |
| JAR Purpur | `/home/minecraft/server/purpur.jar` |
| Folder World | `/home/minecraft/server/world/` *(Purpur 26.3 menyimpan overworld, nether, end di `world/dimensions/minecraft/`)* |
| Folder Plugin | `/home/minecraft/server/plugins/` *(masih kosong)* |
| Konfigurasi & Whitelist | `/home/minecraft/server/server.properties`, `whitelist.json`, `ops.json`, `eula.txt` |
| Backup Otomatis/Manual | `/home/minecraft/backups/mc-worlds-*.tar.gz` |
| Skrip Helper `mc` | `/home/minecraft/bin/mc` |
| Java 25 JRE (aktif) & Java 21 JRE | `/home/minecraft/java25/` dan `/home/minecraft/java/` |
| Playit Binary & Secret | `/home/minecraft/bin/playit`, `/home/minecraft/bin/playit-cli`, `/home/minecraft/.config/playit/playit.toml` (`600`) |
| Runner Scripts (milik `root`) | `/usr/local/libexec/mc-run.sh`, `/usr/local/libexec/mc-stop.sh` |
| Systemd Units | `/etc/systemd/system/minecraft.service`, `minecraft-backup.service`, `minecraft-backup.timer`, `playit.service` |
| Kunci SSH Windows | `C:\Users\ASUS V16\.ssh\minecraft_key` (+ `.pub`) |
| Konfigurasi & Backup SSH Windows | `C:\Users\ASUS V16\.ssh\config` (backup di `config.bak-20261118`) |

---

## 3. Port & Batas Resource (Resource Limits)

- **Port yang dipakai Minecraft:** `[::ffff:127.0.0.1]:25565` (TCP loopback saja). Tidak ada port baru yang dibuka ke `0.0.0.0`.
- **Limit JVM (`mc-run.sh`):** `-Xms1G -Xmx3G` dengan Aikar's G1GC flags (tanpa `-XX:+AlwaysPreTouch`).
- **Limit Systemd (`minecraft.service`, terverifikasi aktif di LXC cgroup v2):**
  - `MemoryMax=4608M` (4.5 GiB hard cap agar tidak pernah mengganggu RAM TA)
  - `CPUQuota=300%` (maksimal setara 3 vCPU dari 8 vCPU)
  - `CPUWeight=50` & `Nice=5` (prioritas CPU lebih rendah dari layanan TA)
  - `OOMScoreAdjust=500` (jika RAM container penuh, kernel mengorbankan Minecraft sebelum n8n/Postgres/Redis)
  - `TasksMax=512`, `Restart=on-failure` (`RestartSec=10`, batas `3` kali dalam `300` detik)

---

## 4. Cara Mengakses & Mengelola Server

### A. Bermain Solo (Dari Jaringan Kampus / VPN Kampus) — *Teruji Berhasil*
1. Buka Windows PowerShell, jalankan tunnel SSH:
   ```powershell
   ssh -L 25565:127.0.0.1:25565 minecraft
   ```
   *(Biarkan jendela PowerShell ini tetap terbuka selama bermain.)*
2. Buka Minecraft Java Edition versi **26.3** → **Multiplayer** → **Direct Connect / Add Server** → isi **`localhost:25565`**.

### B. Alias SSH Windows (`~/.ssh/config`)
- **SSH biasa / manajemen file:**
  ```powershell
  ssh minecraft
  ```
- **Masuk langsung ke Console Minecraft (`tmux`):**
  ```powershell
  ssh minecraft-console
  ```
  > **PERHATIAN:** Untuk keluar dari console tanpa mematikan server, tekan **`Ctrl+B`** lalu lepas dan tekan **`D`**. **JANGAN** tekan `Ctrl+C`.

### C. Transfer File / Upload World via FileZilla atau WinSCP (SFTP)
- **Protocol:** `SFTP`
- **Host:** `172.22.44.36` | **Port:** `22`
- **User:** `minecraft`
- **Logon Type:** Key file → pilih **`C:\Users\ASUS V16\.ssh\minecraft_key`** *(jika FileZilla/WinSCP meminta format `.ppk`, WinSCP akan otomatis menawarkan konversi, atau pakai `scp` di PowerShell lewat alias `minecraft`)*.
- **Target folder world:** `/home/minecraft/server/world`

### D. Perintah Harian (via `ssh minecraft`)
- **Cek status & port:** `~/bin/mc status`
- **Lihat 80 baris log terakhir:** `~/bin/mc logs` (atau `~/bin/mc logs -f` untuk live log)
- **Kirim perintah console tanpa masuk tmux:**
  - Tambah teman ke whitelist: `~/bin/mc cmd "whitelist add NamaTeman"`
  - Jadikan OP: `~/bin/mc cmd "op NamaTeman"`
- **Backup manual:** `~/bin/mc backup`
- **Start / Stop / Restart service (butuh `ssh ta-vps` atau `yose` dengan `sudo`):**
  ```bash
  sudo systemctl start minecraft.service
  sudo systemctl stop minecraft.service
  sudo systemctl restart minecraft.service
  ```

---

## 5. Status Akses Teman (`playit.gg`) & Solusi Alternatif

- **Alamat playit publik:** **Belum aktif** (tidak ada tunnel online karena agent diblokir firewall jaringan).
- **Penyebab teknis terverifikasi:**
  - Koneksi HTTPS keluar ke `https://api.playit.gg` (`443/tcp`) berhasil dan proses klaim agent (`https://playit.gg/claim/7a281a12b0`) selesai.
  - Namun daemon `playit` (`v2.0.2`) hanya memakai **UDP port `5525`** (`DualStackUdpSocket`) untuk terhubung ke server kontrol (`209.25.142.1:5525`), dan semua paket ping UDP `5525` mengalami `timeout waiting for pong`. Tes UDP port lain (`162.159.200.1:123`) juga timeout, sementara DNS (`53/udp`) berjalan. IPv6 `[2602:fbaf:80c::1]:5525` gagal karena container LXC tidak memiliki rute IPv6.
  - Karena aturan tegas proyek melarang bypass pembatasan jaringan kampus, `playit.service` dimatikan (`disabled`) agar tidak memenuhi log.
- **Langkah jika ingin tetap memakai akses untuk teman:**
  1. **Minta izin admin jaringan kampus** untuk membuka outbound UDP `5525` bagi IP `172.22.44.36`, lalu jalankan `sudo systemctl enable --now playit.service` dan buat tunnel Minecraft Java ke `127.0.0.1:25565` di dashboard `playit.gg`.
  2. **Atau gunakan tunnel berbasis TCP port `443`** yang diizinkan admin (misalnya tunnel TCP via VPS pribadi dengan `ssh -R` / `frp` / `ngrok tcp`, mirip cara `ta-n8n-ngrok` bekerja di `443/tcp`).

> **Catatan Keamanan Penting (`online-mode=false`):**
> Karena mode offline aktif, server tidak memverifikasi akun ke Mojang. Saat ini server aman karena hanya listen di `127.0.0.1:25565` (harus lewat SSH key Anda). **Jika nanti Anda membuka akses publik untuk teman (lewat playit/VPS)**, pasang plugin login/password seperti **AuthMeReloaded** di folder `plugins/` agar orang asing yang menebak username `Aethyrnal` tidak bisa langsung masuk sebagai OP!

---

## 6. Menambah Plugin & Migrasi World Lama (`1.21.11`) Nanti

### A. Menambah Plugin Quality of Life (mis. Market)
- Karena server memakai **Purpur**, gunakan plugin **Paper/Purpur/Spigot** (`.jar`), **bukan** mod Fabric/Forge.
- Taruh file `.jar` plugin (pastikan kompatibel dengan `Purpur 26.3` / Paper API terbaru) ke `/home/minecraft/server/plugins/`, lalu jalankan `sudo systemctl restart minecraft.service`.
- Jika nanti memakai banyak plugin berat dan RAM mendekati batas, naikkan `-Xmx` di `/usr/local/libexec/mc-run.sh` dan `MemoryMax` di `/etc/systemd/system/minecraft.service` (perlu `sudo`, dan tetap sisakan minimal 8–10 GiB untuk TA).

### B. Migrasi World Lama (`1.21.11` Vanilla)
- Karena server sekarang versi **`26.3`** dan world lama Anda **`1.21.11`**, memuat world tersebut akan **meng-upgrade format world secara permanen** (tidak bisa diturunkan kembali ke `1.21.11`).
- Selalu buat salinan cadangan (backup) folder world asli di Windows sebelum diunggah.
- Saat siap memindahkan: hentikan server dulu (`sudo systemctl stop minecraft.service`), backup folder `world` yang ada sekarang, unggah isi world lama ke `/home/minecraft/server/world/` (pastikan `level.dat` ada langsung di dalam `world/`), pastikan kepemilikan `minecraft:minecraft`, lalu nyalakan lagi (`sudo systemctl start minecraft.service`) dan pantau log untuk memastikan dimensi Overworld/Nether/End (`DIM-1`, `DIM1`) terbaca normal.

---

## 7. Langkah Rollback (Jika Ingin Menghapus Setup Minecraft Sepenuhnya)

Seluruh perubahan terpisah total dari `/opt/ta-n8n`. Untuk membatalkan setup tanpa menyentuh TA/n8n:
```bash
sudo systemctl disable --now minecraft.service playit.service minecraft-backup.timer
sudo rm -f /etc/systemd/system/minecraft.service /etc/systemd/system/playit.service /etc/systemd/system/minecraft-backup.service /etc/systemd/system/minecraft-backup.timer
sudo rm -f /usr/local/libexec/mc-run.sh /usr/local/libexec/mc-stop.sh
sudo systemctl daemon-reload
# Opsional jika ingin menghapus user beserta server (cadangkan /home/minecraft/backups dulu jika perlu):
# sudo userdel -r minecraft
```
Di Windows, kembalikan SSH config asli dari `C:\Users\ASUS V16\.ssh\config.bak-20261118`.

---

## 8. Perbandingan Kondisi TA Sebelum vs Sesudah

| Parameter | Baseline Awal | Kondisi Akhir (Saat Purpur Aktif) | Status |
|---|---|---|---|
| `n8n-fresh` | `running`, `RestartCount=0`, `09:44:36Z` | `running`, `RestartCount=0`, `09:44:36Z` | Tidak berubah |
| `n8n-worker` | `running`, `RestartCount=0`, `09:44:36Z` | `running`, `RestartCount=0`, `09:44:36Z` | Tidak berubah |
| `postgres` | `running (healthy)`, `RestartCount=0`, `09:39:09Z` | `running (healthy)`, `RestartCount=0`, `09:39:09Z` | Tidak berubah |
| `redis` | `running (healthy)`, `RestartCount=0`, `09:44:31Z` | `running (healthy)`, `RestartCount=0`, `09:44:31Z` | Tidak berubah |
| `n8n-assistant-addons-v2-searxng-1` | `running`, `RestartCount=0`, `09:44:36Z` | `running`, `RestartCount=0`, `09:44:36Z` | Tidak berubah |
| `n8n-assistant-addons-v2-sandbox-api-1` | `running (healthy)`, `RestartCount=0`, `09:44:37Z` | `running (healthy)`, `RestartCount=0`, `09:44:37Z` | Tidak berubah |
| `n8n-assistant-addons-v2-sandbox-runner-1-1` | `running`, `RestartCount=0`, `09:44:43Z` | `running`, `RestartCount=0`, `09:44:43Z` | Tidak berubah |
| `n8n-assistant-addons-v2-sandbox-certs-1` | `exited (0)`, `RestartCount=0`, `09:44:36Z` | `exited (0)`, `RestartCount=0`, `09:44:36Z` | Tidak berubah |
| Layanan `docker`, `ta-n8n-stack`, `ta-n8n-ngrok` | `active`, `active`, `active` | `active`, `active`, `active` | Tidak berubah |
| `MemAvailable` | `14541 MiB` | `13639 MiB` *(> 6 GiB limit aman)* | Aman |
| Disk `/` (`200G` quota) | `14G` used / `187G` avail | `14G` used / `187G` avail | Aman |
| Port `0.0.0.0` baru | Tidak ada (`22`, `5678`) | Tidak ada (`25565` hanya di `127.0.0.1`) | Aman |

---

## 9. Verified vs Assumed vs Unknown

- **Verified (Terbukti Langsung dari Output):**
  - Isolasi user `minecraft` (ditolak membaca `/home/yose`, `/opt/ta-n8n`, `docker`, `sudo`), dan `yose` tidak bisa membaca `/home/minecraft`.
  - Checksum Temurin 21, Temurin 25, Purpur `26.3` (build `2659`), dan `playit` `v2.0.2`.
  - Limit cgroup systemd (`MemoryMax=4608M`, `CPUQuota=300%`, `CPUWeight=50`, `Nice=5`, `OOMScoreAdjust=500`, `TasksMax=512`) aktif di proses Java inside Proxmox LXC.
  - Koneksi solo via `ssh -L 25565:127.0.0.1:25565 minecraft` berhasil melakukan Minecraft Server List Ping (`Purpur 26.3`, protocol `777`, `0/4` players).
  - Outbound `playit` ke `209.25.142.1:5525` (UDP) timeout dan `[2602:fbaf:80c::1]:5525` unreachable, sedangkan `api.playit.gg:443` (TCP) dan `1.1.1.1:53` (UDP) berhasil.
  - Seluruh 8 kontainer TA/n8n tidak terganggu sebelum maupun sesudah setiap tahap.
- **Assumed (Asumsi Wajar):**
  - Client Minecraft Java versi `26.3` Anda dapat login dengan username `Aethyrnal` di mode `online-mode=false` (diuji via packet SLP; login client penuh belum dites oleh Anda).
  - Firewall kampus memang sengaja memblokir outbound UDP non-DNS (`5525`, `123`) di tingkat gateway `172.22.1.1`.
- **Unknown (Belum Diketahui):**
  - Apakah admin HPC/jaringan kampus bersedia membuka outbound UDP `5525` atau mengizinkan tunnel TCP eksternal untuk bermain bersama teman.
  - Besaran kebutuhan RAM aktual jika nanti banyak plugin dan 4 pemain aktif bersamaan (terutama saat workload TA/video/sandbox sedang sibuk).
