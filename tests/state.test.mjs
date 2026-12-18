import assert from "node:assert/strict";
import { test } from "node:test";
import { GameRoom } from "../src/room.ts";
import { RoomDirectory } from "../src/directory.ts";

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
