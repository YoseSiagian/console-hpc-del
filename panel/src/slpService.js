"use strict";

const net = require("net");

function encodeVarInt(value) {
  let num = Number(value);
  if (!Number.isInteger(num)) {
    throw new Error("VarInt value must be an integer");
  }
  let v = num >>> 0;
  const bytes = [];
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) {
      temp |= 0x80;
    }
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buf, offset = 0) {
  let value = 0;
  let numRead = 0;
  while (numRead < 5) {
    if (offset + numRead >= buf.length) {
      return null;
    }
    const byte = buf[offset + numRead];
    value |= (byte & 0x7f) << (7 * numRead);
    numRead += 1;
    if ((byte & 0x80) === 0) {
      return { value, length: numRead };
    }
  }
  throw new Error("VarInt too big");
}

function encodeMcString(str) {
  const utf8 = Buffer.from(String(str), "utf8");
  return Buffer.concat([encodeVarInt(utf8.length), utf8]);
}

function buildHandshakePacket(host, port, protocolVersion = 0) {
  const portBuf = Buffer.allocUnsafe(2);
  portBuf.writeUInt16BE(Number(port) & 0xffff, 0);

  const payload = Buffer.concat([
    encodeVarInt(0x00),
    encodeVarInt(protocolVersion),
    encodeMcString(host),
    portBuf,
    encodeVarInt(1), // Next state: Status
  ]);

  return Buffer.concat([encodeVarInt(payload.length), payload]);
}

function parseSlpResponse(json) {
  const online = Number(json?.players?.online ?? 0);
  const max = Number(json?.players?.max ?? 0);
  const players = Array.isArray(json?.players?.sample)
    ? json.players.sample
        .map((p) => (p && typeof p.name === "string" ? p.name.trim() : ""))
        .filter(Boolean)
    : [];
  const version = json?.version?.name ? String(json.version.name) : null;

  return {
    online: Number.isFinite(online) ? online : 0,
    max: Number.isFinite(max) ? max : 0,
    players,
    version,
    raw: json,
  };
}

function createSlpService({ host = "172.28.0.3", port = 25565, timeout = 2500 } = {}) {
  function ping() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let recvBuf = Buffer.alloc(0);
      let timer = null;

      const socket = net.createConnection({ host, port });

      function cleanup() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        socket.removeAllListeners();
        if (!socket.destroyed) {
          socket.destroy();
        }
      }

      function finishOk(result) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      }

      function finishErr(err) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }

      timer = setTimeout(() => {
        finishErr(new Error(`SLP ping timed out after ${timeout}ms`));
      }, timeout);
      if (timer.unref) timer.unref();

      socket.on("connect", () => {
        const handshake = buildHandshakePacket(host, port, 0);
        const statusReq = Buffer.from([0x01, 0x00]);
        socket.write(Buffer.concat([handshake, statusReq]));
      });

      socket.on("data", (chunk) => {
        recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
        try {
          const lenInfo = decodeVarInt(recvBuf, 0);
          if (!lenInfo) return;
          if (lenInfo.value <= 0 || lenInfo.value > 2 * 1024 * 1024) {
            finishErr(new Error(`Invalid SLP packet length: ${lenInfo.value}`));
            return;
          }
          const totalNeeded = lenInfo.length + lenInfo.value;
          if (recvBuf.length < totalNeeded) return;

          const body = recvBuf.subarray(lenInfo.length, totalNeeded);
          const idInfo = decodeVarInt(body, 0);
          if (!idInfo || idInfo.value !== 0x00) {
            finishErr(new Error(`Unexpected SLP packet ID: ${idInfo?.value}`));
            return;
          }
          const strLenInfo = decodeVarInt(body, idInfo.length);
          if (!strLenInfo) {
            finishErr(new Error("Incomplete SLP JSON length"));
            return;
          }
          const jsonStart = idInfo.length + strLenInfo.length;
          const jsonEnd = jsonStart + strLenInfo.value;
          if (jsonEnd > body.length) {
            finishErr(new Error("Truncated SLP JSON payload"));
            return;
          }
          const jsonText = body.subarray(jsonStart, jsonEnd).toString("utf8");
          const parsed = JSON.parse(jsonText);
          finishOk(parseSlpResponse(parsed));
        } catch (err) {
          finishErr(err);
        }
      });

      socket.on("error", (err) => finishErr(err));
      socket.on("end", () => finishErr(new Error("SLP socket ended before complete response")));
      socket.on("close", () => finishErr(new Error("SLP socket closed before complete response")));
    });
  }

  return {
    ping,
  };
}

module.exports = {
  encodeVarInt,
  decodeVarInt,
  encodeMcString,
  buildHandshakePacket,
  parseSlpResponse,
  createSlpService,
};
