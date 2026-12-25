"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const { hashPassword } = require("../src/auth");
const { createPanel, exists } = require("./helpers");

async function setup(t) {
  const p = await createPanel(t);
  const cookie = await p.login("admin", "AdminPass123!");
  const mc = (...parts) => path.join(p.dirs.mc, ...parts);
  const api = (method, url, body, raw) => p.call(method, url, { cookie, body, raw });
  await fs.mkdir(mc("plugins"), { recursive: true });
  await fs.writeFile(mc("spigot.yml"), "settings:\n  debug: false\n");
  return { ...p, cookie, mc, api };
}

const q = (params) => new URLSearchParams(params).toString();

test("the file manager lists, creates, moves, copies and searches files", async (t) => {
  const { api, mc } = await setup(t);
  const root = await api("GET", "/api/fm/list");
  assert.deepEqual(root.body.entries.map((e) => [e.name, e.type]), [
    ["plugins", "dir"],
    ["world", "dir"],
    ["spigot.yml", "file"],
  ]);

  assert.equal((await api("POST", "/api/fm/create", { path: "mods", type: "dir" })).status, 200);
  assert.equal((await api("POST", "/api/fm/create", { path: "mods/a.txt", type: "file" })).status, 200);
  assert.equal((await api("POST", "/api/fm/create", { path: "mods/a.txt", type: "file" })).status, 409);
  const copied = await api("POST", "/api/fm/copy", { items: [{ from: "mods", to: "plugins/mods" }] });
  assert.equal(copied.status, 200);
  assert.equal(await exists(mc("plugins", "mods", "a.txt")), true);
  await api("POST", "/api/fm/move", { items: [{ from: "mods/a.txt", to: "mods/b.txt" }] });
  assert.deepEqual([await exists(mc("mods", "a.txt")), await exists(mc("mods", "b.txt"))], [false, true]);
  const inside = await api("POST", "/api/fm/move", { items: [{ from: "mods", to: "mods/sub" }] });
  assert.equal(inside.status, 400);
  const taken = await api("POST", "/api/fm/move", { items: [{ from: "mods/b.txt", to: "spigot.yml" }] });
  assert.equal(taken.status, 409);

  const found = await api("GET", "/api/fm/search?q=A.TXT");
  assert.deepEqual(found.body.results, [{ path: "plugins/mods/a.txt", type: "file" }]);
});

test("paths can never leave the Minecraft folder", async (t) => {
  const { api, mc, dirs } = await setup(t);
  await fs.writeFile(path.join(dirs.panel, "secret.txt"), "secret");
  for (const bad of ["../panel-data/secret.txt", "plugins/../../panel-data/secret.txt", "..\\panel-data", ".panel-trash", "a\0b"]) {
    for (const url of ["list", "content", "download"]) {
      const res = await api("GET", `/api/fm/${url}?${q({ path: bad })}`);
      assert.ok([400, 403].includes(res.status), `${url} ${JSON.stringify(bad)} gave ${res.status}`);
    }
    assert.ok((await api("POST", "/api/fm/create", { path: bad, type: "file" })).status >= 400);
    assert.ok((await api("POST", "/api/fm/move", { items: [{ from: "spigot.yml", to: bad }] })).status >= 400);
  }
  for (const url of ["create", "delete"]) {
    const body = url === "create" ? { path: "", type: "dir" } : { paths: [""] };
    assert.equal((await api("POST", `/api/fm/${url}`, body)).status, 400);
  }

  const linked = await fs.symlink(dirs.panel, mc("link"), "junction").then(() => true, () => false);
  if (linked) {
    assert.equal((await api("GET", `/api/fm/content?${q({ path: "link/secret.txt" })}`)).status, 403);
    assert.equal((await api("GET", "/api/fm/list?path=link")).status, 403);
  }
});

test("only users with file access can use the file manager", async (t) => {
  const p = await setup(t);
  p.db.createUser({
    username: "budi",
    passwordHash: hashPassword("BudiPass123!"),
    permissions: ["backup_manage", "config_edit"],
  });
  const cookie = await p.login("budi", "BudiPass123!");
  for (const [method, url] of [
    ["GET", "list"], ["GET", "content?path=spigot.yml"], ["PUT", "content?path=spigot.yml"],
    ["GET", "download?path=spigot.yml"], ["GET", "search?q=spigot"], ["GET", "trash"],
    ["POST", "create"], ["POST", "move"], ["POST", "copy"], ["POST", "delete"], ["POST", "extract"],
    ["PUT", "upload?path=x"], ["DELETE", "trash"],
  ]) {
    assert.equal((await p.call(method, `/api/fm/${url}`, { cookie })).status, 403, `${method} ${url}`);
  }
  assert.equal((await p.call("GET", "/api/fm/list")).status, 401);
});

test("editing warns about mistakes and about changes made by someone else", async (t) => {
  const { api, mc } = await setup(t);
  const url = `/api/fm/content?${q({ path: "spigot.yml" })}`;
  const opened = (await api("GET", url)).body;
  assert.equal(opened.content, "settings:\n  debug: false\n");

  const save = (text, extra = {}) => api("PUT", `${url}&${q({ version: opened.version, ...extra })}`, undefined, Buffer.from(text));
  const broken = await save("settings: [oops\n  x");
  assert.deepEqual([broken.status, broken.body.code], [422, "INVALID_SYNTAX"]);
  assert.equal(await fs.readFile(mc("spigot.yml"), "utf8"), opened.content);

  const saved = await save("settings:\n  debug: true # é\n");
  assert.equal(saved.status, 200);
  assert.equal(await fs.readFile(mc("spigot.yml"), "utf8"), "settings:\n  debug: true # é\n");
  const stale = await save("settings: {}\n");
  assert.deepEqual([stale.status, stale.body.code], [409, "FILE_CHANGED"]);
  assert.equal((await save("settings: [oops", { version: saved.body.version, force: "1" })).status, 200);

  await fs.writeFile(mc("binary.dat"), Buffer.from([1, 0, 255]));
  assert.equal((await api("GET", "/api/fm/content?path=binary.dat")).status, 415);
});

test("deleted files go to the trash and can be restored", async (t) => {
  const { api, mc } = await setup(t);
  await fs.writeFile(mc("plugins", "a.jar"), "jar");
  assert.equal((await api("POST", "/api/fm/delete", { paths: ["plugins"] })).status, 200);
  assert.equal(await exists(mc("plugins")), false);

  const [item] = (await api("GET", "/api/fm/trash")).body.items;
  assert.deepEqual([item.path, item.type, item.deletedBy], ["plugins", "dir", "admin"]);
  await fs.mkdir(mc("plugins"));
  assert.equal((await api("POST", `/api/fm/trash/${item.id}/restore`)).status, 409, "never overwrites");
  await fs.rmdir(mc("plugins"));
  assert.equal((await api("POST", `/api/fm/trash/${item.id}/restore`)).status, 200);
  assert.equal(await fs.readFile(mc("plugins", "a.jar"), "utf8"), "jar");

  await api("POST", "/api/fm/delete", { paths: ["plugins/a.jar"] });
  await api("DELETE", "/api/fm/trash");
  assert.equal((await api("GET", "/api/fm/trash")).body.items.length, 0);
});

test("uploads arrive in pieces, survive a retry, and keep the replaced file", async (t) => {
  const { api, mc } = await setup(t);
  const data = crypto.randomBytes(1000);
  const uploadId = crypto.randomUUID();
  const send = (start, end, extra = {}) =>
    api("PUT", `/api/fm/upload?${q({ path: "plugins/New/x.jar", uploadId, offset: start, size: 1000, ...extra })}`, undefined, data.subarray(start, end));
  assert.equal((await send(0, 400)).body.offset, 400);
  assert.equal((await send(400, 700)).body.offset, 700);
  assert.equal((await send(400, 700)).body.offset, 700, "a retried piece is not added twice");
  assert.equal(await exists(mc("plugins", "New", "x.jar")), false, "not visible until complete");
  assert.equal((await send(700, 1000)).body.done, true);
  assert.deepEqual(await fs.readFile(mc("plugins", "New", "x.jar")), data);

  assert.equal((await send(0, 1000)).body.code, "EXISTS");
  assert.equal((await send(0, 1000, { overwrite: "1" })).status, 200);
  assert.equal((await api("GET", "/api/fm/trash")).body.items[0].path, "plugins/New/x.jar");
});

test("archives extract into their own folder and folders download as tar.gz", async (t) => {
  const { api, mc, cookie, port } = await setup(t);
  await fs.mkdir(mc("pack", "data"), { recursive: true });
  await fs.writeFile(mc("pack", "data", "x.json"), "{}");

  const res = await fetch(`http://127.0.0.1:${port}/api/fm/download?path=pack`, { headers: { Cookie: cookie } });
  assert.match(res.headers.get("content-disposition"), /pack\.tar\.gz/);
  await fs.writeFile(mc("Copy.tar.gz"), Buffer.from(await res.arrayBuffer()));
  assert.equal((await api("POST", "/api/fm/extract", { path: "Copy.tar.gz" })).body.path, "Copy");
  assert.equal(await fs.readFile(mc("Copy", "pack", "data", "x.json"), "utf8"), "{}");
  assert.equal((await api("POST", "/api/fm/extract", { path: "Copy.tar.gz" })).status, 409);

  await api("POST", "/api/fm/delete", { paths: ["Copy"] });
  const whole = await fetch(`http://127.0.0.1:${port}/api/fm/download?path=`, { headers: { Cookie: cookie } });
  const listing = execFileSync("tar", ["-tzf", "-"], { input: Buffer.from(await whole.arrayBuffer()) }).toString();
  assert.match(listing, /spigot\.yml/);
  assert.doesNotMatch(listing, /panel-trash/);
});

test("world files are locked while the server runs, except datapacks", async (t) => {
  const p = await setup(t);
  p.state.running = true;
  const blocked = await p.api("POST", "/api/fm/delete", { paths: ["world/level.dat"] });
  assert.deepEqual([blocked.status, blocked.body.code], [409, "SERVER_RUNNING"]);
  assert.equal((await p.api("POST", "/api/fm/move", { items: [{ from: "world", to: "old" }] })).status, 409);
  assert.equal((await p.api("POST", "/api/fm/create", { path: "world/datapacks/mine", type: "dir" })).status, 200);
  assert.equal((await p.api("POST", "/api/fm/create", { path: "plugins/x", type: "dir" })).status, 200);
  p.state.running = false;
  assert.equal((await p.api("POST", "/api/fm/move", { items: [{ from: "world", to: "old" }] })).status, 200);
});

test("settings only touch what changed and keep special characters intact", async (t) => {
  const { api, mc } = await setup(t);
  await fs.writeFile(mc("server.properties"), "#c\nmotd=Halo\\: \\u00A7aDunia\nrcon.password=a\\=b\npvp=true\nmax-players=10\n");
  const before = (await api("GET", "/api/config")).body;
  assert.equal(before.config.motd, "Halo: §aDunia");
  for (const key of ["pvp", "allow-nether", "spawn-monsters", "spawn-animals", "spawn-npcs", "enable-command-block"]) {
    assert.ok(before.properties.some((s) => s.key === key), `MC 1.21.1 property ${key} must be offered`);
  }

  const res = await api("PUT", "/api/config", { config: { motd: "A=1\n§cB \\o/", "max-players": 10 } });
  assert.deepEqual(res.body.changed, ["motd"]);
  assert.equal(
    await fs.readFile(mc("server.properties"), "utf8"),
    "#c\nmotd=A\\=1\\n\\u00a7cB \\\\o/\nrcon.password=a\\=b\npvp=true\nmax-players=10\n"
  );
  assert.equal((await api("GET", "/api/config")).body.config.motd, "A=1\n§cB \\o/");
  for (const config of [{ "not-a-real-key": "true" }, { pvp: "maybe" }, { "max-players": "0" }, { "max-players": "" }, { motd: "" }, { "level-seed": "a\nb" }]) {
    assert.equal((await api("PUT", "/api/config", { config })).status, 400, JSON.stringify(config));
  }
});

test("settings that can change live do, and the server cannot undo other saved changes", async (t) => {
  const p = await setup(t);
  const original = "white-list=false\nmax-players=10\n";
  await fs.writeFile(p.mc("server.properties"), original);
  p.state.running = true;
  p.state.startedAt = new Date(Date.now() - 60_000).toISOString();
  const sent = [];
  p.state.onCommand = async (cmd) => {
    sent.push(cmd);
    // Like the real server: "whitelist on" rewrites the file from memory.
    if (cmd === "whitelist on") await fs.writeFile(p.mc("server.properties"), original.replace("false", "true"));
    return "ok";
  };

  const live = await p.api("PUT", "/api/config", { config: { "white-list": true } });
  assert.deepEqual([live.status, live.body.restartRequired], [200, false]);
  await fs.writeFile(p.mc("server.properties"), original);
  const both = await p.api("PUT", "/api/config", { config: { "white-list": true, "max-players": 5 } });
  assert.equal(both.body.restartRequired, true);
  assert.equal(await fs.readFile(p.mc("server.properties"), "utf8"), "white-list=true\nmax-players=5\n");
  assert.deepEqual(sent, ["whitelist on", "whitelist on"]);
  assert.equal((await p.api("GET", "/api/status")).body.restartNeeded, true);
  p.state.startedAt = new Date(Date.now() + 1000).toISOString();
  assert.equal((await p.api("GET", "/api/status")).body.restartNeeded, false);
});

test("game rule answers from MC 1.21.1 NeoForge and Purpur are understood", () => {
  const { parseGameruleResponse } = require("../src/server");
  const bool = { type: "bool" };
  const int = { type: "int" };
  assert.equal(parseGameruleResponse("Game rule keepInventory is currently set to true", bool), "true");
  assert.equal(parseGameruleResponse("Game rule randomTickSpeed is currently set to 3", int), "3");
  assert.equal(parseGameruleResponse("Gamerule keepInventory is currently set to: false", bool), "false");
  assert.equal(parseGameruleResponse("Game rule keepInventory is currently set to 3", bool), null);
  assert.equal(parseGameruleResponse("Incorrect argument for command", int), null);
});

test("game rules are checked before they reach the server", async (t) => {
  const p = await setup(t);
  const sent = [];
  p.state.onCommand = async (cmd) => {
    sent.push(cmd);
    return "Gamerule randomTickSpeed is now set to: 5";
  };
  assert.equal((await p.api("PUT", "/api/gamerules", { rule: "keepInventory", value: "true" })).status, 409);
  p.state.running = true;
  for (const body of [{ rule: "keepInventory", value: "yes" }, { rule: "randomTickSpeed", value: "3 4" }, { rule: "randomTickSpeed", value: -1 }, { rule: "stop" }]) {
    assert.equal((await p.api("PUT", "/api/gamerules", body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(sent, []);
  const ok = await p.api("PUT", "/api/gamerules", { rule: "randomTickSpeed", value: 5 });
  assert.deepEqual([ok.status, ok.body.value], [200, "5"]);
  assert.deepEqual(sent, ["gamerule randomTickSpeed 5"]);
});
