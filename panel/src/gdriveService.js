"use strict";

const crypto = require("crypto");
const fsSync = require("fs");
const fs = require("fs/promises");
const { Readable } = require("stream");
const { pipeline } = require("stream/promises");

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const DRIVE_FILES_URL = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files";
const DRIVE_SCOPES = [
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");
const ROOT_FOLDER_NAME = "MC-Panel-Backups";
const STATE_TTL_MS = 10 * 60 * 1000;

function computeFileMd5(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("md5");
    const stream = fsSync.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function escapeDriveQueryValue(val) {
  return String(val || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function createGdriveService({
  db,
  clientId = "",
  clientSecret = "",
  redirectUri = "",
  tokenKey = "",
  fetchImpl = globalThis.fetch,
  chunkBytes = 8 * 1024 * 1024,
  now = () => Date.now(),
} = {}) {
  const cleanClientId = String(clientId || "").trim();
  const cleanClientSecret = String(clientSecret || "").trim();
  const cleanRedirectUri = String(redirectUri || "").trim();
  const keySeed = String(tokenKey || "mc-panel-ephemeral-gdrive-key");
  const aesKey = crypto.createHash("sha256").update(keySeed).digest();
  const hmacKey = crypto.createHash("sha256").update(`state:${keySeed}`).digest();

  function isConfigured() {
    return Boolean(cleanClientId && cleanClientSecret && cleanRedirectUri);
  }

  function getPublicConfig() {
    return {
      configured: isConfigured(),
      redirectUri: cleanRedirectUri,
    };
  }

  function encryptToken(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
    const ct = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${ct.toString("base64url")}`;
  }

  function decryptToken(encoded) {
    const parts = String(encoded || "").split(":");
    if (parts.length !== 4 || parts[0] !== "v1") {
      throw new Error("Invalid encrypted token format");
    }
    const iv = Buffer.from(parts[1], "base64url");
    const tag = Buffer.from(parts[2], "base64url");
    const ct = Buffer.from(parts[3], "base64url");
    const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  }

  function signStatePayload(payloadB64) {
    return crypto.createHmac("sha256", hmacKey).update(payloadB64).digest("base64url");
  }

  function createAuthState({ userId, serverId }) {
    const payload = {
      userId: Number(userId),
      serverId: String(serverId || "main"),
      nonce: crypto.randomBytes(12).toString("base64url"),
      exp: now() + STATE_TTL_MS,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    return `${payloadB64}.${signStatePayload(payloadB64)}`;
  }

  function verifyAuthState(state) {
    const parts = String(state || "").split(".");
    if (parts.length !== 2) {
      const err = new Error("Invalid OAuth state");
      err.statusCode = 400;
      throw err;
    }
    const [payloadB64, sigB64] = parts;
    const expected = signStatePayload(payloadB64);
    const a = Buffer.from(sigB64, "utf8");
    const b = Buffer.from(expected, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      const err = new Error("Invalid OAuth state signature");
      err.statusCode = 400;
      throw err;
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      const err = new Error("Malformed OAuth state");
      err.statusCode = 400;
      throw err;
    }
    if (!payload?.exp || now() > payload.exp) {
      const err = new Error("OAuth session expired; please try connecting again");
      err.statusCode = 400;
      throw err;
    }
    return payload;
  }

  function assertConfigured() {
    if (!isConfigured()) {
      const err = new Error(
        "Google Drive OAuth belum dikonfigurasi di server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)."
      );
      err.statusCode = 503;
      throw err;
    }
  }

  function buildAuthUrl({ userId, serverId }) {
    assertConfigured();
    const state = createAuthState({ userId, serverId });
    const params = new URLSearchParams({
      client_id: cleanClientId,
      redirect_uri: cleanRedirectUri,
      response_type: "code",
      scope: DRIVE_SCOPES,
      access_type: "offline",
      prompt: "consent select_account",
      include_granted_scopes: "true",
      state,
    });
    return `${GOOGLE_AUTH_URL}?${params.toString()}`;
  }

  async function postForm(url, fields) {
    const body = new URLSearchParams(fields).toString();
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const data = await res.json().catch(() => ({}));
    return { res, data };
  }

  async function ensureFolder(accessToken, name, parentId = null) {
    const clauses = [
      "mimeType = 'application/vnd.google-apps.folder'",
      "trashed = false",
      `name = '${escapeDriveQueryValue(name)}'`,
    ];
    if (parentId) clauses.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
    const q = encodeURIComponent(clauses.join(" and "));
    const searchRes = await fetchImpl(`${DRIVE_FILES_URL}?q=${q}&fields=files(id,name)&pageSize=10`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!searchRes.ok) {
      const detail = await searchRes.text().catch(() => "");
      throw new Error(`Google Drive folder lookup failed (${searchRes.status}): ${detail.slice(0, 160)}`);
    }
    const found = await searchRes.json().catch(() => ({}));
    if (Array.isArray(found.files) && found.files.length > 0 && found.files[0].id) {
      return String(found.files[0].id);
    }

    const createRes = await fetchImpl(`${DRIVE_FILES_URL}?fields=id,name`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name,
        mimeType: "application/vnd.google-apps.folder",
        ...(parentId ? { parents: [parentId] } : {}),
      }),
    });
    if (!createRes.ok) {
      const detail = await createRes.text().catch(() => "");
      throw new Error(`Google Drive folder create failed (${createRes.status}): ${detail.slice(0, 160)}`);
    }
    const created = await createRes.json();
    return String(created.id);
  }

  async function folderExists(accessToken, folderId) {
    if (!folderId) return false;
    const res = await fetchImpl(`${DRIVE_FILES_URL}/${encodeURIComponent(folderId)}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => ({}));
    return Boolean(data.id) && !data.trashed;
  }

  async function handleOAuthCallback({ code, state, expectedUserId }) {
    assertConfigured();
    const parsedState = verifyAuthState(state);
    if (Number(parsedState.userId) !== Number(expectedUserId)) {
      const err = new Error("OAuth state does not match current session user");
      err.statusCode = 403;
      throw err;
    }
    if (!code) {
      const err = new Error("Missing authorization code from Google");
      err.statusCode = 400;
      throw err;
    }

    const { res: tokenRes, data: tokenData } = await postForm(GOOGLE_TOKEN_URL, {
      code: String(code),
      client_id: cleanClientId,
      client_secret: cleanClientSecret,
      redirect_uri: cleanRedirectUri,
      grant_type: "authorization_code",
    });
    if (!tokenRes.ok || !tokenData.access_token) {
      const msg = tokenData.error_description || tokenData.error || `HTTP ${tokenRes.status}`;
      const err = new Error(`Google OAuth token exchange failed: ${msg}`);
      err.statusCode = 502;
      throw err;
    }

    const userInfoRes = await fetchImpl(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const userInfo = await userInfoRes.json().catch(() => ({}));
    const email = String(userInfo.email || "").trim().toLowerCase();
    if (!userInfoRes.ok || !email) {
      const err = new Error("Could not read Google account email address");
      err.statusCode = 502;
      throw err;
    }

    const existing = db.getGdriveAccountByUserAndEmail(expectedUserId, email);
    let refreshTokenEnc;
    if (tokenData.refresh_token) {
      refreshTokenEnc = encryptToken(tokenData.refresh_token);
    } else if (existing?.refreshTokenEnc) {
      refreshTokenEnc = existing.refreshTokenEnc;
    } else {
      const err = new Error(
        "Google did not return a refresh token. Please remove MC Panel access in your Google Account and reconnect."
      );
      err.statusCode = 400;
      throw err;
    }

    const rootFolderId = await ensureFolder(tokenData.access_token, ROOT_FOLDER_NAME, null);
    const account = db.upsertGdriveAccount({
      userId: expectedUserId,
      email,
      refreshTokenEnc,
      rootFolderId,
    });
    return { account, serverId: parsedState.serverId };
  }

  async function getAccessToken(accountId) {
    assertConfigured();
    const account = db.getGdriveAccountById(accountId);
    if (!account) {
      const err = new Error("Google Drive account not found");
      err.statusCode = 404;
      throw err;
    }
    let refreshToken;
    try {
      refreshToken = decryptToken(account.refreshTokenEnc);
    } catch {
      const msg = "Token Google Drive tidak dapat didekripsi. Klik Hubungkan Ulang.";
      db.setGdriveAccountError(account.id, msg);
      const err = new Error(msg);
      err.statusCode = 401;
      throw err;
    }

    const { res, data } = await postForm(GOOGLE_TOKEN_URL, {
      client_id: cleanClientId,
      client_secret: cleanClientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    });
    if (!res.ok || !data.access_token) {
      const msg =
        data.error === "invalid_grant" || res.status === 400 || res.status === 401
          ? "Token Google Drive kedaluwarsa atau dicabut. Klik Hubungkan Ulang."
          : `Gagal memperbarui token Google Drive (${data.error || res.status}).`;
      db.setGdriveAccountError(account.id, msg);
      const err = new Error(msg);
      err.statusCode = 401;
      throw err;
    }
    if (account.lastError) {
      db.setGdriveAccountError(account.id, null);
    }
    return { accessToken: data.access_token, account };
  }

  async function deleteDriveFileWithToken(accessToken, fileId) {
    if (!fileId) return;
    const res = await fetchImpl(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Google Drive delete failed (${res.status})`);
    }
  }

  async function deleteDriveFile({ accountId, fileId }) {
    if (!fileId || !accountId) return;
    const { accessToken } = await getAccessToken(accountId);
    await deleteDriveFileWithToken(accessToken, fileId);
  }

  async function uploadBackupFile({ accountId, serverId, filePath, filename, onStep = () => {} }) {
    const { accessToken, account } = await getAccessToken(accountId);

    let rootFolderId = account.rootFolderId;
    if (!(await folderExists(accessToken, rootFolderId))) {
      rootFolderId = await ensureFolder(accessToken, ROOT_FOLDER_NAME, null);
      db.updateGdriveAccountFolder(account.id, rootFolderId);
    }
    const serverFolderId = await ensureFolder(accessToken, String(serverId || "main"), rootFolderId);

    onStep("Menghitung checksum MD5 lokal");
    const [localMd5, st] = await Promise.all([computeFileMd5(filePath), fs.stat(filePath)]);
    const totalSize = st.size;

    const initRes = await fetchImpl(
      `${DRIVE_UPLOAD_URL}?uploadType=resumable&fields=id,name,md5Checksum,size,webViewLink`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Type": "application/gzip",
          "X-Upload-Content-Length": String(totalSize),
        },
        body: JSON.stringify({
          name: filename,
          parents: [serverFolderId],
        }),
      }
    );
    if (!initRes.ok) {
      const detail = await initRes.text().catch(() => "");
      throw new Error(`Gagal memulai upload Google Drive (${initRes.status}): ${detail.slice(0, 160)}`);
    }
    const sessionUrl = initRes.headers.get("location");
    if (!sessionUrl) {
      throw new Error("Google Drive did not return a resumable upload URL");
    }

    const fh = await fs.open(filePath, "r");
    let uploadedMeta = null;
    try {
      let offset = 0;
      const stepSize = Math.max(1, Number(chunkBytes));
      while (offset < totalSize) {
        const len = Math.min(stepSize, totalSize - offset);
        const buf = Buffer.allocUnsafe(len);
        const { bytesRead } = await fh.read(buf, 0, len, offset);
        if (bytesRead <= 0) break;
        const payload = bytesRead === len ? buf : buf.subarray(0, bytesRead);
        const end = offset + bytesRead - 1;
        const pct = Math.min(99, Math.round(((end + 1) / totalSize) * 100));
        onStep(`Mengunggah ke Google Drive (${pct}%)`);

        let chunkRes = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            chunkRes = await fetchImpl(sessionUrl, {
              method: "PUT",
              headers: {
                "Content-Length": String(payload.length),
                "Content-Type": "application/gzip",
                "Content-Range": `bytes ${offset}-${end}/${totalSize}`,
              },
              body: payload,
            });
            if (chunkRes.status >= 500 && attempt < 2) {
              continue;
            }
            break;
          } catch (err) {
            lastErr = err;
            if (attempt >= 2) throw err;
          }
        }
        if (!chunkRes) throw lastErr || new Error("Chunk upload failed");

        if (chunkRes.status === 200 || chunkRes.status === 201) {
          uploadedMeta = await chunkRes.json();
          offset = totalSize;
          break;
        }
        if (chunkRes.status === 308) {
          const rangeHeader = chunkRes.headers.get("range");
          const matched = rangeHeader ? rangeHeader.match(/bytes=0-(\d+)/i) : null;
          offset = matched ? Number(matched[1]) + 1 : end + 1;
          continue;
        }
        const detail = await chunkRes.text().catch(() => "");
        throw new Error(`Upload chunk ke Google Drive gagal (${chunkRes.status}): ${detail.slice(0, 160)}`);
      }
    } finally {
      await fh.close();
    }

    if (!uploadedMeta?.id) {
      throw new Error("Google Drive upload finished without returning file metadata");
    }

    const remoteMd5 = String(uploadedMeta.md5Checksum || "").toLowerCase();
    if (!remoteMd5 || remoteMd5 !== localMd5.toLowerCase()) {
      await deleteDriveFileWithToken(accessToken, uploadedMeta.id).catch(() => {});
      throw new Error(
        `Verifikasi MD5 gagal (lokal=${localMd5.slice(0, 10)}, drive=${remoteMd5.slice(0, 10)}). File di Drive dibatalkan & file lokal tetap aman.`
      );
    }

    onStep("Verifikasi MD5 Google Drive cocok");
    return {
      fileId: String(uploadedMeta.id),
      webViewLink:
        uploadedMeta.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(uploadedMeta.id)}/view`,
      md5Checksum: remoteMd5,
      sizeBytes: totalSize,
      email: account.email,
    };
  }

  async function downloadBackupFile({ accountId, fileId, destPath, onStep = () => {} }) {
    onStep("Mengunduh backup dari Google Drive");
    const { accessToken } = await getAccessToken(accountId);
    const res = await fetchImpl(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      throw new Error(`Gagal mengunduh backup dari Google Drive (${res.status})`);
    }
    try {
      if (res.body && typeof res.body.getReader === "function") {
        const ws = fsSync.createWriteStream(destPath);
        await pipeline(Readable.fromWeb(res.body), ws);
      } else {
        const buf = Buffer.from(await res.arrayBuffer());
        await fs.writeFile(destPath, buf);
      }
    } catch (err) {
      await fs.rm(destPath, { force: true }).catch(() => {});
      throw err;
    }
    return destPath;
  }

  return {
    isConfigured,
    getPublicConfig,
    encryptToken,
    decryptToken,
    createAuthState,
    verifyAuthState,
    buildAuthUrl,
    handleOAuthCallback,
    getAccessToken,
    ensureFolder,
    uploadBackupFile,
    downloadBackupFile,
    deleteDriveFile,
  };
}

module.exports = {
  ROOT_FOLDER_NAME,
  DRIVE_SCOPES,
  computeFileMd5,
  createGdriveService,
};
