"use strict";

// Turns the API's English errors into plain Indonesian that says what to do next.
// The first matching pattern wins. Unknown messages are shown as they are.

const BUSY_TEXT = "Backup atau perubahan world lain masih berjalan. Tunggu sampai selesai, lalu coba lagi.";
const STARTING_TEXT = "Server masih bersiap. Tunggu sampai statusnya Menyala, lalu coba lagi.";
const BAD_ARCHIVE_TEXT = "Arsip ini rusak atau tidak bisa dibaca. Buat ulang arsipnya, lalu coba lagi.";
const UNSAFE_ARCHIVE_TEXT = "Arsip ini berisi jalur atau tautan yang tidak aman, jadi tidak dipasang. Pakai arsip lain.";
const RETRY_UPLOAD_TEXT = "Upload terputus. Mulai lagi dari awal.";

const ERROR_TEXTS = [
  // Login and accounts
  [/^Invalid username or password/, "Username atau password salah. Periksa lagi, lalu coba masuk."],
  [/^Too many failed login attempts.*in (\d+)s/, (m) => `Terlalu banyak percobaan masuk. Coba lagi dalam ${Math.max(1, Math.ceil(m[1] / 60))} menit.`],
  [/^(Authentication required|Session user not found)/, "Sesi berakhir. Silakan masuk lagi."],
  [/^Current password is incorrect/, "Password sekarang salah. Ketik ulang password yang kamu pakai untuk masuk."],
  [/password must be 8-128/i, "Password harus 8 sampai 128 karakter."],
  [/^(Missing permission|Admin permission)/, "Akunmu tidak punya izin untuk ini. Minta admin menambah izinnya."],
  [/^Username must be/, "Username harus 3 sampai 32 karakter: huruf, angka, titik, strip, atau garis bawah."],
  [/^Username already exists/, "Username itu sudah dipakai. Pilih yang lain."],
  [/^User not found/, "Pengguna itu sudah tidak ada. Muat ulang halaman ini."],
  [/^Cannot (deactivate|demote|delete) your own/, "Kamu tidak bisa mengubah atau menghapus akun admin yang sedang kamu pakai."],
  [/^(At least one active admin|Cannot delete the last active admin)/, "Harus ada minimal satu admin aktif. Buat admin lain dulu."],

  // Server state
  [/^Server not found or not shared/, "Server itu tidak ada atau tidak dibagikan ke akunmu."],
  [/^Choose a server first/, "Pilih server dulu dari menu Server."],
  [/^Another backup|^A backup or world change/, BUSY_TEXT],
  [/still starting|Server is starting/, STARTING_TEXT],
  [/^Server is offline|^Start the server to change|^Server must be Running/, "Server sedang mati. Nyalakan dulu, lalu coba lagi."],
  [/^The server did not answer in time/, "Server tidak menjawab tepat waktu. Perintahnya mungkin tetap berjalan, jadi cek dulu sebelum mengirim lagi."],
  [/^The server refused this change: (.*)/, (m) => `Server menolak perubahan ini: ${m[1]}`],
  [/Resource lock|Resource Lock/, "Server belum bisa dinyalakan karena komputernya sedang dipakai pekerjaan lain. Coba lagi nanti."],

  // Players and commands
  [/^Invalid Minecraft username/, "Nama pemain harus 3 sampai 16 karakter: huruf, angka, atau garis bawah."],
  [/^Target player must be different/, "Pilih pemain lain sebagai tujuan."],
  [/^Command cannot be empty/, "Ketik perintahnya dulu."],
  [/^Single-line commands only/, "Perintah harus satu baris."],

  // Settings
  [/^(\S+) must be a whole number from (-?\d+) to (-?\d+)/, (m) => `${m[1]} harus berupa angka dari ${m[2]} sampai ${m[3]}.`],
  [/^(\S+) cannot be empty/, (m) => `${m[1]} tidak boleh kosong.`],
  [/^(\S+) can have at most (\d+) characters on (\d+) line/, (m) => `${m[1]} paling banyak ${m[2]} karakter dalam ${m[3]} baris.`],
  [/^(\S+) has a mistake(?: on line (\d+))?: (.*)/s, (m) => `Ada kesalahan penulisan di ${m[1]}${m[2] ? ` baris ${m[2]}` : ""}: ${m[3]}`],

  // Files
  [/^Stop the server before changing world files/, "Matikan server dulu untuk mengubah file world."],
  [/^This file changed on the server/, "File ini sudah berubah di server sejak kamu buka. Salin editanmu, tutup, lalu buka lagi."],
  [/^(.+) already exists$/, (m) => `${m[1]} sudah ada. Pakai nama lain.`],
  [/^(.+) is already a folder/, (m) => `${m[1]} sudah ada sebagai folder. Pakai nama lain.`],
  [/^Not found: (.*)/, (m) => `${m[1]} tidak ditemukan. Mungkin sudah dipindah atau dihapus. Muat ulang daftarnya.`],
  [/too big to open|over the 2 MB limit|exceeds 512 KB/, "File ini terlalu besar untuk dibuka di sini. Unduh, lalu edit di komputermu."],
  [/not a text file|compressed file cannot be shown/, "File ini bukan teks, jadi tidak bisa dibuka di sini. Unduh saja."],
  [/^Files can be at most|^totalSize must be/, "Ukuran file paling besar 8 GB."],
  [/upload was interrupted|Invalid upload|Upload session not found|Missing uploaded chunk|aborted by client|Invalid uploadId/, RETRY_UPLOAD_TEXT],
  [/can no longer be cancelled/, "World ini sudah mulai dipasang, jadi tidak bisa dibatalkan."],
  [/cannot be placed inside itself/, "Folder tidak bisa dipindahkan ke dalam dirinya sendiri."],
  [/^Two items would both become (.*)/, (m) => `Ada dua item yang akan bernama ${m[1]}. Ganti nama salah satunya dulu.`],
  [/^The destination folder does not exist/, "Folder tujuan sudah tidak ada. Pilih folder lain."],
  [/^The main folder itself/, "Folder utama tidak bisa diubah."],
  [/^That folder is used by the panel/, "Folder itu dipakai panel, jadi tidak bisa dibuka."],
  [/Symbolic links are not supported|Symlink config/, "Tautan file tidak didukung di sini."],
  [/no longer in the trash/, "Item itu sudah tidak ada di Sampah. Muat ulang daftarnya."],
  [/^Type at least 2/, "Ketik minimal 2 huruf."],
  [/^Nothing selected/, "Pilih file dulu."],
  [/^(Invalid path|Part of that path|That is not a|That cannot be downloaded)/, "Lokasi itu tidak bisa dibuka. Muat ulang daftarnya, lalu coba lagi."],

  // World archives and mods
  [/must contain level\.dat|valid level\.dat/, "Tidak ada level.dat di dalam arsip. Pastikan isinya folder world Minecraft."],
  [/multiple level\.dat/, "Arsip ini berisi lebih dari satu world. Sisakan satu, lalu buat ulang arsipnya."],
  [/unsafe|forbidden symlink|escapes/, UNSAFE_ARCHIVE_TEXT],
  [/^Only \.zip/, "Gunakan file .zip, .tar.gz, atau .tgz."],
  [/^Archive is empty/, "Arsip ini kosong. Pilih arsip lain."],
  [/^Invalid \.jar|^Invalid mod filename/, "File ini bukan mod .jar yang valid. Unduh ulang modnya, lalu coba lagi."],
  [/^Mod not found/, "Mod itu sudah tidak ada. Muat ulang daftarnya."],
  [/Invalid tar\.gz|ZIP|Zip64/, BAD_ARCHIVE_TEXT],
  [/^levelSeed/, "Seed paling banyak 100 karakter dalam satu baris."],
  [/^World folder/, "World belum ada. Nyalakan server sekali supaya world dibuat, lalu coba lagi."],

  // Backups and Google Drive
  [/^Backup not found/, "Backup itu sudah tidak ada. Muat ulang halaman ini."],
  [/^Backup archive missing/, "File backup ini tidak ada di server. Pakai backup lain."],
  [/^Job not found/, "Proses itu tidak ditemukan. Panel mungkin baru dimulai ulang. Cek hasilnya sebelum mengulang."],
  [/another user's Google Drive/, "Akun Google Drive itu milik pengguna lain."],
  [/^Google Drive account not found|^Invalid Google Drive account/, "Akun Google Drive itu sudah tidak terhubung. Hubungkan lagi, lalu coba ulang."],
  [/OAuth (session expired|state)|Invalid OAuth|Malformed OAuth|Missing authorization code/, "Proses menghubungkan Google Drive tidak selesai. Coba hubungkan lagi."],
  [/Google (Drive OAuth|OAuth token exchange)/, "Google Drive belum bisa dipakai di panel ini. Hubungi admin panel."],

  // Adding servers
  [/^A server with id (\S+) already exists/, (m) => `ID ${m[1]} sudah dipakai. Pilih ID lain.`],
  [/^Data folder must be a full path/, "Tulis folder data lengkap, misalnya /servers/survival."],
  [/^Data folder must be inside (.*)/, (m) => `Folder data harus ada di dalam ${m[1].replace(/ or /g, " atau ")}.`],
  [/^Data folder (\S+) does not exist/, (m) => `Folder ${m[1]} tidak ada di panel. Pasang foldernya dulu di Docker.`],
  [/^(Container name|Public address|LAN address|Status address|RCON address) is not valid/, (m) => {
    const names = { "Container name": "Nama container", "Public address": "Alamat untuk pemain", "LAN address": "Alamat di jaringan yang sama", "Status address": "Host status", "RCON address": "Host RCON" };
    return `${names[m[1]]} tidak valid. Pakai huruf, angka, titik, dan strip saja.`;
  }],
  [/must be a port from/, "Port harus berupa angka dari 1 sampai 65535."],
];

// What an ordinary failure inside the panel looks like to the user.
const SERVER_ERROR_TEXT = "Panel gagal menjalankan ini karena server tidak menjawab. Coba lagi sebentar. Kalau masih gagal, hubungi admin panel.";
const NETWORK_ERROR_TEXT = "Tidak bisa terhubung ke panel. Periksa internetmu, lalu coba lagi.";

// Steps of long work that the API describes in technical words.
const STEP_TEXTS = {
  "Menghitung checksum MD5 lokal": "Menyiapkan file",
  "Verifikasi MD5 Google Drive cocok": "File di Google Drive sudah cocok",
};
const humanStep = (step) => STEP_TEXTS[step] || step;

function humanError(message, status) {
  const text = String(message || "");
  for (const [pattern, answer] of ERROR_TEXTS) {
    const match = text.match(pattern);
    if (match) return typeof answer === "function" ? answer(match) : answer;
  }
  if (!text || text === "Internal server error") {
    return status >= 500 || !status ? SERVER_ERROR_TEXT : "Permintaan ini ditolak. Muat ulang halaman, lalu coba lagi.";
  }
  return text;
}
