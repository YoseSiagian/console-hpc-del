"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { PassThrough } = require("node:stream");

const { createDockerService, isLocalRconNoise } = require("../src/dockerService");

const STARTED = "[12:10:45] [RCON Listener #1/INFO] [minecraft/GenericThread]: Thread RCON Client /0:0:0:0:0:0:0:1 started";
const CLOSED =
  "[12:10:45] [RCON Client /0:0:0:0:0:0:0:1 #968/INFO] [minecraft/RconClient]: Thread RCON Client /0:0:0:0:0:0:0:1 shutting down";
const VISIBLE = [
  "[12:10:45] [RCON Listener #1/INFO] [minecraft/GenericThread]: Thread RCON Client /192.0.2.10 started",
  "[12:10:45] [RCON Client /203.0.113.7 #2/INFO] [minecraft/RconClient]: Thread RCON Client /203.0.113.7 shutting down",
  "[12:10:45] [Server thread/INFO] [minecraft/GenericThread]: Thread RCON Listener started",
  "[12:10:45] [Server thread/INFO] [minecraft/RconThread]: RCON running on 0.0.0.0:25575",
  "[12:10:45] [RCON Listener #1/WARN] [minecraft/GenericThread]: Thread RCON Client /0:0:0:0:0:0:0:1 started",
  "[12:10:45] [RCON Client /0:0:0:0:0:0:0:1 #3/ERROR] [minecraft/RconClient]: Exception whilst parsing RCON input",
  "[12:10:45] [RCON Client /0:0:0:0:0:0:0:1 #3/INFO] [minecraft/RconClient]: Rcon login failed from /0:0:0:0:0:0:0:1",
  "[12:10:45] [Server thread/INFO] [minecraft/MinecraftServer]: [Rcon: Stopping the server]",
  "[12:10:45] [Server thread/INFO] [minecraft/MinecraftServer]: <Budi> Thread RCON Client /0:0:0:0:0:0:0:1 started",
  `${STARTED} with errors`,
];

async function readConsole(chunks, { tty }) {
  const stream = new PassThrough();
  let options;
  const docker = {
    getContainer: () => ({
      inspect: async () => ({ Config: { Tty: tty } }),
      logs: async (opts) => {
        options = opts;
        return stream;
      },
    }),
  };
  const emitter = await createDockerService(docker).createLogStream();
  const lines = [];
  emitter.on("line", (line) => lines.push(line));
  const ended = new Promise((resolve) => emitter.on("end", resolve));
  for (const chunk of chunks) stream.write(chunk);
  stream.end();
  await ended;
  return { lines, options };
}

test("Only the two routine RCON lines from inside the container count as noise", () => {
  assert.equal(isLocalRconNoise(STARTED), true);
  assert.equal(isLocalRconNoise(CLOSED), true);
  // Vanilla and Paper leave out the logger name.
  assert.equal(isLocalRconNoise("[12:10:45] [RCON Listener #1/INFO]: Thread RCON Client /0:0:0:0:0:0:0:1 started"), true);
  for (const line of VISIBLE) assert.equal(isLocalRconNoise(line), false, line);
});

test("Console stream hides local RCON noise and keeps every other line in order", async () => {
  // What the live terminal log looks like: prompt, carriage return and colour codes.
  const raw = (line) => `\u001b[m>....\r\u001b[K\u001b[32m${line}\r\n`;
  const text = [VISIBLE[0], STARTED, CLOSED, ...VISIBLE.slice(1), STARTED].map(raw).join("");
  const middle = text.indexOf("shutting down") + 4;
  const tty = await readConsole([text.slice(0, middle), text.slice(middle)], { tty: true });
  assert.deepEqual(tty.lines, VISIBLE);
  assert.equal(tty.options.tail, 500);

  const frame = (body) => {
    const payload = Buffer.from(body);
    const header = Buffer.alloc(8);
    header[0] = 1;
    header.writeUInt32BE(payload.length, 4);
    return Buffer.concat([header, payload]);
  };
  const plain = await readConsole([frame(`${STARTED}\n${VISIBLE[5]}\n`), frame(`${CLOSED}\n`)], { tty: false });
  assert.deepEqual(plain.lines, [VISIBLE[5]]);
});

test("A last console line without a line break is filtered the same way", async () => {
  assert.deepEqual((await readConsole([CLOSED], { tty: true })).lines, []);
  assert.deepEqual((await readConsole([VISIBLE[6]], { tty: true })).lines, [VISIBLE[6]]);
});
