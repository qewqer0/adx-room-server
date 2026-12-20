import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:net";
import { after, before, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import WebSocket from "ws";
import { PlayStatistics } from "../activity-log.mjs";

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const clients = new Set();
const workers = new Set();
let base, worker, gatewayState;
let output = "";

function wav() {
  const rate = 8000;
  const length = 15 * rate;
  const data = Buffer.alloc(44 + length * 2);
  data.write("RIFF"); data.writeUInt32LE(data.length - 8, 4); data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24); data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34);
  data.write("data", 36); data.writeUInt32LE(length * 2, 40);
  for (let i = 0; i < length; i++) {
    data.writeInt16LE(Math.round(2500 * Math.sin(i * 2 * Math.PI * 440 / rate) * Math.exp(-(i % 4000) / 180)), 44 + i * 2);
  }
  return data;
}

function fixture({ reversed = false, invalid = false, title = "Cloud room QA" } = {}) {
  const chart = Buffer.from(`&title=${title}\n&artist=QA\n&lv_1=3\n&inote_1=(120){4}1,2,3,4,5,6,7,8,1,2,3,4,5,6,7,8,E\n`);
  const entries = [[invalid ? "../maidata.txt" : "maidata.txt", chart], ["track.wav", wav()]];
  const manifest = entries.map(([name, raw]) => name + "\t" + raw.length + "\t" + sha(raw) + "\n").sort().join("");
  if (reversed) entries.reverse();
  let offset = 0;
  const local = [];
  const directory = [];
  for (const [name, bytes] of entries) {
    const path = Buffer.from(name);
    const dat = deflateRawSync(bytes);
    const crc = crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(dat.length, 18);
    header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(path.length, 26);
    local.push(header, path, dat);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dat.length, 20); central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(path.length, 28); central.writeUInt32LE(offset, 42);
    directory.push(central, path);
    offset += header.length + path.length + dat.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(offset, 16);
  const body = Buffer.concat([...local, central, end]);
  return { body, chartHash: sha(manifest), packageHash: sha(body) };
}

async function request(path, { body, credential, headers = {} } = {}) {
  const response = await fetch(base + path, { method: body === undefined ? "GET" : "POST", headers: {
    ...headers, ...(credential ? { "X-Player": credential } : {})
  }, body: body !== undefined && !Buffer.isBuffer(body) ? JSON.stringify(body) : body });
  const value = response.headers.get("content-type")?.includes("application/json")
    ? await response.json() : Buffer.from(await response.arrayBuffer());
  return { status: response.status, value };
}

async function ok(path, options) {
  const r = await request(path, options);
  assert.equal(r.status, 200, JSON.stringify(r.value));
  return r.value;
}

async function connect(info) {
  const socket = new WebSocket(base.replace("http", "ws") + "/ws/rooms/" + info.room.code,
    { headers: { "X-Player": info.token }, handshakeTimeout: 6000 });
  clients.add(socket);
  await once(socket, "open");
  let latest = info.room;
  let id = 0;
  const pending = new Map();
  socket.on("message", raw => {
    const message = JSON.parse(raw);
    if (message.room?.snapshot > latest.snapshot) latest = message.room;
    pending.get(message.id)?.(message);
  });
  return {
    info, socket, get latest() { return latest; },
    send(action, body = {}, fail) {
      const seq = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(seq); reject(new Error("Response timeout for " + action)); }, 7000);
        pending.set(seq, response => {
          clearTimeout(timer); pending.delete(seq);
          if (response.error && response.status !== fail) reject(new Error(action + ": " + response.error));
          else if (fail && response.status !== fail) reject(new Error("Expected " + fail + " for " + action));
          else resolve(response.room ?? response);
        });
        socket.send(JSON.stringify({ id: seq, action, body }));
      });
    }
  };
}

async function until(getValue, message) {
  const stop = Date.now() + 8000;
  while (Date.now() < stop) {
    const value = getValue();
    if (value) return value;
    await wait(30);
  }
  assert.fail(message);
}

async function startGateway() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  const state = await mkdtemp(join(process.env.TEMP ?? process.env.TMPDIR ?? ".", "majdata-cloud-"));
  gatewayState = state;
  base = "http://127.0.0.1:" + port;
  worker = spawn(process.execPath, ["gateway.mjs"], {
    env: { ...process.env, ADX_HOST: "127.0.0.1", ADX_PORT: String(port), ADX_STATE: state,
      ADX_TLS_CERT: "", ADX_TLS_KEY: "", ADX_DOWNLOAD_BPS: "10000000", MAX_PLAYERS: "8", MAX_UPLOADS_PER_DAY: "2" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  workers.add(worker);
  for (const pipe of [worker.stdout, worker.stderr]) pipe.on("data", data => { output = (output + data).slice(-12000); });
  const timeout = Date.now() + 45_000;
  while (Date.now() < timeout) {
    if (worker.exitCode !== null) assert.fail(output);
    try {
      if ((await fetch(base + "/api/health")).ok) return;
    } catch { /* compiler is starting */ }
    await wait(250);
  }
  assert.fail(output);
}

before(startGateway);

after(async () => {
  for (const socket of clients) socket.terminate();
  for (const worker of workers) worker.kill();
});

const demo = fixture();
const counters = { achievement: 100.1, dxScore: 3, maxDxScore: 24, combo: 1, maxCombo: 1,
  critical: 1, perfect: 0, great: 0, good: 0, miss: 0, fast: 0, late: 0, progressMs: 500, fc: true, ap: true };

for (const count of [2, 4, 8]) {
  test(count + " players upload, preload, start, report, reconnect and return", async () => {
    const initial = await ok("/api/create", { body: { name: "host" } });
    assert.equal(initial.room.chartId, "");
    assert.equal(Object.hasOwn(initial.room, "song"), false);
    const code = initial.room.code;
    const path = "/api/room/" + code;
    let host = await connect(initial);
    assert.equal(Object.hasOwn(await host.send("ping"), "song"), false);
    const guests = [];
    for (let n = 1; n < count; n++) {
      const member = await ok("/api/join", { body: { code, name: "player " + n } });
      assert.equal(Object.hasOwn(member.room, "song"), false);
      guests.push(await connect(member));
    }
    let room;
    if (count === 2) {
      const invalid = fixture({ invalid: true });
      const failure = await request(path + "/upload", { credential: initial.token, body: invalid.body,
        headers: { "X-Chart-Difficulty": "1", "X-Chart-Package": invalid.packageHash, "X-Chart-Content": invalid.chartHash } });
      assert.equal(failure.status, 400);
      room = await ok(path + "/upload", { credential: initial.token, body: demo.body,
        headers: { "X-Chart-Difficulty": "1", "X-Chart-Package": demo.packageHash, "X-Chart-Content": demo.chartHash } });
    } else {
      const alternate = fixture({ reversed: true });
      assert.equal(alternate.chartHash, demo.chartHash);
      assert.notEqual(alternate.packageHash, demo.packageHash);
      room = await ok(path + "/check", { credential: initial.token, body: { chartHash: alternate.chartHash, difficulty: "1" } });
    }
    assert.equal(room.song.id, demo.packageHash);
    assert.equal(room.song.chartHash, demo.chartHash);
    const headers = { "X-Chart-Package": demo.packageHash };
    assert.equal((await request(path + "/package", { headers })).status, 401);
    assert.equal(sha(await ok(path + "/package", { headers, credential: guests[0].info.token })), demo.packageHash);
    const selection = { chartId: room.chartId };
    await guests[0].send("start", selection, 403);
    await host.send("start", selection, 409);
    await Promise.all([host, ...guests].map(client => client.send("ready", { ...selection, ready: true })));
    room = await host.send("start", selection);
    assert.equal(room.phase, "loading");
    assert.equal(room.startAt, null);
    await host.send("start", selection, 403);
    await Promise.all([host, ...guests].map(client => client.send("loaded", { ...selection, round: room.round, leadInMs: 0 })));
    const scheduled = await until(() => host.latest.startAt, "No shared start timestamp");
    assert.ok(scheduled > Date.now() + 1800);
    for (const guest of guests) assert.equal(await until(() => guest.latest.startAt), scheduled);
    await wait(Math.max(0, scheduled - Date.now()) + 30);
    await host.send("score", { round: room.round - 1, sequence: 1, status: "playing", gameScore: counters }, 409);
    await host.send("score", { round: room.round, sequence: 2, status: "playing", gameScore: counters });
    assert.equal((await until(() => guests[0].latest.players.find(p => p.gameScore)))?.gameScore.combo, 1);
    host.socket.terminate();
    await until(() => guests[0].latest.players.some(p => p.id === initial.room.you && !p.connected), "Disconnect was not broadcast");
    host = await connect(initial);
    assert.equal((await host.send("ping")).round, room.round);
    await wait(150);
    await host.send("score", { round: room.round, sequence: 1, status: "playing", gameScore: { ...counters, combo: 0 } });
    assert.equal(host.latest.players.find(p => p.id === initial.room.you).gameScore.combo, 1);
    await Promise.all([host, ...guests].map(client => client.send("score",
      { round: room.round, sequence: 3, status: "finished", gameScore: counters })));
    await until(() => host.latest.phase === "results", "No results");
    const stats = new PlayStatistics(join(gatewayState, "statistics.sqlite3"));
    try {
      const rounds = count === 2 ? 1 : count === 4 ? 2 : 3;
      for (let n = 0; n < 50 && stats.report(new URLSearchParams()).totals.rounds < rounds; n++) await wait(50);
      const charts = stats.report(new URLSearchParams());
      assert.equal(charts.total, 1);
      assert.deepEqual(charts.totals, { downloads: 0, oss: 0, packages: rounds, plays: 2 * count - 2, rounds });
      assert.equal(stats.report(new URLSearchParams("view=players&q=host")).total, rounds);
      const combined = stats.report(new URLSearchParams("view=names&q=host"));
      assert.equal(combined.items[0].rounds, rounds);
      assert.equal(combined.items[0].sessions, rounds);
    } finally { stats.db.close(); }
    const hostReturn = await host.send("again", { round: room.round });
    assert.equal(hostReturn.phase, "lobby");
    assert.equal(guests[0].latest.phase, "results");
    await Promise.all(guests.map(client => client.send("again", { round: room.round })));
    await ok(path + "/leave", { credential: initial.token, body: {} });
    await until(() => guests[0].latest.host === guests[0].info.room.you, "Host did not transfer");
    for (const g of guests) g.socket.terminate();
  });
}

test("room password, kick and socket rate limit", async () => {
  const hostInfo = await ok("/api/create", { body: { name: "locked", password: "a test passphrase" } });
  const code = hostInfo.room.code;
  const overQuota = await request("/api/room/" + code + "/upload", {
    credential: hostInfo.token, body: demo.body,
    headers: { "X-Chart-Difficulty": "1", "X-Chart-Package": demo.packageHash, "X-Chart-Content": demo.chartHash }
  });
  assert.equal(overQuota.status, 429);
  const host = await connect(hostInfo);
  assert.equal((await request("/api/join", { body: { code, name: "guest", password: "incorrect" } })).status, 403);
  const guest = await connect(await ok("/api/join", { body: { code, name: "guest", password: "a test passphrase" } }));
  assert.equal((await request("/api/room/" + code, { credential: "a".repeat(64) })).status, 401);
  await guest.send("kick", { playerId: hostInfo.room.you }, 403);
  const kicked = once(guest.socket, "close");
  await host.send("kick", { playerId: guest.info.room.you });
  assert.equal((await kicked)[0], 4001);
  const limited = once(host.socket, "close");
  for (let i = 0; i < 20; i++) host.socket.send(JSON.stringify({ id: 30 + i, action: "ping" }));
  assert.equal((await limited)[0], 1008);
});


test("version 1 room controls transfer host, preserve chat, and settle without confirmations", async () => {
  const initial = await ok("/api/create", { body: { name: "room owner", roomControls: true } });
  const code = initial.room.code;
  const path = "/api/room/" + code;
  const host = await connect(initial);
  const guest = await connect(await ok("/api/join", { body: { code, name: "room guest", roomControls: true } }));
  const spectator = await connect(await ok("/api/join", { body: { code, name: "spectator", roomControls: true } }));
  const hostId = initial.room.you;
  const guestId = guest.info.room.you;
  const spectatorId = spectator.info.room.you;
  assert.equal(initial.room.roomControls, true);
  assert.equal(initial.room.hostPolicy, "fixed");
  await guest.send("hostPolicy", { policy: "rotation" }, 403);
  await host.send("hostPolicy", { policy: "invalid" }, 400);
  await guest.send("transferHost", { playerId: spectatorId }, 403);

  await guest.send("chat", { text: "   " }, 400);
  const said = await guest.send("chat", { text: "  ready when you are  ", name: "forged", playerId: spectatorId });
  assert.deepEqual(said.chat.map(({ name, text }) => ({ name, text })),
    [{ name: "room guest", text: "ready when you are" }]);
  assert.ok(said.chat[0].id && said.chat[0].at <= said.serverNow);
  assert.equal(said.chat[0].playerId, guestId);
  assert.deepEqual(await until(() => spectator.latest.chat.length && spectator.latest.chat), said.chat);

  assert.equal((await host.send("transferHost", { playerId: guestId })).host, guestId);
  await host.send("hostPolicy", { policy: "rotation" }, 403);
  await guest.send("hostPolicy", { policy: "winner" });
  const selected = await ok(path + "/check", { credential: guest.info.token, body: { chartHash: demo.chartHash, difficulty: "1" } });
  const selection = { chartId: selected.chartId };
  await host.send("ready", { ...selection, ready: true });
  await guest.send("start", selection, 409);
  await guest.send("ready", { ...selection, ready: true });
  await guest.send("start", selection, 409);
  await ok(path + "/leave", { credential: spectator.info.token, body: {} });
  const first = await guest.send("start", selection);
  assert.equal(first.phase, "loading");
  assert.deepEqual(first.players.filter(p => p.inRound).map(p => p.id), [hostId, guestId]);
  assert.match(first.song.identity, /^[a-f0-9]{64}:[a-f0-9]{64}$/);
  for (const player of [host, guest]) await player.send("loaded", { ...selection, round: first.round, leadInMs: 0 });
  const scheduled = await until(() => host.latest.startAt);
  await wait(Math.max(0, scheduled - Date.now()) + 30);
  await host.send("score", { round: first.round, sequence: 1, status: "finished", gameScore: { ...counters, dxScore: 4 } });
  const early = await host.send("again", { round: first.round });
  assert.equal(early.phase, "playing");
  assert.equal(early.players.find(p => p.id === hostId).returned, true);
  await wait(160);
  const replay = await host.send("score", { round: first.round, sequence: 2, status: "playing", gameScore: counters });
  assert.equal(replay.players.find(p => p.id === hostId).gameScore.dxScore, 4);
  const settled = await guest.send("score", { round: first.round, sequence: 1, status: "finished", gameScore: counters });
  assert.equal(settled.phase, "lobby");
  assert.equal(settled.host, hostId);
  assert.equal(settled.lastResult.round, first.round);
  assert.equal(settled.lastResult.song.id, demo.packageHash);
  assert.deepEqual(settled.lastResult.players.map(p => [p.id, p.gameScore.dxScore]), [[hostId, 4], [guestId, 3]]);
  assert.ok(settled.players.every(p => !p.inRound && !p.ready && !p.gameScore));
  assert.deepEqual(settled.chat, said.chat);

  await host.send("hostPolicy", { policy: "rotation" });
  await host.send("ready", { ...selection, ready: true });
  await guest.send("ready", { ...selection, ready: true });
  const second = await host.send("start", selection);
  assert.equal(second.round, first.round + 1);
  assert.deepEqual(second.players.filter(p => p.inRound).map(p => p.id), [hostId, guestId]);
  assert.equal((await guest.send("again", { round: first.round })).phase, "loading");
  assert.equal((await guest.send("again", { round: first.round })).phase, "loading");
  for (const player of [host, guest]) await player.send("loaded", { ...selection, round: second.round, leadInMs: 0 });
  const nextStart = await until(() => host.latest.startAt);
  await wait(Math.max(0, nextStart - Date.now()) + 30);
  await guest.send("score", { round: second.round, sequence: 1, status: "finished", gameScore: counters });
  const nextLobby = await host.send("score", { round: second.round, sequence: 1, status: "finished", gameScore: counters });
  assert.equal(nextLobby.phase, "lobby");
  assert.equal(nextLobby.hostPolicy, "rotation");
  assert.equal(nextLobby.host, guestId);
  assert.equal(nextLobby.lastResult.round, second.round);

  assert.deepEqual(nextLobby.history.map(r => r.round), [second.round, first.round]);
  for (const player of [host, guest]) await ok(path + "/leave", { credential: player.info.token, body: {} });
  const closed = await request(path, { credential: guest.info.token });
  assert.ok([401, 404].includes(closed.status));
});

test("random room locks the winner, checks the hash before upload, and starts after loading", async () => {
  await startGateway();
  for (const roomType of ["fixed", "rotation", "winner"]) {
    const room = await ok("/api/create", { body: { name: "owner", roomControls: true, roomType } });
    assert.equal(room.room.roomType, roomType);
    assert.equal(room.room.hostPolicy, roomType);
    await ok("/api/room/" + room.room.code + "/leave", { credential: room.token, body: {} });
  }
  const options = { roomControls: true, randomSelection: true };
  const initial = await ok("/api/create", { body: { ...options, name: "drawer", roomType: "random" } });
  const code = initial.room.code;
  const path = "/api/room/" + code;
  assert.equal((await request("/api/join", { body: { code, name: "legacy" } })).status, 409);
  const host = await connect(initial);
  const guest = await connect(await ok("/api/join", { body: { ...options, code, name: "guest" } }));
  const titleA = "Draw QA A", titleB = "Draw QA B";
  const nomA = { ...fixture({ title: titleA }), title: titleA, difficulty: 1 };
  const nomB = { ...fixture({ title: titleB }), title: titleB, difficulty: 1 };
  const nominate = ({ title, chartHash, difficulty }) => ({ title, chartHash, difficulty });
  await host.send("draw", {}, 409);
  await host.send("nominate", nominate(nomA));
  await guest.send("nominate", nominate(nomA));
  const thumbnail = "AQID".repeat(1200);
  const choices = await guest.send("nominate", { ...nominate(nomB), thumbnail });
  assert.equal(choices.nominations[1].thumbnail, thumbnail);
  assert.deepEqual(choices.nominations.map(p => p.chartHash), [nomA.chartHash, nomB.chartHash]);
  await guest.send("draw", {}, 403);
  const drawn = await host.send("draw");
  assert.equal(drawn.phase, "drawing");
  assert.equal(drawn.draw.candidates[1].thumbnail, thumbnail);
  assert.equal(drawn.chartId, "");
  assert.ok(drawn.draw.revealAt > drawn.serverNow);
  assert.deepEqual(await until(() => guest.latest.draw), drawn.draw);
  const guestWon = drawn.draw.winnerId === guest.info.room.you;
  const winner = guestWon ? guest : host;
  const loser = guestWon ? host : guest;
  const selected = guestWon ? nomB : nomA;
  const candidate = { chartHash: selected.chartHash, difficulty: 1, round: drawn.round };
  const checked = body => ({ credential: winner.info.token, body });
  await loser.send("nominate", nominate(nomA), 409);
  await host.send("draw", {}, 403);
  assert.equal((await request(path + "/check", { credential: loser.info.token, body: candidate })).status, 409);
  assert.equal((await request(path + "/check", checked({ ...candidate, difficulty: 2 }))).status, 409);
  assert.deepEqual(await ok(path + "/check", checked(candidate)), { exists: false });
  const headers = { "X-Chart-Difficulty": "1", "X-Chart-Content": selected.chartHash,
    "X-Chart-Package": selected.packageHash, "X-Draw-Round": String(drawn.round) };
  const uploaded = await ok(path + "/upload", { credential: winner.info.token, body: selected.body, headers });
  assert.equal(uploaded.startAt, null);
  await wait(Math.max(0, drawn.draw.revealAt - Date.now()) + 40);
  const loading = await host.send("ping");
  assert.equal(loading.phase, "loading");
  assert.equal(loading.song.chartHash, selected.chartHash);
  const preload = { round: drawn.round, chartId: loading.chartId, leadInMs: 0 };
  assert.equal((await host.send("loaded", preload)).phase, "loading");
  const scheduled = await guest.send("loaded", preload);
  assert.equal(scheduled.phase, "scheduled");
  await wait(scheduled.startAt - Date.now() + 50);
  await host.send("score", { round: drawn.round, sequence: 1, status: "finished", gameScore: counters });
  const settled = await guest.send("score", { round: drawn.round, sequence: 1, status: "finished", gameScore: counters });
  assert.equal(settled.phase, "lobby");
  assert.equal(settled.lastResult.song.title, selected.title);
  assert.deepEqual(settled.nominations, []);
  await winner.send("nominate", nominate(selected));
  await host.send("draw", {}, 409);
  await loser.send("nominate", { vote: "pass" });
  await winner.send("nominate", { vote: "pass" });
  await host.send("draw", {}, 409);
  await loser.send("nominate", { vote: "undo" });
  await winner.send("nominate", nominate(selected));
  await host.send("draw", {}, 409);
  await loser.send("nominate", { vote: "pass" });
  const second = await host.send("draw");
  assert.equal(second.draw.candidates.length, 1);
  assert.equal(second.draw.winnerId, winner.info.room.you);
  assert.ok(second.players.every(p => p.inRound));
  await loser.send("nominate", { vote: "undo" }, 409);
  const nextWinner = second.draw.winnerId === host.info.room.you ? host : guest;
  assert.equal((await request(path + "/check", checked(candidate))).status, 409);
  const reused = await ok(path + "/check", { ...checked({ ...candidate, round: second.round }), credential: nextWinner.info.token });
  assert.equal(reused.song.id, selected.packageHash);
  for (const player of [host, guest]) await ok(path + "/leave", { credential: player.info.token, body: {} });
});

test("room UI bundle is served from the current file without restarting the gateway", async () => {
  const route = "/api/ui/room-bundle";
  assert.equal((await request(route)).status, 404);
  const target = join(gatewayState, "room-ui.json");
  const staging = join(gatewayState, "room-ui-next.json");
  for (const version of ["v1", "v2"]) {
    const sample = { payload: version, signature: "sample" };
    await writeFile(staging, JSON.stringify(sample));
    await rename(staging, target);
    const response = await fetch(base + route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), sample);
  }
});
