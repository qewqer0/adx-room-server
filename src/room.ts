import type { Env } from "./common.ts";
import { errorResponse, HttpError, isHash, json, limit, load, object, readJson, registry, save, sha, token } from "./common.ts";
import { inspectPackage } from "./archive.ts";
import type { StoredChart } from "./directory.ts";

type Phase = "lobby" | "drawing" | "loading" | "scheduled" | "playing" | "results";
type Score = Record<string, number | boolean>;
type HostPolicy = "fixed" | "winner" | "rotation";
type RoomType = "fixed" | "rotation" | "winner" | "random";
interface Nomination { thumbnail?: string; playerId: string; title: string; chartHash: string; difficulty: string }
interface Draw { candidates: Nomination[]; winnerId: string; revealAt: number }
interface ChatMessage { id: string; playerId?: string; name: string; text: string; at: number }
interface RoomPlayer {
  id: string; name: string; ready: boolean; loaded: boolean; connected: boolean;
  finished: boolean; abandoned: boolean; returned: boolean; departed: boolean; inRound: boolean; gameScore?: Score;
}
interface RoomSong {
  id: string; identity?: string; chartHash: string; title: string; artist: string; hasCover: boolean;
  options: StoredChart["options"]; difficulty: string; bytes: number;
}
interface RoundResult { round: number; song?: RoomSong; players: RoomPlayer[]; roundError?: string }
interface Player {
  id: string; name: string; expiry: number; seen: number; ready: boolean; loaded: boolean;
  leadIn: number; finished: boolean; abandoned: boolean; returned: boolean; departed: boolean;
  sequence: number; gameScore?: Score; roomControls?: boolean; acknowledgedRound?: number;
  nomination?: Nomination | { playerId: string; abstained: true };
}
interface State {
  statsId?: string;
  code: string; password: string; salt: string; host: string; phase: Phase; round: number; roundError?: string;
  startAt: number | null; deadline: number; players: Record<string, Player>;
  charts: string[]; chart: StoredChart | null; slot: string;
  participants?: string[]; hostPolicy?: HostPolicy; lastResult?: RoundResult; history?: RoundResult[]; chat?: ChatMessage[];
  roomType?: RoomType; draw?: Draw;
}
interface Attachment {
  key: string; minute: number; count: number; lastScoreAt: number; seen: number;
  round: number; sequence: number; score?: Score;
  compact?: boolean; fullRound?: number; fullAt?: number;
  lobbyPulse?: boolean; phasePulse?: boolean; fullPhase?: Phase; presence?: string;
}

// This order is part of the scoreDelta=1 protocol. Every update includes a complete player's score.
const scoreFields = ["achievement", "dxScore", "maxDxScore", "combo", "maxCombo", "critical", "perfect",
  "great", "good", "miss", "fast", "late", "progressMs", "fc", "ap"] as const;

const MINUTE = 60_000;
const GRACE = 45_000;
const IDLE = 120_000;
const SESSION = 4 * 60 * MINUTE;
const MAX_ROUND = 15 * MINUTE;
const DRAW_ANIMATION = 3_500;
const DRAW_UPLOAD_LIMIT = 3 * MINUTE;
const CHAT_HISTORY = 64;
const CHAT_MAX_LENGTH = 240;
const text = (value: unknown, cap: number) => typeof value === "string"
  ? value.trim().replace(/[\u0000-\u001f\u007f]/g, "").replaceAll("<", "‹").replaceAll(">", "›").slice(0, cap)
  : "";

function reset(player: Player) {
  Object.assign(player, { loaded: false, leadIn: 0, finished: false, abandoned: false, returned: false, sequence: 0 });
  delete player.gameScore;
}

function scoreFrom(input: unknown): Score {
  const data = object(input);
  const score: Score = {};
  for (const field of ["achievement", "dxScore", "maxDxScore", "combo", "maxCombo", "critical", "perfect", "great",
    "good", "miss", "fast", "late", "progressMs"]) {
    const value = data[field] ?? (field === "progressMs" ? 0 : undefined);
    const cap = field === "achievement" ? 101.001 : field === "progressMs" ? MAX_ROUND : 1_000_000;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > cap ||
        (field !== "achievement" && !Number.isInteger(value))) throw new HttpError(400, "Invalid score.");
    score[field] = value;
  }
  if (Number(score.combo) > Number(score.maxCombo) || Number(score.dxScore) > Number(score.maxDxScore)) {
    throw new HttpError(400, "Inconsistent score.");
  }
  score.fc = data.fc === true;
  score.ap = data.ap === true;
  return score;
}

export class GameRoom {
  private state: State | null;
  private serial = Date.now() * 1000;
  private lastLobbyPublish = 0;
  private report?: (body: string) => Promise<boolean>;
  private flushing = false;

  constructor(private readonly ctx: DurableObjectState, private readonly env: Env,
              submit?: (body: string) => Promise<boolean>) {
    const local = env.ROOM_STATISTICS as Fetcher | undefined;
    if (local) this.report = async body => (await local.fetch(String(env.ROOM_STATS_ORIGIN), { method: "POST", body })).ok;
    else if (typeof submit === "function") this.report = submit;
    this.state = load<State | null>(ctx, null);
    if (!this.state) return;
    for (const ws of ctx.getWebSockets()) {
      const wire = ws.deserializeAttachment() as Attachment;
      const member = this.state.players[wire.key];
      if (!member) continue;
      member.seen = Math.max(member.seen, wire.seen);
      if (this.inRound(this.state, wire.key) && wire.round === this.state.round &&
          wire.sequence > member.sequence && !member.finished && !member.abandoned) {
        member.sequence = wire.sequence;
        member.gameScore = wire.score;
      }
    }
  }

  // A bounded outbox is independent of the player snapshot. Do not wait for the
  // statistics service on the gameplay path and never send credentials or chat.
  private enqueueStat(chart: StoredChart, event: Record<string, unknown>) {
    if (!this.report) return;
    try {
      const { identity, chartHash, title, artist } = chart;
      const body = JSON.stringify({ ...event, chart: { identity, chartHash, title: text(title, 80), artist: text(artist, 80),
        levels: chart.options, coverUntil: chart.hasCover ? chart.expiry : 0 } });
      const sql = this.ctx.storage.sql;
      sql.exec("CREATE TABLE IF NOT EXISTS reports (seq INTEGER PRIMARY KEY, created INTEGER, payload TEXT)");
      sql.exec("INSERT INTO reports(created,payload) VALUES (?,?)", Date.now(), body);
      this.ctx.waitUntil(this.flushStats());
    } catch { console.warn("Could not queue room statistics."); }
  }

  private async flushStats() {
    if (!this.report || this.flushing) return;
    this.flushing = true;
    try {
      const sql = this.ctx.storage.sql;
      if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name='reports'").toArray().length) return;
      sql.exec("DELETE FROM reports WHERE created<? OR seq <= (SELECT max(seq)-4096 FROM reports)", Date.now() - 6 * 86400_000);
      for (let i = 0; i < 16; i++) {
        const row = sql.exec<{seq: number; payload: string}>("SELECT seq,payload FROM reports ORDER BY seq LIMIT 1").toArray()[0];
        if (!row) return;
        if (!await this.report(row.payload)) break;
        sql.exec("DELETE FROM reports WHERE seq=?", row.seq);
      }
    } catch { /* an offline connector can retry after the next alarm */ }
    finally { this.flushing = false; }
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now() + MINUTE) await this.ctx.storage.setAlarm(Date.now() + MINUTE);
  }

  async fetch(request: Request) {
    try {
      const url = new URL(request.url);
      const [action, code] = url.pathname.slice(1).split("/");
      const now = Date.now();
      if (action === "create" || action === "join") return await this.enter(action, code, request, now);
      const room = this.requireRoom();
      const credential = request.headers.get("X-Player");
      if (!isHash(credential)) throw new HttpError(401, "Room credential required.");
      const key = await sha(credential);
      const member = this.authenticate(room, key, now);
      if (action === "socket") {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") throw new HttpError(426, "WebSocket required.");
        if (request.headers.get("Sec-WebSocket-Protocol")) throw new HttpError(400, "Unexpected subprotocol.");
        for (const old of this.ctx.getWebSockets(key)) old.close(4000, "Replaced");
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server, [key]);
        server.serializeAttachment({ key, minute: now, count: 0, lastScoreAt: 0, seen: now,
          round: room.round, sequence: member.sequence, score: member.gameScore } satisfies Attachment);
        this.broadcast(room);
        return new Response(null, { status: 101, webSocket: client });
      }
      if (action === "upload") return await this.upload(room, key, request, now);
      if (action === "check") {
        const data = await readJson(request);
        if (!isHash(data.chartHash)) throw new HttpError(400, "Invalid chart fingerprint.");
        const slot = String(data.difficulty);
        this.chartPublisher(room, key, data.chartHash, slot, data.round);
        const { chart } = await registry<{chart: StoredChart | null}>(this.env, "lookup", { chartHash: data.chartHash });
        this.chartPublisher(room, key, data.chartHash, slot, data.round);
        if (!chart) return json({ exists: false });
        if (!chart.identity) {
          const blob = await this.env.CHARTS.get(chart.objectKey + "/package");
          if (!blob) return json({ exists: false });
          const bytes = new Uint8Array(await blob.arrayBuffer());
          const inspected = await inspectPackage(bytes, limit(this.env, "MAX_PACKAGE_BYTES", 25_165_824, 50_000_000), chart.expiry);
          if (inspected.chart.id !== chart.id) throw new HttpError(409, "缓存谱包校验失败");
          chart.identity = inspected.chart.identity;
          this.chartPublisher(room, key, data.chartHash, slot, data.round);
        }
        this.select(room, chart, slot);
        this.advance(room, Date.now());
        await this.persist(room, true);
        this.broadcast(room);
        return json(this.snapshot(room, key));
      }
      if (action === "package" || action === "cover") {
        const chart = room.chart;
        if (!chart || chart.expiry <= now || request.headers.get("X-Chart-Package") !== chart.id ||
            (action === "cover" && !chart.hasCover)) throw new HttpError(404, "Chart is unavailable in this room.");
        await registry(this.env, "download", { source: request.headers.get("x-room-source"), chartHash: chart.chartHash });
        const blob = await this.env.CHARTS.get(chart.objectKey + "/" + action);
        if (!blob) throw new HttpError(404, "Chart expired. Share it again.");
        console.log("chart_download", { type: action, bytes: blob.size });
        let stream = blob.body;
        if (action === "package" && this.report) {
          const pass = new FixedLengthStream(blob.size);
          this.ctx.waitUntil(blob.body.pipeTo(pass.writable).then(() => {
            this.enqueueStat(chart, { kind: "package", id: crypto.randomUUID(), at: Date.now() });
          }, () => { /* cancelled transfers do not count */ }));
          stream = pass.readable;
        }
        return new Response(stream, { headers: {
          "Cache-Control": "private, no-store", "Content-Type": blob.httpMetadata?.contentType ?? "application/octet-stream",
          "Content-Length": String(blob.size), "X-Chart-Package": chart.id
        } });
      }
      if (action === "state") return json(this.snapshot(room, key));
      if (action !== "leave") throw new HttpError(404, "Use the room WebSocket for this action.");
      await this.apply(room, key, "leave", {}, now);
      this.broadcast(room);
      return json({ ok: true });
    } catch (error) { return errorResponse(error); }
  }

  private async enter(action: string, code: string, request: Request, now: number) {
    const data = await readJson(request);
    const name = text(data.name, 18);
    const password = typeof data.password === "string" ? data.password : "";
    if (!name || password.length > 48) throw new HttpError(400, "Invalid nickname or password.");
    const credential = token();
    const key = await sha(credential);
    if (action === "create") {
      const roomType = data.roomType;
      if (roomType !== undefined && roomType !== "fixed" && roomType !== "random" && roomType !== "rotation" && roomType !== "winner") {
        throw new HttpError(400, "未知的房间类型。");
      }
      if (roomType === "random" && data.randomSelection !== true) {
        throw new HttpError(409, "请升级到支持随机选谱的客户端。");
      }
      if (this.state) throw new HttpError(409, "Room code already in use.");
      const salt = token();
      this.state = {
        statsId: crypto.randomUUID(),
        code, password: password ? await sha(salt + password) : "", salt, host: key, phase: "lobby",
        round: 0, startAt: null, deadline: 0, players: {}, charts: [], chart: null, slot: "",
        roomType: roomType as RoomType | undefined, hostPolicy: roomType === "random" ? "fixed" : roomType
      };
    }
    const room = this.requireRoom();
    if (room.roomType === "random" && data.randomSelection !== true) {
      throw new HttpError(409, "请升级到支持随机选谱的客户端。");
    }
    if (action === "join" && room.password && await sha(room.salt + password) !== room.password) {
      throw new HttpError(403, "Incorrect room password.");
    }
    if (this.state !== room || room.phase !== "lobby" ||
        Object.keys(room.players).length >= limit(this.env, "MAX_PLAYERS", 4, 8)) {
      throw new HttpError(409, "Room is full or already playing.");
    }
    const player: Player = { id: crypto.randomUUID(), name, expiry: now + SESSION, seen: now, ready: false,
      loaded: false, leadIn: 0, sequence: 0, finished: false, abandoned: false, returned: false, departed: false,
      roomControls: data.roomControls === true };
    room.players[key] = player;
    await this.persist(room, true);
    this.broadcast(room);
    console.log(action === "create" ? "room_created" : "member_joined", { room: code, players: Object.keys(room.players).length });
    return json({ room: this.snapshot(room, key), token: credential });
  }

  private requireRoom() {
    if (!this.state) throw new HttpError(404, "Room no longer exists.");
    return this.state;
  }

  private authenticate(room: State, key: string, now: number) {
    const member = room.players[key];
    if (!member || member.departed || member.expiry <= now) throw new HttpError(401, "Room session expired.");
    member.seen = now;
    return member;
  }

  private hostLobby(room: State, key: string) {
    this.authenticate(room, key, Date.now());
    if (room.host !== key || room.phase !== "lobby") throw new HttpError(403, "Only the host in the lobby may select a chart.");
  }

  private chartPublisher(room: State, key: string, hash: string, slot: string, round: unknown) {
    if (this.state !== room) throw new HttpError(409, "房间已结束。");
    if (room.roomType !== "random") { this.hostLobby(room, key); return; }
    const member = this.authenticate(room, key, Date.now());
    const winner = room.draw?.candidates.find(candidate => candidate.playerId === room.draw?.winnerId);
    if (room.phase !== "drawing" || room.chart || room.deadline <= Date.now() || round !== room.round ||
        winner?.playerId !== member.id || winner.chartHash !== hash || winner.difficulty !== slot) {
      throw new HttpError(409, "本轮只能由中签玩家发布已锁定的谱面。");
    }
  }

  private select(room: State, chart: StoredChart, slot: string) {
    if (!/^[1-7]$/.test(slot) || !Object.hasOwn(chart.options, slot)) throw new HttpError(400, "Unavailable difficulty.");
    if (room.chart?.id === chart.id && room.slot === slot) {
      room.chart.identity ??= chart.identity;
      room.chart.expiry = chart.expiry;
      return;
    }
    if (!room.charts.includes(chart.chartHash)) {
      if (room.charts.length >= limit(this.env, "MAX_ROOM_CHARTS", 30, 100)) throw new HttpError(429, "Room chart quota reached.");
      room.charts.push(chart.chartHash);
    }
    room.chart = chart;
    room.slot = slot;
    if (!room.draw) for (const member of Object.values(room.players)) member.ready = false;
  }

  private async upload(room: State, key: string, request: Request, now: number) {
    const max = limit(this.env, "MAX_PACKAGE_BYTES", 25_165_824, 50_000_000);
    const length = Number(request.headers.get("Content-Length"));
    const digest = request.headers.get("X-Chart-Package");
    const expectedChart = request.headers.get("X-Chart-Content");
    const slot = request.headers.get("X-Chart-Difficulty") ?? "";
    if (!Number.isSafeInteger(length) || length < 1 || length > max) throw new HttpError(413, "Invalid ZIP length.");
    if (!isHash(digest) || !isHash(expectedChart) || !/^[1-7]$/.test(slot)) throw new HttpError(400, "Missing chart fingerprints or difficulty.");
    const round = Number(request.headers.get("X-Draw-Round"));
    this.chartPublisher(room, key, expectedChart, slot, round);
    const source = request.headers.get("x-room-source");
    const lease = await registry<{key: string}>(this.env, "reserve", { bytes: length, owner: key, source });
    let retained = false;
    let wrote = false;
    let commitPending = false;
    try {
      if (!request.body) throw new HttpError(400, "Missing ZIP body.");
      wrote = true;
      const stream = new FixedLengthStream(length);
      const writes = await Promise.allSettled([
        request.body.pipeTo(stream.writable),
        this.env.CHARTS.put(lease.key + "/package", stream.readable,
          { sha256: digest, httpMetadata: { contentType: "application/zip" } })
      ]);
      if (writes.some(result => result.status === "rejected")) throw new HttpError(400, "Invalid ZIP length or package checksum.");
      const staged = await this.env.CHARTS.get(lease.key + "/package");
      if (!staged) throw new HttpError(503, "Could not read the staged upload.");
      const bytes = new Uint8Array(await staged.arrayBuffer());
      const expiry = now + limit(this.env, "CHART_TTL_SECONDS", 86_400, 172_800) * 1000;
      const { chart, cover, coverType } = await inspectPackage(bytes, max, expiry);
      if (chart.id !== digest || chart.chartHash !== expectedChart || !Object.hasOwn(chart.options, slot)) {
        throw new HttpError(400, "Chart hashes or difficulty do not match the ZIP.");
      }
      this.chartPublisher(room, key, expectedChart, slot, round);
      if (!room.charts.includes(chart.chartHash) && room.charts.length >= limit(this.env, "MAX_ROOM_CHARTS", 30, 100)) {
        throw new HttpError(429, "Room chart quota reached.");
      }
      const existing = await registry<{chart: StoredChart | null}>(this.env, "lookup", { chartHash: chart.chartHash });
      let selected = existing.chart;
      if (!selected) {
        if (cover) await this.env.CHARTS.put(lease.key + "/cover", cover, { httpMetadata: { contentType: coverType } });
        const stored = { ...chart, objectKey: lease.key, storedBytes: length + (cover?.length ?? 0) };
        commitPending = true;
        const response = await registry<{chart: StoredChart; retained: boolean}>(this.env, "commit", { key: lease.key, chart: stored });
        commitPending = false;
        retained = response.retained;
        selected = response.chart;
      }
      this.chartPublisher(room, key, expectedChart, slot, round);
      this.select(room, { ...selected, identity: selected.identity ?? chart.identity }, slot);
      this.advance(room, Date.now());
      await this.persist(room, true);
      this.broadcast(room);
      console.log("chart_uploaded", { room: room.code, bytes: length, reused: !retained });
      return json(this.snapshot(room, key));
    } finally {
      if (!retained && !commitPending) {
        if (wrote) await this.env.CHARTS.delete([lease.key + "/package", lease.key + "/cover"]);
        await registry(this.env, "release", { key: lease.key });
      }
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const wire = ws.deserializeAttachment() as Attachment;
    let id = 0;
    try {
      if (typeof message !== "string" || message.length > 8192) {
        ws.close(1009, "Invalid message size"); return;
      }
      const now = Date.now();
      if (now - wire.minute >= 1000) { wire.minute = now; wire.count = 0; }
      if (++wire.count > 16) {
        console.warn("socket_rate_limited");
        ws.close(1008, "Message rate exceeded"); return;
      }
      const room = this.requireRoom();
      const member = this.authenticate(room, wire.key, now);
      if (message.length > 2000 && new TextEncoder().encode(message).length > 8192) {
        ws.close(1009, "Invalid message size"); return;
      }
      const decoded = object(JSON.parse(message));
      if (!Number.isSafeInteger(decoded.id) || Number(decoded.id) <= 0 || typeof decoded.action !== "string") {
        throw new HttpError(400, "Invalid request envelope.");
      }
      id = Number(decoded.id);
      const action = decoded.action;
      wire.compact = decoded.scoreDelta === 1;
      wire.phasePulse = wire.compact && decoded.lobbyPulse === 2;
      wire.lobbyPulse = wire.phasePulse || (wire.compact && decoded.lobbyPulse === 1);
      wire.seen = now;
      ws.serializeAttachment(wire);
      const data = object(decoded.body ?? {});
      if (action === "score" && data.status === "playing" && now - wire.lastScoreAt < 140) {
        throw new HttpError(429, "Score rate exceeded.");
      }
      const changed = await this.apply(room, wire.key, action, data, now);
      if (action === "score" && changed) wire.lastScoreAt = now;
      wire.round = room.round;
      wire.sequence = member.sequence;
      wire.score = member.gameScore;
      ws.serializeAttachment(wire);
      const update = action === "score" && data.status === "playing" && !member.finished && !member.abandoned &&
        member.gameScore && room.phase === "playing" ? member : undefined;
      const heartbeat = !changed && (action === "state" || action === "ping");
      this.sendSnapshot(ws, wire, room, id, update ?? (heartbeat ? null : undefined));
      if (changed) this.broadcast(room, ws, update);
    } catch (error) {
      const failure = error instanceof HttpError ? error : new HttpError(error instanceof SyntaxError ? 400 : 503,
        error instanceof SyntaxError ? "Invalid JSON." : "Room service temporarily unavailable.");
      const idempotent = failure.status === 401;
      try { ws.send(JSON.stringify({ id, status: failure.status, error: failure.message })); } catch { /* closed */ }
      if (idempotent) ws.close(4001, "Membership expired");
    }
  }

  webSocketClose(ws: WebSocket, code: number, _reason: string, _clean: boolean) {
    try { ws.close(code === 1006 ? 1000 : code); } catch { /* closed */ }
    if (this.state) this.broadcast(this.state, ws);
  }

  webSocketError(ws: WebSocket) {
    console.warn("socket_error", this.state?.code);
    try { ws.close(1011, "Transport error"); } catch { /* closed */ }
    if (this.state) this.broadcast(this.state, ws);
  }

  private async apply(room: State, key: string, action: string, data: Record<string, unknown>, now: number) {
    if (this.advance(room, now)) {
      await this.persist(room, true);
      this.broadcast(room);
    }
    const member = this.authenticate(this.requireRoom(), key, now);
    let changed = false;
    let durable = false;
    let listed = false;
    switch (action) {
      case "state":
      case "ping": break;
      case "nominate": {
        if (room.roomType !== "random" || room.phase !== "lobby") throw new HttpError(409, "本轮谱面已锁定。");
        if (data.vote === "pass" || data.vote === "undo") {
          if (data.vote === "pass") member.nomination = { playerId: member.id, abstained: true };
          else if (member.nomination && "abstained" in member.nomination) delete member.nomination;
          changed = durable = true;
          break;
        }
        const title = text(data.title, 80);
        const difficulty = String(data.difficulty);
        if (!title || !isHash(data.chartHash) || !/^[1-7]$/.test(difficulty)) {
          throw new HttpError(400, "无效的谱面提名。");
        }
        const thumbnail = typeof data.thumbnail === "string" && data.thumbnail.length <= 4800 &&
          /^[A-Za-z0-9+/]+={0,2}$/.test(data.thumbnail) ? data.thumbnail : undefined;
        member.nomination = { playerId: member.id, title, chartHash: data.chartHash, difficulty, thumbnail };
        changed = durable = true;
        break;
      }
      case "draw": {
        this.hostLobby(room, key);
        if (room.roomType !== "random") throw new HttpError(409, "当前房间未启用随机选谱。");
        const active = Object.entries(room.players).filter(([id, p]) => this.connected(id, p, now));
        if (active.length !== Object.values(room.players).filter(p => !p.departed).length ||
            active.some(([, p]) => !p.nomination)) throw new HttpError(409, "请等待所有玩家在线并选谱或弃票。");
        const candidates = active.flatMap(([, p]) =>
          p.nomination && !("abstained" in p.nomination) ? [p.nomination] : []);
        if (!candidates.length) throw new HttpError(409, "至少需要一人选谱。");
        const random = new Uint32Array(1);
        const ceiling = 2 ** 32 - (2 ** 32 % candidates.length);
        do { crypto.getRandomValues(random); } while (random[0] >= ceiling);
        const winner = candidates[random[0] % candidates.length];
        room.draw = { candidates, winnerId: winner.playerId, revealAt: now + DRAW_ANIMATION };
        room.participants = active.map(([id]) => id);
        room.round++;
        room.chart = null;
        room.slot = "";
        room.phase = "drawing";
        room.deadline = now + DRAW_UPLOAD_LIMIT;
        delete room.roundError;
        for (const [id, p] of Object.entries(room.players)) {
          reset(p);
          p.ready = room.participants.includes(id);
        }
        changed = durable = listed = true;
        break;
      }
      case "ready":
        if (room.roomType === "random" || room.phase !== "lobby" || !room.chart || room.chart.expiry <= now ||
            data.chartId !== this.chartId(room)) {
          throw new HttpError(409, "Chart changed or expired.");
        }
        member.ready = data.ready === true;
        changed = durable = true;
        break;
      case "start":
        this.hostLobby(room, key);
        if (room.roomType === "random" || !room.chart || room.chart.expiry - now < MAX_ROUND || data.chartId !== this.chartId(room) ||
            !member.ready || !this.connected(key, member, now)) throw new HttpError(409, "The host must prepare first.");
        const members = Object.entries(room.players).filter(([, p]) => !p.departed);
        if (members.some(([id, p]) => !p.ready || !this.connected(id, p, now))) {
          throw new HttpError(409, "请等待所有玩家在线并准备。");
        }
        room.participants = members.map(([id]) => id);
        room.round++;
        delete room.roundError;
        room.phase = "loading";
        room.deadline = now + MINUTE;
        for (const p of Object.values(room.players)) reset(p);
        changed = durable = listed = true;
        break;
      case "loaded": {
        if (data.round !== room.round || data.chartId !== this.chartId(room) || !this.inRound(room, key) ||
            !["loading", "scheduled"].includes(room.phase) || member.abandoned) throw new HttpError(409, "Round is stale.");
        if (typeof data.leadInMs !== "number" || !Number.isFinite(data.leadInMs) ||
            data.leadInMs < 0 || data.leadInMs > 25_000) throw new HttpError(400, "Invalid lead-in.");
        member.loaded = true;
        member.leadIn = Math.ceil(data.leadInMs);
        const players = this.roundPlayers(room).map(([, p]) => p);
        if (!room.draw && room.phase === "loading" && players.every(p => p.loaded)) this.scheduleRound(room, players, now);
        changed = durable = true;
        break;
      }
      case "score": {
        if (this.hasResult(room, member, data.round)) break;
        if (data.round !== room.round || !this.inRound(room, key) ||
            (room.phase !== "playing" && data.status !== "abandoned")) {
          throw new HttpError(409, "Score belongs to another round.");
        }
        const sequence = Number(data.sequence);
        if (!Number.isSafeInteger(data.sequence) || sequence < 1 || sequence > 1_000_000) throw new HttpError(400, "Invalid sequence.");
        if (sequence <= member.sequence || member.finished || member.abandoned) break;
        if (data.status !== "playing" && data.status !== "finished" && data.status !== "abandoned") {
          throw new HttpError(400, "Invalid score state.");
        }
        if (data.status !== "abandoned" || data.gameScore) member.gameScore = scoreFrom(data.gameScore);
        member.sequence = sequence;
        member.finished = data.status === "finished";
        member.abandoned = data.status === "abandoned";
        changed = true;
        durable ||= member.finished || member.abandoned;
        break;
      }
      case "again":
        if (this.hasResult(room, member, data.round)) {
          if (member.acknowledgedRound === data.round) break;
          member.acknowledgedRound = room.lastResult?.round;
        } else {
          if (data.round !== room.round || !this.inRound(room, key) || (!member.finished && !member.abandoned)) {
            throw new HttpError(409, "This player is still playing.");
          }
          if (member.returned) break;
          member.returned = true;
        }
        changed = durable = true;
        break;
      case "transferHost": {
        if (room.host !== key || room.phase !== "lobby") {
          throw new HttpError(403, "Only the host in the lobby may transfer the room.");
        }
        const target = Object.entries(room.players).find(([id, p]) => p.id === data.playerId && this.connected(id, p, now));
        if (!target) throw new HttpError(409, "The new host must be connected.");
        if (target[0] === key) break;
        room.host = target[0];
        changed = durable = true;
        break;
      }
      case "hostPolicy":
        if (room.host !== key || room.phase !== "lobby" || room.roomType) {
          throw new HttpError(403, "Only the host in the lobby may change host rotation.");
        }
        if (data.policy !== "fixed" && data.policy !== "winner" && data.policy !== "rotation") {
          throw new HttpError(400, "Invalid host policy.");
        }
        if ((room.hostPolicy ?? "fixed") === data.policy) break;
        room.hostPolicy = data.policy;
        changed = durable = true;
        break;
      case "chat": {
        const message = text(data.text, CHAT_MAX_LENGTH);
        if (!message) throw new HttpError(400, "Enter a message.");
        room.chat ??= [];
        room.chat.push({ id: crypto.randomUUID(), playerId: member.id, name: member.name, text: message, at: now });
        if (room.chat.length > CHAT_HISTORY) room.chat.shift();
        changed = durable = true;
        break;
      }
      case "kick":
        this.hostLobby(room, key);
        for (const [id, p] of Object.entries(room.players)) if (id !== key && p.id === data.playerId) {
          this.depart(room, id, p);
          changed = durable = listed = true;
          break;
        }
        break;
      case "leave":
        this.depart(room, key, member);
        console.log("member_left", { room: room.code });
        changed = durable = listed = true;
        break;
      case "finish":
        if (room.host !== key || room.phase !== "playing") throw new HttpError(403, "Only the host may finish this round.");
        for (const [, p] of this.roundPlayers(room)) if (!p.finished) p.abandoned = true;
        changed = durable = true;
        break;
      default: throw new HttpError(400, "Unknown room action.");
    }
    const oldPhase = room.phase;
    const advanced = this.advance(room, now);
    if (durable || advanced) await this.persist(room, listed || oldPhase !== room.phase);
    return changed || advanced;
  }

  private depart(room: State, key: string, member: Player, now = Date.now()) {
    if (room.phase === "lobby") delete room.players[key];
    else {
      member.departed = true;
      member.abandoned ||= !member.finished;
    }
    if (room.host === key) {
      const remaining = Object.entries(room.players).filter(([, p]) => !p.departed);
      room.host = (remaining.find(([id, p]) => this.connected(id, p, now)) ?? remaining[0])?.[0] ?? "";
    }
    for (const ws of this.ctx.getWebSockets(key)) {
      try { ws.close(4001, "Membership ended"); } catch { /* closed */ }
    }
  }

  private connected(key: string, member: Player, now: number) {
    return !member.departed && now - member.seen < GRACE && this.ctx.getWebSockets(key).some(ws => ws.readyState === 1);
  }

  private inRound(room: State, key: string) {
    return room.phase !== "lobby" && (room.participants?.includes(key) ?? Object.hasOwn(room.players, key));
  }

  private roundPlayers(room: State) {
    return Object.entries(room.players).filter(([id]) => this.inRound(room, id));
  }

  private hasResult(room: State, member: Player, round: unknown) {
    return room.lastResult?.round === round && room.lastResult?.players.some(p => p.id === member.id) === true;
  }

  private scheduleRound(room: State, players: Player[], now: number) {
    room.startAt = now + 3000 + Math.max(...players.map(p => p.leadIn));
    room.phase = "scheduled";
    room.deadline = room.startAt;
    console.log("round_scheduled", { room: room.code, round: room.round });
  }

  private advanceDraw(room: State, now: number) {
    if (!room.draw) return;
    const players = this.roundPlayers(room);
    if (room.phase === "drawing") {
      if (room.chart && now >= room.draw.revealAt) {
        room.phase = "loading";
        room.deadline = now + DRAW_UPLOAD_LIMIT;
      } else if (!room.chart && (now >= room.deadline ||
          !players.some(([, p]) => p.id === room.draw?.winnerId && !p.departed && now - p.seen < GRACE))) {
        room.roundError = "中签玩家未能交付谱包，本轮已结束。";
        room.phase = "results";
      }
    }
    if (room.phase === "loading") {
      const active = players.filter(([, p]) => !p.departed && !p.abandoned && now - p.seen < GRACE);
      if (!active.length || now >= room.deadline || active.every(([, p]) => p.loaded)) {
        const loaded = active.filter(([, p]) => p.loaded);
        if (loaded.length) {
          room.participants = loaded.map(([id]) => id);
          for (const [id, p] of players) p.ready = room.participants.includes(id);
          this.scheduleRound(room, loaded.map(([, p]) => p), now);
        } else {
          room.roundError = "本轮没有玩家成功加载谱面。";
          room.phase = "results";
        }
      }
    }
  }

  private settle(room: State, now: number) {
    const players = this.roundPlayers(room);
    if (!room.draw || !room.roundError) room.lastResult = {
      round: room.round, song: this.song(room), players: players.map(([id, p]) => this.publicPlayer(room, id, p, now)),
      roundError: room.roundError
    };
    if (!room.roundError && room.lastResult?.round === room.round) {
      room.history = [room.lastResult, ...(room.history ?? []).filter(r => r.round !== room.round)].slice(0, 10);
      const finished = players.filter(([, p]) => p.finished && !p.abandoned).map(([, p]) => ({ id: p.id, name: p.name }));
      if (players.length >= 2 && finished.length && room.chart) {
        room.statsId ??= players[0][1].id;
        this.enqueueStat(room.chart, { kind: "round", roomId: room.statsId, round: room.round, at: now, players: finished });
      }
    }
    if (!room.roundError && room.hostPolicy === "winner") {
      const winner = players.filter(([id, p]) => p.finished && this.connected(id, p, now))
        .sort(([, a], [, b]) => Number(b.gameScore?.achievement ?? 0) - Number(a.gameScore?.achievement ?? 0) ||
          Number(b.gameScore?.dxScore ?? 0) - Number(a.gameScore?.dxScore ?? 0))[0];
      if (winner) room.host = winner[0];
    }
    if (!room.roundError && room.hostPolicy === "rotation") {
      const members = Object.entries(room.players);
      const index = members.findIndex(([id]) => id === room.host);
      const next = [...members.slice(index + 1), ...members.slice(0, index)]
        .find(([id, p]) => this.connected(id, p, now));
      if (next) room.host = next[0];
    }
    room.phase = "lobby";
    room.startAt = null;
    room.deadline = 0;
    delete room.participants;
    if (!room.draw) delete room.roundError;
    if (room.draw) { room.chart = null; room.slot = ""; delete room.draw; }
    for (const [id, member] of Object.entries(room.players)) {
      delete member.nomination;
      if (member.departed) delete room.players[id];
      else { reset(member); member.ready = false; }
    }
  }

  private advance(room: State, now: number) {
    const oldPhase = room.phase;
    let changed = false;
    if (room.phase === "scheduled" && now >= room.deadline) {
      room.phase = "playing";
      room.deadline = (room.startAt ?? now) + MAX_ROUND;
    }
    for (const [key, member] of Object.entries(room.players)) {
      if (!member.departed && (member.expiry <= now || now - member.seen > IDLE)) {
        this.depart(room, key, member, now);
        changed = true;
      }
    }
    this.advanceDraw(room, now);
    const players = this.roundPlayers(room).map(([, p]) => p);
    if (!room.draw && (room.phase === "loading" || room.phase === "scheduled") &&
        (players.some(p => p.abandoned || p.departed) || room.phase === "loading" && now >= room.deadline)) {
      room.roundError = "A player could not finish loading the round.";
      for (const member of players) { member.abandoned = true; member.returned = true; }
      room.phase = "results";
    }
    if (room.phase === "playing") {
      for (const member of players) {
        if (!member.finished && !member.abandoned && (now >= room.deadline || now - member.seen > GRACE)) {
          member.abandoned = true;
          changed = true;
        }
      }
      if (players.every(p => p.finished || p.abandoned)) {
        room.phase = "results";
        console.log("round_results", { room: room.code, round: room.round });
      }
    }
    if (room.phase === "results") this.settle(room, now);
    return changed || oldPhase !== room.phase;
  }

  private chartId(room: State) { return room.chart ? room.chart.id + ":" + room.slot : ""; }

  private song(room: State): RoomSong | undefined {
    const chart = room.chart;
    return chart ? { id: chart.id, identity: chart.identity, chartHash: chart.chartHash, title: text(chart.title, 80), artist: text(chart.artist, 80),
      hasCover: chart.hasCover, options: chart.options, difficulty: room.slot, bytes: chart.bytes } : undefined;
  }

  private publicPlayer(room: State, key: string, p: Player, now: number): RoomPlayer {
    return { id: p.id, name: p.name, ready: p.ready, loaded: p.loaded, connected: this.connected(key, p, now),
      finished: p.finished, abandoned: p.abandoned, returned: p.returned, departed: p.departed,
      inRound: this.inRound(room, key), gameScore: p.gameScore };
  }

  private snapshot(room: State, key: string) {
    const now = Date.now();
    this.serial = Math.max(this.serial + 1, now * 1000);
    const member = room.players[key];
    const last = room.lastResult;
    // Older clients open results based on the phase alone. Project their archived round until they return.
    const legacyResult = room.phase === "lobby" && member && !member.roomControls && last?.round === room.round &&
      member.acknowledgedRound !== last.round && last.players.some(p => p.id === member.id && !p.returned) ? last : undefined;
    const legacySpectator = room.phase !== "lobby" && member && !member.roomControls && !this.inRound(room, key);
    return { snapshot: this.serial, code: room.code, you: member?.id, serverNow: now,
      host: room.players[room.host]?.id, phase: legacyResult ? "results" : legacySpectator ? "lobby" : room.phase,
      round: room.round, startAt: legacySpectator ? null : room.startAt, cloud: true, individualReturn: true, roomControls: true,
      hostPolicy: room.hostPolicy ?? "fixed", chat: room.chat ?? [], lastResult: last, history: room.history ?? [],
      roomType: room.roomType, draw: room.draw,
      nominations: room.roomType === "random" ? Object.values(room.players).flatMap(p =>
        !p.departed && p.nomination ? [p.nomination] : []) : undefined,
      roundError: (last?.round === room.round && !member?.roomControls) ? last.roundError : room.roundError,
      chartId: legacyResult?.song ? legacyResult.song.id + ":" + legacyResult.song.difficulty : this.chartId(room),
      song: legacyResult?.song ?? this.song(room),
      players: legacyResult?.players ?? Object.entries(room.players).map(([id, p]) => this.publicPlayer(room, id, p, now))
    };
  }

  // Scores and explicitly negotiated idle heartbeats use an ordered socket and a phase-specific
  // baseline. A reconnect, phase/round change, action or periodic refresh sends a full snapshot.
  private presence(room: State, now: number) {
    return Object.entries(room.players).map(([key, p]) => p.id + (this.connected(key, p, now) ? "+" : "-")).join(",");
  }

  private sendSnapshot(ws: WebSocket, wire: Attachment, room: State, id?: number, update?: Player | null) {
    const now = Date.now();
    const canPulse = room.phase === "lobby" ? wire.lobbyPulse : wire.phasePulse;
    const compactUpdate = room.phase === "playing" ? update !== undefined : canPulse && update === null;
    if (wire.compact && compactUpdate && wire.fullPhase === room.phase && wire.fullRound === room.round &&
        wire.fullAt && now >= wire.fullAt && now - wire.fullAt < 30_000 &&
        wire.presence === this.presence(room, now)) {
      this.serial = Math.max(this.serial + 1, now * 1000);
      const delta: (number | boolean | string)[] = [room.round, this.serial, now];
      if (update?.gameScore) {
        delta.push(update.id);
        for (const field of scoreFields) delta.push(update.gameScore[field] ?? (field === "fc" || field === "ap" ? false : 0));
      }
      ws.send(JSON.stringify({ id, delta }));
      return;
    }
    const snapshot = this.snapshot(room, wire.key);
    ws.send(JSON.stringify({ id, room: snapshot }));
    if (wire.compact || wire.fullAt) {
      // An older spectator can see a different phase. Never base patches on that projection.
      const eligible = wire.compact && snapshot.phase === room.phase && (room.phase === "playing" || canPulse);
      wire.fullPhase = eligible ? room.phase : undefined;
      wire.fullRound = eligible ? room.round : undefined;
      wire.fullAt = eligible ? now : undefined;
      wire.presence = eligible ? this.presence(room, now) : undefined;
      ws.serializeAttachment(wire);
    }
  }

  private broadcast(room: State, except?: WebSocket, update?: Player) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === except || ws.readyState !== 1) continue;
      const wire = ws.deserializeAttachment() as Attachment;
      if (!room.players[wire.key] || room.players[wire.key].departed) continue;
      try { this.sendSnapshot(ws, wire, room, undefined, update); } catch { /* transport closes separately */ }
    }
  }

  private async persist(room: State, listed = false) {
    save(this.ctx, room);
    const active = Object.values(room.players).filter(p => !p.departed);
    if (!active.length) {
      await this.ctx.storage.setAlarm(Date.now() + 100);
      return;
    }
    const timer = await this.ctx.storage.getAlarm();
    const next = Math.min(room.deadline || Infinity, Date.now() + 15_000);
    if (timer === null || timer > next) await this.ctx.storage.setAlarm(next);
    if (listed && this.state === room) {
      this.lastLobbyPublish = Date.now();
      await registry(this.env, "listing", { code: room.code, listing: {
        roomType: room.roomType ?? room.hostPolicy ?? "fixed", expiry: this.lastLobbyPublish + SESSION, players: active.length, phase: room.phase,
        title: text(room.chart?.title, 80), locked: !!room.password, chartHash: room.chart?.chartHash ?? null
      } });
    }
  }

  async alarm() {
    if (this.report) this.ctx.waitUntil(this.flushStats());
    const room = this.state;
    if (!room) return;
    const changed = this.advance(room, Date.now());
    if (!Object.values(room.players).some(p => !p.departed)) {
      await registry(this.env, "remove", { code: room.code });
      this.state = null;
      save(this.ctx, null);
      console.log("room_destroyed", { room: room.code });
      return;
    }
    if (changed) {
      await this.persist(room, true);
      this.broadcast(room);
    }
    await this.ctx.storage.setAlarm(Math.min(
      ["loading", "scheduled", "playing"].includes(room.phase) ? room.deadline : Infinity,
      Date.now() + (room.phase === "playing" ? 15_000 : 60_000)));
  }
}
