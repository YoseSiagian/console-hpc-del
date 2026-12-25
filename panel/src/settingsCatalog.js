"use strict";

// Settings for Minecraft 1.21.1 (NeoForge 21.1.268).
// Restores classic 1.21.1 server.properties keys (pvp, allow-nether, spawn-monsters,
// spawn-animals, spawn-npcs, enable-command-block) and uses 1.21.1 camelCase game rule names.

const GROUPS = [
  { id: "general", label: "Umum" },
  { id: "players", label: "Pemain" },
  { id: "world", label: "Dunia" },
  { id: "mobs", label: "Mob" },
  { id: "performance", label: "Performa" },
  { id: "access", label: "Akses" },
  { id: "chat", label: "Chat & pesan" },
  { id: "resource", label: "Resource pack" },
  { id: "advanced", label: "Lanjutan" },
];

const MAX_INT = 2147483647;

const bool = (key, group, label, description, def, extra) => ({
  key, group, label, description, type: "bool", default: def, ...extra,
});
const int = (key, group, label, description, def, min, max, extra) => ({
  key, group, label, description, type: "int", default: def, min, max, ...extra,
});
const choice = (key, group, label, description, def, options, extra) => ({
  key, group, label, description, type: "enum", default: def, options, ...extra,
});
const text = (key, group, label, description, def, maxLength, extra) => ({
  key, group, label, description, type: "string", default: def, maxLength, ...extra,
});

// `liveCommand` applies a property to a running server, so it does not need a restart.
const PROPERTIES = [
  text("motd", "general", "Deskripsi server (MOTD)", "Teks di daftar server Minecraft. Boleh 2 baris.", "A Minecraft Server", 250, { maxLines: 2, required: true }),
  int("max-players", "general", "Jumlah pemain maksimal", "Berapa pemain yang bisa masuk bersamaan.", "20", 1, 100),
  choice("difficulty", "general", "Tingkat kesulitan", "Peaceful berarti tanpa monster.", "easy", ["peaceful", "easy", "normal", "hard"], { liveCommand: (v) => `difficulty ${v}` }),
  choice("gamemode", "general", "Gamemode pemain baru", "Mode untuk pemain yang baru pertama masuk.", "survival", ["survival", "creative", "adventure", "spectator"], { liveCommand: (v) => `defaultgamemode ${v}` }),
  bool("force-gamemode", "general", "Paksa gamemode", "Kembalikan pemain ke gamemode di atas setiap kali masuk.", "false"),
  bool("hardcore", "general", "Hardcore", "Pemain yang mati menjadi spectator.", "false"),

  bool("pvp", "players", "PvP", "Pemain bisa saling menyerang.", "true"),
  bool("allow-flight", "players", "Izinkan terbang di Survival", "Cegah pemain di-kick karena terdeteksi terbang, misalnya karena lag.", "false"),
  int("player-idle-timeout", "players", "Kick pemain AFK (menit)", "0 berarti tidak pernah.", "0", 0, 1440),

  text("level-seed", "world", "Seed", "Hanya berlaku untuk world baru. Kosongkan untuk acak.", "", 100),
  choice("level-type", "world", "Tipe world", "Hanya berlaku untuk world baru.", "minecraft:normal", ["minecraft:normal", "minecraft:flat", "minecraft:amplified", "minecraft:large_biomes"]),
  bool("generate-structures", "world", "Buat struktur", "Desa, benteng, dan lainnya di chunk baru.", "true"),
  bool("allow-nether", "world", "Izinkan Nether", "Aktifkan dimensi Nether dan portalnya.", "true"),
  int("spawn-protection", "world", "Proteksi spawn (blok)", "Hanya OP yang bisa membangun di radius ini. 0 berarti mati.", "16", 0, 256),
  int("max-world-size", "world", "Batas ukuran world (blok)", "Radius terjauh yang bisa dijelajahi.", "29999984", 1, 29999984),

  bool("spawn-monsters", "mobs", "Monster muncul", "Zombie, skeleton, dan monster bermusuhan lainnya.", "true"),
  bool("spawn-animals", "mobs", "Hewan muncul", "Hewan pasif seperti sapi, domba, dan ayam.", "true"),
  bool("spawn-npcs", "mobs", "Villager muncul", "Izinkan villager muncul di desa.", "true"),

  int("view-distance", "performance", "Jarak pandang (chunk)", "Paling berpengaruh ke lag. 8 sampai 12 cukup untuk kebanyakan server.", "10", 2, 32, { warnAbove: 16 }),
  int("simulation-distance", "performance", "Jarak simulasi (chunk)", "Sejauh mana mob, tanaman dan redstone tetap berjalan.", "10", 2, 32, { warnAbove: 12 }),
  int("entity-broadcast-range-percentage", "performance", "Jarak mob terlihat (%)", "Turunkan untuk mengurangi beban jaringan.", "100", 10, 1000),
  int("pause-when-empty-seconds", "performance", "Jeda saat kosong (detik)", "0 atau kurang berarti tidak pernah dijeda.", "60", -1, 86400),
  bool("sync-chunk-writes", "performance", "Simpan chunk secara sinkron", "Lebih aman saat mati mendadak, tetapi lebih lambat.", "true"),
  int("network-compression-threshold", "performance", "Batas kompresi jaringan (byte)", "-1 mematikan kompresi.", "256", -1, 65535),
  int("max-tick-time", "performance", "Batas macet sebelum dimatikan (md)", "-1 mematikan pengaman ini.", "60000", -1, MAX_INT),

  bool("white-list", "access", "Whitelist", "Hanya pemain di daftar whitelist yang bisa masuk.", "false", { liveCommand: (v) => `whitelist ${v === "true" ? "on" : "off"}` }),
  bool("enforce-whitelist", "access", "Kick yang tidak di whitelist", "Keluarkan pemain online yang tidak ada di daftar.", "false"),
  bool("hide-online-players", "access", "Sembunyikan daftar pemain", "Nama pemain tidak terlihat di daftar server maupun di panel ini.", "false"),
  bool("log-ips", "access", "Catat alamat IP", "Simpan IP pemain di log.", "true"),
  bool("accepts-transfers", "access", "Terima pindahan server", "Izinkan pemain dikirim dari server lain.", "false"),
  choice("op-permission-level", "access", "Level izin OP baru", "4 berarti akses penuh.", "4", ["1", "2", "3", "4"]),

  bool("broadcast-console-to-ops", "chat", "Tampilkan perintah console ke OP", "", "true"),
  bool("broadcast-rcon-to-ops", "chat", "Tampilkan perintah panel ke OP", "", "true"),

  text("resource-pack", "resource", "URL resource pack", "Link langsung ke file .zip.", "", 500),
  text("resource-pack-sha1", "resource", "SHA-1 resource pack", "Disarankan, supaya pemain menerima versi terbaru.", "", 40),
  bool("require-resource-pack", "resource", "Wajib pakai resource pack", "Pemain yang menolak akan dikeluarkan.", "false"),
  text("resource-pack-prompt", "resource", "Pesan resource pack", "Teks saat pemain diminta mengunduh.", "", 300),

  bool("enable-command-block", "advanced", "Command block berfungsi", "Izinkan command block berjalan di world.", "false"),
  choice("region-file-compression", "advanced", "Kompresi file world", "", "deflate", ["deflate", "lz4", "none"]),
  choice("function-permission-level", "advanced", "Level izin function datapack", "", "2", ["1", "2", "3", "4"]),
  int("rate-limit", "advanced", "Batas paket per detik", "0 berarti tanpa batas.", "0", 0, 100000),
  int("max-chained-neighbor-updates", "advanced", "Batas update blok berantai", "", "1000000", -1, MAX_INT),
];

const rule = (key, group, label, description) => ({ key, group, label, description, type: "bool" });
const ruleInt = (key, group, label, description, max = MAX_INT, extra) => ({
  key, group, label, description, type: "int", min: 0, max, ...extra,
});

const GAMERULES = [
  rule("keepInventory", "players", "Keep inventory", "Item dan XP tidak hilang saat mati."),
  ruleInt("playersSleepingPercentage", "players", "Pemain tidur untuk lewati malam (%)", "0 berarti cukup 1 pemain.", 101),
  rule("doImmediateRespawn", "players", "Respawn langsung", "Lewati layar kematian."),
  rule("naturalRegeneration", "players", "Darah pulih sendiri", "Saat pemain kenyang."),
  rule("fallDamage", "players", "Damage jatuh", ""),
  rule("fireDamage", "players", "Damage api", ""),
  rule("drowningDamage", "players", "Damage tenggelam", ""),
  rule("freezeDamage", "players", "Damage membeku", ""),
  ruleInt("spawnRadius", "players", "Radius spawn acak (blok)", "Sebaran pemain baru di sekitar titik spawn."),
  rule("enderPearlsVanishOnDeath", "players", "Ender pearl hilang saat mati", ""),
  rule("doLimitedCrafting", "players", "Batasi crafting", "Hanya resep yang sudah terbuka."),
  ruleInt("playersNetherPortalDefaultDelay", "players", "Jeda portal Nether (tick)", "20 tick sama dengan 1 detik."),
  ruleInt("playersNetherPortalCreativeDelay", "players", "Jeda portal Nether di Creative (tick)", ""),

  rule("doDaylightCycle", "world", "Siklus siang dan malam", "Waktu terus berjalan."),
  rule("doWeatherCycle", "world", "Cuaca berubah", ""),
  rule("doFireTick", "world", "Api menyebar & membakar blok", "Matikan untuk mencegah kebakaran liar."),
  rule("doTileDrops", "world", "Blok menjatuhkan item", ""),
  rule("blockExplosionDropDecay", "world", "Sebagian blok hancur saat ledakan blok", ""),
  rule("tntExplosionDropDecay", "world", "Sebagian blok hancur saat ledakan TNT", ""),
  rule("projectilesCanBreakBlocks", "world", "Proyektil merusak blok", ""),
  rule("doVinesSpread", "world", "Tanaman rambat menyebar", ""),
  rule("waterSourceConversion", "world", "Air bisa jadi sumber baru", ""),
  rule("lavaSourceConversion", "world", "Lava bisa jadi sumber baru", ""),
  ruleInt("snowAccumulationHeight", "world", "Tinggi maksimal salju", "", 8),

  rule("doMobSpawning", "mobs", "Mob muncul alami", "Hewan dan monster."),
  rule("mobGriefing", "mobs", "Mob merusak blok", "Contohnya Creeper dan Enderman."),
  rule("doInsomnia", "mobs", "Phantom muncul", ""),
  rule("doPatrolSpawning", "mobs", "Patroli Pillager", ""),
  rule("disableRaids", "mobs", "Nonaktifkan raid", ""),
  rule("doTraderSpawning", "mobs", "Wandering Trader", ""),
  rule("doWardenSpawning", "mobs", "Warden muncul", ""),
  rule("doMobLoot", "mobs", "Mob menjatuhkan item", ""),
  rule("doEntityDrops", "mobs", "Entity menjatuhkan item", "Contohnya minecart dan bingkai."),
  rule("mobExplosionDropDecay", "mobs", "Sebagian blok hancur saat ledakan mob", ""),
  rule("forgiveDeadPlayers", "mobs", "Mob memaafkan pemain yang mati", ""),
  rule("universalAnger", "mobs", "Mob marah ke semua pemain", ""),
  ruleInt("maxEntityCramming", "mobs", "Batas mob berdesakan", "Lebih dari ini mulai kena damage. 0 berarti tanpa batas."),

  ruleInt("randomTickSpeed", "performance", "Kecepatan tumbuh tanaman", "Bawaan 3. Angka besar bikin lag.", MAX_INT, { warnAbove: 20 }),
  rule("spectatorsGenerateChunks", "performance", "Spectator membuat chunk baru", ""),

  rule("showDeathMessages", "chat", "Pesan kematian", ""),
  rule("announceAdvancements", "chat", "Pesan advancement", ""),
  rule("sendCommandFeedback", "chat", "Tampilkan hasil perintah", ""),
  rule("commandBlockOutput", "chat", "Pesan dari command block", ""),
  rule("logAdminCommands", "chat", "Catat perintah admin di log", ""),
  rule("globalSoundEvents", "chat", "Suara global", "Contohnya saat Wither muncul."),

  rule("reducedDebugInfo", "advanced", "Kurangi info F3", "Sembunyikan koordinat."),
  rule("disableElytraMovementCheck", "advanced", "Nonaktifkan cek gerakan Elytra", ""),
  ruleInt("maxCommandChainLength", "advanced", "Batas rantai perintah", ""),
  ruleInt("maxCommandForkCount", "advanced", "Batas cabang perintah", ""),
  ruleInt("commandModificationBlockLimit", "advanced", "Batas blok per perintah", ""),
];

module.exports = { GROUPS, PROPERTIES, GAMERULES };
