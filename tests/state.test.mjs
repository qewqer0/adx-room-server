import assert from "node:assert/strict";
import { test } from "node:test";
import { GameRoom } from "../src/room.ts";
import { RoomDirectory } from "../src/directory.ts";
import { Accounts, registrationAddress } from "../accounts.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { PlayStatistics } from "../activity-log.mjs";
import { isIPv4 } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { DownloadControl, modes } from "../delivery.mjs";

test("routing policy is complete, persistent, versioned and never revives disabled routes", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const config = { mirror:true, cloudflare:true, oss:false };
  const control = new DownloadControl(db, config);
  const second = new DownloadControl(db, config);
  const snapshot = control.report();
  assert.deepEqual(control.order("server","one"),["mirror","cloudflare","gateway"]);
  assert.deepEqual(control.order("server","one",true,false),["mirror","gateway"]);
  assert.deepEqual(control.order("pc","one"),["gateway"]);
  assert.deepEqual(control.order("server","one",false),["gateway"]);
  for (const routes of [[], [...snapshot.routes, snapshot.routes[0]], snapshot.routes.map(() => snapshot.routes[0]),
    snapshot.routes.map(r => ({...r,enabled:r.mode === "oss"}))]) {
    assert.throws(() => control.save({...snapshot,routes}),{status:400});
  }
  const next = control.save({...snapshot,routes:snapshot.routes.slice().reverse().map(r => ({...r,enabled:r.mode !== "mirror"}))});
  assert.equal(next.revision,snapshot.revision+1);
  assert.throws(() => second.save(snapshot),{status:409});
  assert.deepEqual(new DownloadControl(db, config).order("server","one"),["gateway","cloudflare"]);
  control.outcome("gateway","one","network");
  assert.deepEqual(control.order("server","one"),["cloudflare"]);
  control.outcome("cloudflare","one","timeout");
  assert.deepEqual(control.order("server","one"),["gateway","cloudflare"]);
  control.save({...next,autoSkip:false});
  control.outcome("gateway","one","network");
  assert.deepEqual(control.order("server","one"),["gateway","cloudflare"]);
  assert.throws(() => control.clear("fake"),{status:400});
});

test("route health distinguishes one account, missing packages, successful recovery and timed probes", t => {
  let now = 100000;
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const router = new DownloadControl(db, {mirror:true,cloudflare:true,oss:true}, () => now);
  const mirror = () => router.report().routes[0];
  for (const user of ["a","b","c"]) router.outcome("mirror",user,"missing");
  assert.deepEqual(router.order("server","a"), modes);
  for (let i = 0; i < 6; ++i) router.outcome("mirror","a","timeout");
  assert.equal(mirror().affected,1);
  assert.deepEqual(router.order("server","a"),modes.slice(1));
  assert.deepEqual(router.order("server","b"),modes);
  router.outcome("mirror","b","ok");
  assert.equal(mirror().affected,0);
  router.outcome("mirror","a","integrity");
  now += 90000;
  assert.deepEqual(router.order("server","a"),modes);
  for (const user of ["a","b","c"]) router.outcome("mirror",user,"network");
  assert.equal(mirror().until, now+90000);
  assert.deepEqual(router.order("server","d"),modes.slice(1));
  now += 90000;
  assert.deepEqual(router.order("server","d"),modes);
  assert.equal(mirror().affected,0);
});

test("rolling self-registration window is exact and remains atomic across overlapping requests", async t => {
  const store = new Accounts(":memory:");
  t.after(() => store.db.close());
  const ip = registrationAddress("::ffff:c000:201");
  assert.ok(isIPv4(ip));
  assert.equal(ip, registrationAddress("::ffff:" + ip));
  assert.equal(registrationAddress("2001:0db8::0001"), "2001:db8::1");
  const create = name => store.create({ username: name, password: randomBytes(16).toString("hex") }, false, ip);
  const start = 1800000000000;
  t.mock.method(Date, "now", () => start);
  for (const name of ["one", "two", "three", "four"]) await create(name);
  await assert.rejects(create("one"), { status: 409 });
  const results = await Promise.allSettled([create("five"), create("six")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.status, 429);
  await store.create({ username: "owner", password: randomBytes(16).toString("hex") }, true);
  assert.equal(store.list().length, 6);
  assert.equal(store.list()[0].registrationIp, null);
  assert.doesNotThrow(() => store.checkRegistration("2001:db8::2"));
  assert.throws(() => store.checkRegistration(ip, start + 86400000 - 1), { status: 429, retryAfter: 1 });
  assert.doesNotThrow(() => store.checkRegistration(ip, start + 86400000));
});

test("account batch rejects stale or repeated targets, preserves grants and keeps pending visibility private", async t => {
  const store = new Accounts(":memory:");
  t.after(() => store.db.close());
  const password = randomBytes(16).toString("hex");
  for (const username of ["甲甲", "乙乙"]) {
    await store.create({ username, password }, false, "2001:db8::1");
  }
  const [a, b] = store.list().map(({ id, status }) => ({ id, status }));
  const grant = { action: "authorize", download: true, upload: false, targets: [a,b] };
  assert.throws(() => store.batch({ ...grant, targets: [a,a] }), { status: 400 });
  assert.throws(() => store.batch({ ...grant, targets: [] }), { status: 400 });
  assert.throws(() => store.batch({ ...grant, targets: Array.from({length:101}, (_,i) => ({id:i+1,status:"pending"})) }), { status: 400 });
  assert.throws(() => store.batch({ ...grant, download: false }), { status: 400 });
  store.batch({ action: "hide", targets: [b] });
  assert.throws(() => store.batch(grant), { status: 409 });
  assert.deepEqual(store.list().map(r => [r.status,r.hidden]), [["pending",false],["pending",true]]);
  const session = await store.login({ username: store.list()[1].username, password });
  assert.equal(session.account.hidden, undefined);
  assert.equal(session.account.registrationIp, undefined);
  assert.equal(store.session(session.token).status, "pending");
  store.batch({ action: "restore", targets: [b] });
  assert.equal(store.batch(grant).updated, 2);
  assert.throws(() => store.batch(grant), { status: 409 });
  assert.equal(store.session(session.token).download, true);
  store.batch({ ...grant, download: false, upload: true, targets: [{ ...b, status: "active" }] });
  const state = store.session(session.token);
  assert.ok(state.download && state.upload);
  await store.update(state.username, { status: "disabled" });
  assert.throws(() => store.batch({ ...grant, targets: [{ ...b, status: "active" }] }), { status: 409 });
  assert.equal(store.session(session.token), null);
});

test("statistics merge matching charts, deduplicate receipts and distinguish nicknames from sessions", t => {
  const stats = new PlayStatistics(":memory:");
  t.after(() => stats.db.close());
  const chart = { title: "Parallel", identity: randomBytes(32).toString("hex") + ":" + randomBytes(32).toString("hex") };
  const sender = { kind: "download", chart, source: "pc", chartId: randomBytes(32).toString("hex"), at: Date.now() };
  assert.ok(stats.record(sender, "library"));
  const receipt = { ...sender, source: "server", chartId: randomBytes(32).toString("hex"), receipt: randomUUID() };
  for (let n = 0; n < 2; n++) assert.ok(stats.record(receipt, "library"));
  const players = [1,2].map(() => ({ id: randomUUID(), name: "同名玩家" }));
  const result = { kind: "round", roomId: randomUUID(), round: 2, players, chart, at: Date.now() };
  assert.equal(stats.record({ ...result, players: [players[0],players[0]] }, "edge"), false);
  assert.equal(stats.record({ ...result, players: [] }, "edge"), false);
  for (let n = 0; n < 2; n++) assert.ok(stats.record(result, "edge"));
  assert.ok(stats.record({ ...result, round:3, players:players.slice(0,1) }, "edge"));
  assert.ok(stats.record({ ...result, roomId:randomUUID(), at:Date.now() - 2 * 86400_000 }, "main"));
  const read = str => stats.report(new URLSearchParams(str));
  assert.equal(read("").total, 1);
  assert.deepEqual(read("days=1").totals, { downloads:2, oss:1, packages:0, plays:3, rounds:2 });
  assert.equal(read("view=players").total, 4);
  assert.equal(read("view=names").total, 1);
  assert.equal(read("view=names").items[0].rounds, 5);
  assert.equal(read("view=players&days=1").items[0].rounds, 2);
  assert.equal(read("view=players&sort=downloads"), null);
  assert.equal(read("q=other").total, 0);
  for (const transport of ["mirror", "cloudflare"]) {
    const direct = { ...sender, receipt: randomUUID(), transport };
    assert.ok(stats.record(direct, "library"));
    assert.ok(stats.record(direct, "library"));
  }
  assert.equal(read("").totals.downloads, 4);
  assert.deepEqual(read("").routes, { mirror: 1, cloudflare: 1, oss: 1, gateway: 1 });
});

function emulateStorage(initial) {
  let row = JSON.stringify(initial);
  let alarm = null;
  const sockets = [];
  const ctx = {
    storage: {
      sql: {
        exec(query, value) {
          if (query.startsWith("INSERT")) row = value;
          return { toArray: () => [{ value: row }] };
        }
      },
      getAlarm: async () => alarm,
      setAlarm: async value => { alarm = value; },
    },
    getWebSockets: tag => sockets.filter(sock => !tag || sock.deserializeAttachment().key === tag),
  };
  return { ctx, sockets, state: () => JSON.parse(row) };
}

test("new room instance restores latest hibernating socket score without per-update SQLite writes", async () => {
  const now = Date.now();
  const member = {
    id: "player", name: "Player", expiry: now + 60000, seen: now, ready: true, loaded: true,
    leadIn: 0, finished: false, abandoned: false, returned: false, departed: false, sequence: 0
  };
  const other = { ...member, id: "guest", name: "Guest" };
  const fixture = emulateStorage({
    code: "9482", password: "", salt: "", host: "owner", phase: "playing", round: 3, startAt: now - 500,
    deadline: now + 60000, players: { owner: member, other }, chart: null, charts: [], slot: ""
  });
  let attachment = { key: "owner", round: 3, sequence: 17, score: { combo: 19 }, seen: now, minute: now, count: 0, lastScoreAt: 0 };
  let result;
  const socket = {
    readyState: 1,
    deserializeAttachment: () => structuredClone(attachment),
    serializeAttachment: value => { attachment = structuredClone(value); },
    send: message => { result = JSON.parse(message); }
  };
  fixture.sockets.push(socket);
  const revived = new GameRoom(fixture.ctx, {});
  await revived.webSocketMessage(socket, JSON.stringify({ id: 1, action: "ping" }));
  assert.equal(result.room.players[0].gameScore.combo, 19);
  assert.equal(fixture.state().players.owner.sequence, 0);
  await revived.webSocketMessage(socket, JSON.stringify({
    id: 2, action: "score", body: { round: 3, sequence: 16, status: "playing", gameScore: { combo: 1 } }
  }));
  assert.equal(result.room.players[0].gameScore.combo, 19);
});

test("lobby pulses need a negotiated baseline and reset on presence, action, timeout and reconnect", async () => {
  const now = Date.now();
  const players = Object.fromEntries(["alpha", "beta"].map(key => [key, { id: randomUUID(), name: key, roomControls: true,
    expiry: now + 60000, seen: now, ready: false, sequence: 0, departed: false }]));
  const fixture = emulateStorage({ code: "1742", password: "", salt: "", host: Object.keys(players)[0], phase: "lobby",
    round: 0, startAt: null, deadline: 0, players, chart: null, charts: [], slot: "", chat: [], history: [] });
  const [a,b] = Object.keys(players).map(key => {
    let wire = { key, seen: now, minute: now, count: 0, lastScoreAt: 0, round: 0, sequence: 0 };
    return { readyState: 1, got: [], deserializeAttachment: () => structuredClone(wire),
      serializeAttachment(value) { wire = structuredClone(value); }, send(value) { this.got.push(JSON.parse(value)); } };
  });
  fixture.sockets.push(a,b);
  const instance = new GameRoom(fixture.ctx, { DIRECTORY: {
    idFromName: name => name, get: () => ({ fetch: async () => Response.json({}) })
  } });
  let seq = 0;
  const ping = async (ws, cap = 1) => {
    await instance.webSocketMessage(ws, JSON.stringify({ id: ++seq, action: "ping", scoreDelta: 1, lobbyPulse: cap }));
    const msg = ws.got.pop();
    assert.equal(msg.id, seq);
    return msg;
  };
  assert.equal((await ping(a)).room.phase, "lobby");
  assert.equal((await ping(a)).delta.length, 3);
  for (let i = 0; i < 2; i++) assert.equal((await ping(b, 0)).room.phase, "lobby");
  b.readyState = 3;
  assert.equal((await ping(a)).room.players[1].connected, false);
  b.readyState = 1;
  assert.equal((await ping(a)).room.players[1].connected, true);
  assert.equal((await ping(a)).delta.length, 3);
  a.serializeAttachment({ ...a.deserializeAttachment(), fullAt: now - 31000 });
  assert.equal((await ping(a)).room.phase, "lobby");
  await instance.webSocketMessage(a, JSON.stringify({ id: ++seq, action: "chat", scoreDelta: 1, lobbyPulse: 1, body: { text: "hi" } }));
  assert.equal(a.got.pop().room.chat.length, 1);
  assert.equal(b.got.pop().room.chat.length, 1);
  a.serializeAttachment({ key:"alpha", seen:now, minute:now, count:0, round:0, sequence:0, lastScoreAt:0 });
  assert.equal((await ping(a)).room.chat.length, 1);
});

test("loading and countdown heartbeats keep startAt while transitions refresh every client", async () => {
  const now = Date.now();
  const players = Object.fromEntries(["host", "guest"].map(key => [key, { id: randomUUID(), name: key, roomControls: true,
    expiry: now + 60000, seen: now, ready: true, loaded: false, leadIn: 0, sequence: 0, departed: false }]));
  const fixture = emulateStorage({ code: "1742", password: "", salt: "", host: Object.keys(players)[0], phase: "loading",
    round: 6, startAt: null, deadline: now + 45000, players, participants: Object.keys(players),
    chart: null, charts: [], slot: "", chat: [], history: [{ round: 5, players: Object.values(players) }] });
  const [a,b] = Object.keys(players).map(key => {
    let wire = { key, seen: now, minute: now, count: 0, lastScoreAt: 0, round: 6, sequence: 0 };
    return { readyState: 1, got: [], deserializeAttachment: () => structuredClone(wire),
      serializeAttachment(value) { wire = structuredClone(value); }, send(value) { this.got.push(JSON.parse(value)); } };
  });
  fixture.sockets.push(a,b);
  const room = new GameRoom(fixture.ctx, { DIRECTORY: {
    idFromName: name => name, get: () => ({ fetch: async () => Response.json({}) })
  } });
  let seq = 0;
  async function send(ws, action = "ping", cap = 2) {
    const body = action === "loaded" ? { round: 6, chartId: "", leadInMs: 4200 } : {};
    await room.webSocketMessage(ws, JSON.stringify({ id: ++seq, action, body, scoreDelta: 1, lobbyPulse: cap }));
    const result = ws.got.pop();
    assert.equal(result.id, seq);
    return result;
  }
  assert.equal((await send(a)).room.phase, "loading");
  assert.equal((await send(a, "state")).delta.length, 3);
  for (let i = 0; i < 2; ++i) assert.equal((await send(b,"ping",1)).room.phase, "loading");
  assert.equal((await send(a,"loaded")).room.players[0].loaded, true);
  assert.equal(b.got.pop().room.players[0].loaded, true);
  assert.equal((await send(a)).delta.length, 3);
  const countdown = (await send(b,"loaded",1)).room;
  assert.equal(countdown.phase, "scheduled");
  assert.ok(countdown.startAt >= now + 7200);
  assert.equal(a.got.pop().room.startAt, countdown.startAt);
  assert.equal((await send(a)).delta.length, 3);
  assert.equal((await send(b,"ping",1)).room.startAt, countdown.startAt);
  a.serializeAttachment({ ...a.deserializeAttachment(), fullPhase: "loading" });
  assert.equal((await send(a)).room.startAt, countdown.startAt);
  assert.equal((await send(a,"ping",0)).room.phase, "scheduled");
  assert.equal((await send(a)).room.phase, "scheduled");
  assert.equal((await send(a)).delta.length, 3);
});

test("score deltas use per-socket baselines, preserve legacy results and reset on round transitions", async () => {
  const now = Date.now();
  const p = { ready: true, loaded: true, expiry: now + 90000, seen: now, sequence: 0, roomControls: true,
    returned: false, departed: false, abandoned: false, finished: false, leadIn: 0 };
  const players = Object.fromEntries(["alpha", "beta", "legacy"].map(key => [key, { ...p, id: randomUUID(), name: key }]));
  const fixture = emulateStorage({ code: "1742", password: "", salt: "", host: Object.keys(players)[0], phase: "playing",
    round: 4, startAt: now - 1000, deadline: now + 60000, players, chart: null, charts: [], slot: "",
    history: Array.from({ length: 3 }, (_, i) => ({ round: i + 1, players: Object.values(players) })) });
  const sockets = Object.keys(players).map(key => {
    let wire = { key, seen: now, minute: now, count: 0, lastScoreAt: 0, round: 4, sequence: 0 };
    return { readyState: 1, got: [], deserializeAttachment: () => structuredClone(wire),
      serializeAttachment(value) { wire = structuredClone(value); }, send(value) { this.got.push(JSON.parse(value)); } };
  });
  fixture.sockets.push(...sockets);
  const instance = new GameRoom(fixture.ctx, { DIRECTORY: {
    idFromName: name => name, get: () => ({ fetch: async () => Response.json({}) })
  } });
  for (const [i, socket] of sockets.entries()) {
    await instance.webSocketMessage(socket, JSON.stringify({ id: 1, action: "ping", scoreDelta: i < 2 ? 1 : undefined }));
    assert.equal(socket.got.pop().room.history.length, 3);
  }
  const gameScore = { achievement: 80.1234, dxScore: 321, maxDxScore: 440, combo: 41, maxCombo: 43, critical: 12,
    perfect: 23, great: 4, good: 1, miss: 2, fast: 6, late: 4, progressMs: 700, fc: false, ap: false };
  const send = (index, status, id = 2) => instance.webSocketMessage(sockets[index], JSON.stringify({
    id, action: "score", scoreDelta: index === 2 ? undefined : 1, body: { round: 4, sequence: id, status, gameScore }
  }));
  await send(0, "playing");
  const [owner, guest, legacy] = sockets.map(socket => socket.got.pop());
  assert.equal(owner.id, 2);
  assert.equal(guest.id, undefined);
  for (const msg of [owner, guest]) {
    assert.deepEqual(msg.delta.slice(3), [players.alpha.id, ...Object.values(gameScore)]);
    assert.equal(msg.delta[0], 4);
    assert.ok(JSON.stringify(msg).length < 220);
    assert.equal(msg.room, undefined);
  }
  assert.equal(legacy.room.history.length, 3);
  assert.deepEqual(legacy.room.players[0].gameScore, gameScore);
  await instance.webSocketMessage(sockets[1], JSON.stringify({ id: 3, action: "state", scoreDelta: 1 }));
  assert.equal(sockets[1].got.pop().delta.length, 3);
  sockets[0].serializeAttachment({ ...sockets[0].deserializeAttachment(), fullAt: now - 31000 });
  await send(2, "playing");
  assert.equal(sockets[0].got.pop().room.history.length, 3);
  assert.equal(sockets[1].got.pop().delta[3], players.legacy.id);
  await send(1, "finished", 4);
  for (const socket of sockets) assert.equal(socket.got.pop().room.players[1].finished, true);
  await send(0, "abandoned", 5);
  await send(2, "finished", 6);
  for (const socket of sockets) assert.equal(socket.got.pop().room.lastResult.round, 4);
});

test("storage alarm deletes expired packages and abandoned uploads while retaining current objects", async () => {
  const now = Date.now();
  const fixture = emulateStorage({
    rooms: {},
    charts: {
      old: { expiry: now - 1, objectKey: "old", storedBytes: 10 },
      current: { expiry: now + 60000, objectKey: "current", storedBytes: 20 }
    },
    reserves: { abandoned: { expiry: now - 1, bytes: 30 } },
    rates: {},
    usage: { day: 0, rooms: 0, uploads: 0, bytes: 0, downloads: 0 }
  });
  const dropped = [];
  const directory = new RoomDirectory(fixture.ctx, {
    CHARTS: { delete: async keys => { dropped.push(...keys); } }
  });
  await directory.alarm();
  assert.deepEqual(dropped.sort(), ["abandoned/cover", "abandoned/package", "old/cover", "old/package"]);
  assert.deepEqual(Object.keys(fixture.state().charts), ["current"]);
  assert.deepEqual(fixture.state().reserves, {});
});

function cacheFixture(charts, { rooms = {}, capacity = 12, erase, rates = {}, reserves = {} } = {}) {
  const fixture = emulateStorage({
    rooms, charts, reserves, rates, usage: { day: Math.floor(Date.now()/86400000), rooms: 0, uploads: 0, bytes: 0, downloads: 0 }
  });
  const dropped = [];
  const env = { MAX_STORAGE_BYTES: String(capacity * 2**20), CHARTS: {
    delete: erase ?? (async keys => { dropped.push(...keys); })
  }};
  const directory = new RoomDirectory(fixture.ctx, env);
  const send = (path, body) => directory.fetch(new Request("https://internal/" + path, {
    method: "POST", body: JSON.stringify(body)
  }));
  const reserve = (size = 1, owner = "first") => send("reserve", { bytes: size * 2**20, source: "test", owner });
  return { fixture, dropped, env, directory, send, reserve };
}

const cachedChart = (key, size, age = 600000) => ({
  objectKey: key, chartHash: key, storedBytes: size * 2**20, expiry: Date.now() + 3600000,
  lastUsedAt: Date.now() - age
});

test("cached re-selection changes the private room pin immediately and never exposes hashes in public listings", async () => {
  const a = "a".repeat(64), b = "b".repeat(64), code = "2345";
  const chart = key => ({ ...cachedChart(key,4), id:key, options:{5:"12.9"}, title:"Example", identity:key+":"+key });
  const { fixture, directory, send } = cacheFixture({ [a]:chart(a), [b]:chart(b) },
    { rooms:{[code]:{expiry:Date.now()+60000,chartHash:null}} });
  const room = new GameRoom(emulateStorage(null).ctx, { DIRECTORY:{
    idFromName: name => name,
    get: () => ({ fetch: (url,init) => directory.fetch(new Request(url,init)) })
  } });
  const post = (path,body,token="") => room.fetch(new Request("https://internal/"+path, {
    method:"POST",headers:{"X-Player":token},body:JSON.stringify(body)
  }));
  const { token } = await (await post("create/"+code,{name:"test"})).json();
  for (const hash of [a,b]) {
    assert.equal((await post("check",{chartHash:hash,difficulty:5},token)).status,200);
    assert.equal(fixture.state().rooms[code].chartHash,hash);
    const listed = (await (await send("list",{})).json()).rooms;
    assert.equal(listed.length,1);
    assert.equal(Object.hasOwn(listed[0],"chartHash"),false);
  }
});

test("pressure reclaims only the least recent idle package, including its cover, across locked and playing rooms", async () => {
  const rooms = { "1111": { chartHash: "live", phase: "playing", expiry: Date.now()+60000 },
    "2222": { chartHash: "locked", locked: true, phase: "lobby", expiry: Date.now()+60000 } };
  const { reserve, fixture, dropped } = cacheFixture({
    live: cachedChart("live", 2, 900000), locked: cachedChart("locked", 2, 850000),
    newer: cachedChart("newer", 2, 300000), older: cachedChart("older", 2, 750000)
  }, { rooms });
  assert.equal((await reserve()).status, 200);
  assert.deepEqual(dropped.sort(), ["older/cover","older/package"]);
  assert.deepEqual(Object.keys(fixture.state().charts).sort(), ["live","locked","newer"]);
  assert.deepEqual(fixture.state().pendingDeletes, {});
});

test("shared selection stays pinned until all rooms release it, including expiry cleanup", async () => {
  const ref = { chartHash: "same", expiry: Date.now()+60000 };
  const { directory, send, dropped, reserve } = cacheFixture({
    same: { ...cachedChart("same", 8), expiry: Date.now()-1 }
  }, { rooms: { "0001":ref, "0002":ref } });
  await send("remove", { code: "0001" });
  await directory.alarm();
  assert.equal((await reserve()).status, 429);
  assert.deepEqual(dropped, []);
  await send("listing", { code:"0002", listing:{ chartHash:null } });
  await directory.alarm();
  assert.deepEqual(dropped, ["same/package","same/cover"]);
});

test("failed plans, near-simultaneous selections, downloads and upload limits cannot discard the cache", async () => {
  const key = "a".repeat(64);
  for (const action of ["lookup","download"]) {
    const { send, reserve, fixture, dropped } = cacheFixture({ [key]:cachedChart(key,8), spare:cachedChart("spare",1) });
    assert.equal((await send(action, { chartHash:key, source:"test" })).status, 200);
    assert.equal((await reserve()).status,429);
    assert.deepEqual(dropped,[]);
    assert.deepEqual(Object.keys(fixture.state().charts),[key,"spare"]);
  }
  const blocked = cacheFixture({ old:cachedChart("old",8) },
    { rates: { "upload:test":{ until:Date.now()+60000, count:8 } } });
  assert.equal((await blocked.reserve()).status,429);
  assert.deepEqual(blocked.dropped,[]);
  assert.equal(blocked.fixture.state().usage.uploads,0);
});

test("eviction is durable before I/O, failed deletion survives restart, no double allocation", async () => {
  let rejectIO;
  const { fixture, env, reserve } = cacheFixture({ old:cachedChart("old",8) },
    { erase: () => new Promise((_,reject) => { rejectIO = reject; }) });
  const first = reserve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fixture.state().charts,{});
  assert.equal(fixture.state().pendingDeletes.old,8*2**20);
  assert.equal((await reserve(1,"second")).status,503);
  rejectIO(new Error("bucket unavailable"));
  assert.equal((await first).status,503);
  assert.deepEqual(fixture.state().reserves,{});
  assert.equal(fixture.state().usage.uploads,0);
  assert.equal(fixture.state().usage.bytes,0);
  assert.ok(await fixture.ctx.storage.getAlarm());
  const drops = [];
  const restored = new RoomDirectory(fixture.ctx, { ...env, CHARTS: {delete:async keys => drops.push(...keys)} });
  await restored.alarm();
  assert.deepEqual(drops,["old/package","old/cover"]);
  assert.deepEqual(fixture.state().pendingDeletes,{});
});

test("a 2 GiB cache accepts the 6763 workload and selects expired entries first under pressure", async () => {
  const used = 242021704 + 21462059;
  const { reserve, dropped } = cacheFixture({ used:cachedChart("used",used/2**20) }, {capacity:2048});
  assert.equal((await reserve(5073508/2**20)).status,200);
  assert.deepEqual(dropped,[]);
  const old = cacheFixture({ used:cachedChart("used",4,900000), expired:{...cachedChart("expired",4,600000),expiry:Date.now()-1} });
  assert.equal((await old.reserve()).status,200);
  assert.deepEqual(old.dropped,["expired/package","expired/cover"]);
});

test("storage reservations count staged bytes and release capacity after cancellation", async () => {
  const fixture = emulateStorage({
    rooms: {}, charts: {}, reserves: {}, rates: {},
    usage: { day: 0, rooms: 0, uploads: 0, bytes: 0, downloads: 0 }
  });
  const directory = new RoomDirectory(fixture.ctx, { MAX_STORAGE_BYTES: "5000000" });
  const request = (path, body) => directory.fetch(new Request("https://internal/" + path, {
    method: "POST", body: JSON.stringify(body)
  }));
  const first = await request("reserve", { bytes: 200_000, source: "test", owner: "first" });
  assert.equal(first.status, 200);
  const { key } = await first.json();
  const blocked = await request("reserve", { bytes: 200_000, source: "test", owner: "second" });
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /storage quota/);
  assert.equal((await request("release", { key })).status, 200);
  const replacement = await request("reserve", { bytes: 200_000, source: "test", owner: "second" });
  assert.equal(replacement.status, 200);
  assert.equal(fixture.state().usage.uploads, 2);
});


test("room alarm abandons an inactive participant, skips disconnected hosts, and deletes closed chat", async () => {
  const now = Date.now();
  const member = {
    id: "host", name: "Owner", expiry: now + 60_000, seen: now, ready: true, loaded: true,
    leadIn: 0, finished: true, abandoned: false, returned: false, departed: false,
    sequence: 2, gameScore: { achievement: 100, dxScore: 50 }, roomControls: true
  };
  const fixture = emulateStorage({
    code: "9482", password: "", salt: "", host: "owner", phase: "playing", round: 3, startAt: now - 50_000,
    deadline: now + 60_000, participants: ["owner", "away"], hostPolicy: "rotation",
    players: {
      owner: member,
      away: { ...member, id: "away", finished: false, seen: now - 46_000, gameScore: undefined },
      observer: { ...member, id: "observer", ready: false, finished: false, gameScore: undefined }
    },
    chart: null, charts: [], slot: "", chat: [{ id: "message", name: "Owner", text: "hello", at: now }]
  });
  const requests = [];
  const env = { DIRECTORY: {
    idFromName: id => id,
    get: () => ({ fetch: async url => { requests.push(new URL(url).pathname); return Response.json({}); } })
  } };
  for (const key of ["owner", "observer"]) fixture.sockets.push({
    readyState: 1, deserializeAttachment: () => ({ key, seen: now, round: 3, sequence: 0 }), send() {}
  });
  await new GameRoom(fixture.ctx, env).alarm();
  const settled = fixture.state();
  assert.equal(settled.phase, "lobby");
  assert.equal(settled.host, "observer");
  assert.deepEqual(settled.lastResult.players.map(p => [p.id, p.finished, p.abandoned]),
    [["host", true, false], ["away", false, true]]);
  assert.equal(settled.players.away.departed, false);
  assert.equal(settled.chat[0].text, "hello");
  for (const player of Object.values(settled.players)) player.seen = now - 121_000;

  const closed = emulateStorage(settled);
  await new GameRoom(closed.ctx, env).alarm();
  assert.equal(closed.state(), null);
  assert.deepEqual(requests, ["/listing", "/remove"]);
});
