import type { Env, Chart } from "./common.ts";
import { errorResponse, HttpError, isHash, json, limit, load, readJson, save, token } from "./common.ts";

export type StoredChart = Chart & { objectKey: string; storedBytes: number };
interface Reservation { bytes: number; expiry: number; owner: string; }
interface Listing { roomType?: string; expiry: number; players: number; phase: string; title: string; locked: boolean; }
interface Counters { day: number; rooms: number; uploads: number; bytes: number; downloads: number; }
interface DirectoryState {
  rooms: Record<string, Listing>;
  charts: Record<string, StoredChart>;
  reserves: Record<string, Reservation>;
  rates: Record<string, { until: number; count: number }>;
  usage: Counters;
}

const MINUTE = 60_000;

export class RoomDirectory {
  private readonly state: DirectoryState;
  constructor(private readonly ctx: DurableObjectState, private readonly env: Env) {
    this.state = load<DirectoryState>(ctx, {
      rooms: {}, charts: {}, reserves: {}, rates: {}, usage: { day: -1, rooms: 0, uploads: 0, bytes: 0, downloads: 0 }
    });
  }

  async fetch(request: Request) {
    try {
      const action = new URL(request.url).pathname.slice(1);
      const input = await readJson(request);
      const now = Date.now();
      const day = Math.floor(now / 86_400_000);
      if (day !== this.state.usage.day) this.state.usage = { day, rooms: 0, uploads: 0, bytes: 0, downloads: 0 };
      const result = this.handle(action, input, now);
      if (action !== "list" && action !== "lookup" && action !== "exists" && action !== "stat-previews") {
        save(this.ctx, this.state);
        if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(now + MINUTE);
      }
      return json(result);
    } catch (error) { return errorResponse(error); }
  }

  private handle(action: string, input: Record<string, unknown>, now: number): unknown {
    const { rooms, charts, reserves, usage } = this.state;
    const code = String(input.code ?? "");
    const hash = String(input.chartHash ?? "");
    // An internal directory operation only. Never return room identifiers or a ZIP to statistics.
    if (action === "stat-previews") {
      if (!Array.isArray(input.identities) || input.identities.length > 50) throw new HttpError(400, "Invalid page.");
      const wanted = new Set(input.identities);
      const items: Record<string, { levels: Chart["options"]; cover: string | null; expiry: number }> = {};
      for (const chart of Object.values(charts)) {
        const id = chart.identity;
        if (!id || !wanted.has(id) || chart.expiry <= now || items[id]?.cover) continue;
        items[id] = { levels: chart.options, cover: chart.hasCover ? chart.objectKey : null, expiry: chart.expiry };
      }
      return items;
    }
    if (action === "list") {
      return { rooms: Object.entries(rooms)
        .filter(([, room]) => room.expiry > now && room.phase === "lobby" && !room.locked && room.players > 0 &&
          room.players < limit(this.env, "MAX_PLAYERS", 4, 8))
        .slice(0, 20).map(([roomCode, room]) => ({ code: roomCode, roomType: room.roomType, players: room.players, title: room.title })) };
    }
    if (action === "exists") return { exists: Object.hasOwn(rooms, code) && rooms[code].expiry > now };
    if (action === "create") {
      if (this.env.ALLOW_CREATE === "false") throw new HttpError(503, "Room creation is disabled.");
      if (usage.rooms >= limit(this.env, "MAX_ROOMS_PER_DAY", 500) ||
          Object.values(rooms).filter(room => room.expiry > now).length >= limit(this.env, "MAX_ACTIVE_ROOMS", 100, 200)) {
        throw new HttpError(429, "Room quota reached.");
      }
      this.rate("create:" + input.source, 5, 10 * MINUTE, now);
      for (let attempt = 0; attempt < 32; attempt++) {
        const newCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10_000).padStart(4, "0");
        if (Object.hasOwn(rooms, newCode)) continue;
        rooms[newCode] = { expiry: now + 4 * MINUTE, players: 0, phase: "lobby", title: "", locked: true };
        usage.rooms++;
        return { code: newCode };
      }
      throw new HttpError(503, "Could not allocate a room code.");
    }
    if (action === "listing") {
      const room = rooms[code];
      if (room) Object.assign(room, input.listing as Listing);
      return {};
    }
    if (action === "remove") {
      delete rooms[code];
      return {};
    }
    if (action === "join") {
      this.rate("join:" + input.source, 20, MINUTE, now);
      return {};
    }
    if (action === "lookup") {
      return { chart: isHash(hash) && charts[hash]?.expiry > now ? charts[hash] : null };
    }
    if (action === "download") {
      if (usage.downloads >= limit(this.env, "MAX_DOWNLOADS_PER_DAY", 5000)) {
        throw new HttpError(429, "Daily download quota reached.");
      }
      this.rate("download:" + input.source, 60, MINUTE, now);
      usage.downloads++;
      return {};
    }
    if (action === "reserve") {
      const bytes = Number(input.bytes);
      const owner = String(input.owner);
      if (this.env.ALLOW_UPLOADS === "false") throw new HttpError(503, "Uploads are disabled.");
      if (Object.values(reserves).some(entry => entry.owner === owner && entry.expiry > now) ||
          Object.keys(reserves).length >= 4) throw new HttpError(429, "An upload is already in progress.");
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > limit(this.env, "MAX_PACKAGE_BYTES", 25_165_824, 50_000_000) ||
          usage.uploads >= limit(this.env, "MAX_UPLOADS_PER_DAY", 300) ||
          usage.bytes + bytes > limit(this.env, "MAX_UPLOAD_BYTES_PER_DAY", 1_000_000_000)) {
        throw new HttpError(429, "Daily upload quota reached.");
      }
      const stored = Object.values(charts).reduce((sum, chart) => sum + chart.storedBytes, 0);
      const reserved = Object.values(reserves).reduce((sum, entry) => sum + entry.bytes, 0);
      if (stored + reserved + bytes + 4_194_304 > limit(this.env, "MAX_STORAGE_BYTES", 8_000_000_000)) {
        throw new HttpError(429, "Cloud chart storage quota reached.");
      }
      this.rate("upload:" + input.source, 8, MINUTE, now);
      const key = token();
      reserves[key] = { bytes: bytes + 4_194_304, owner, expiry: now + 3 * MINUTE };
      usage.uploads++;
      usage.bytes += bytes;
      return { key };
    }
    if (action === "commit") {
      const key = String(input.key);
      const chart = input.chart as StoredChart;
      const reservation = reserves[key];
      if (!reservation || reservation.expiry <= now || !isHash(chart.chartHash) ||
          chart.objectKey !== key || chart.storedBytes > reservation.bytes) throw new HttpError(409, "Upload reservation expired.");
      const existing = charts[chart.chartHash];
      if (existing) {
        if (existing.expiry <= now) throw new HttpError(409, "Previous copy is expiring. Try again shortly.");
        return { chart: existing, retained: false };
      }
      charts[chart.chartHash] = chart;
      delete reserves[key];
      console.log("chart_stored", { bytes: chart.storedBytes });
      return { chart, retained: true };
    }
    if (action === "release") {
      delete reserves[String(input.key)];
      return {};
    }
    throw new HttpError(404, "Unknown directory action.");
  }

  private rate(key: string, maximum: number, window: number, now: number) {
    const rates = this.state.rates;
    let rate = rates[key];
    if (!rate || rate.until <= now) {
      for (const [id, entry] of Object.entries(rates)) if (entry.until <= now) delete rates[id];
      if (Object.keys(rates).length >= 2048) throw new HttpError(429, "Service is busy.");
      rate = rates[key] = { until: now + window, count: 0 };
    }
    if (rate.count >= maximum) {
      console.warn("rate_limited", key.split(":")[0]);
      throw new HttpError(429, "Too many requests. Try again later.");
    }
    rate.count++;
  }

  async alarm() {
    const now = Date.now();
    for (const [id, room] of Object.entries(this.state.rooms)) if (room.expiry <= now) delete this.state.rooms[id];
    for (const [id, rate] of Object.entries(this.state.rates)) if (rate.until <= now) delete this.state.rates[id];
    const evictions = [
      ...Object.entries(this.state.reserves).filter(([, r]) => r.expiry <= now).map(([key]) => ({ key, hash: "" })),
      ...Object.entries(this.state.charts).filter(([, c]) => c.expiry <= now).map(([hash, chart]) => ({ key: chart.objectKey, hash }))
    ].slice(0, 100);
    for (const { key, hash } of evictions) {
      await this.env.CHARTS.delete([key + "/package", key + "/cover"]);
      if (hash) delete this.state.charts[hash];
      else delete this.state.reserves[key];
      save(this.ctx, this.state);
    }
    save(this.ctx, this.state);
    if (Object.keys(this.state.rooms).length || Object.keys(this.state.charts).length ||
        Object.keys(this.state.reserves).length || Object.keys(this.state.rates).length) {
      await this.ctx.storage.setAlarm(now + MINUTE);
    }
  }
}
