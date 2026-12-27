import type { Env, Chart } from "./common.ts";
import { errorResponse, HttpError, isHash, json, limit, load, readJson, save, token } from "./common.ts";

export type StoredChart = Chart & { objectKey: string; storedBytes: number; lastUsedAt?: number };
interface Reservation { bytes: number; expiry: number; owner: string; }
interface Listing { roomType?: string; expiry: number; players: number; phase: string; title: string; locked: boolean; chartHash?: string | null; }
interface Counters { day: number; rooms: number; uploads: number; bytes: number; downloads: number; }
interface DirectoryState {
  rooms: Record<string, Listing>;
  charts: Record<string, StoredChart>;
  reserves: Record<string, Reservation>;
  rates: Record<string, { until: number; count: number }>;
  usage: Counters;
  // Detached, immutable object keys. Keep them across restarts until the bucket confirms deletion.
  pendingDeletes?: Record<string, number>;
}

const MINUTE = 60_000;
const COVER_RESERVE = 4_194_304;
const BATCH = 100;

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
      const reclaimed: string[] = [];
      const result = this.handle(action, input, now, reclaimed);
      if (action !== "list" && action !== "exists" && action !== "stat-previews" &&
          (action !== "lookup" || (result as { chart: unknown }).chart)) {
        save(this.ctx, this.state);
        if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(now + MINUTE);
      }
      if (reclaimed.length) {
        // The detached objects cannot be selected while the storage request is in flight.
        try {
          await this.erase(reclaimed);
          console.log("room_cache_reclaimed", { count: reclaimed.length });
        } catch {
          const key = (result as { key: string }).key;
          if (this.state.reserves[key]) {
            delete this.state.reserves[key];
            if (this.state.usage.day === day) {
              this.state.usage.uploads--;
              this.state.usage.bytes -= Number(input.bytes);
            }
            save(this.ctx, this.state);
          }
          throw new HttpError(503, "Room cache cleanup pending. Try again shortly.");
        }
      }
      return json(result);
    } catch (error) { return errorResponse(error); }
  }

  private handle(action: string, input: Record<string, unknown>, now: number, reclaimed: string[]): unknown {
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
        rooms[newCode] = { expiry: now + 4 * MINUTE, players: 0, phase: "lobby", title: "", locked: true, chartHash: null };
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
      const chart = isHash(hash) && charts[hash]?.expiry > now ? charts[hash] : null;
      if (chart) this.touchSelection(chart, now);
      return { chart };
    }
    if (action === "download") {
      if (usage.downloads >= limit(this.env, "MAX_DOWNLOADS_PER_DAY", 5000)) {
        throw new HttpError(429, "Daily download quota reached.");
      }
      this.rate("download:" + input.source, 60, MINUTE, now);
      if (isHash(hash) && charts[hash]) charts[hash].lastUsedAt = now;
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
      const victims = this.planSpace(bytes + COVER_RESERVE, now);
      this.rate("upload:" + input.source, 8, MINUTE, now);
      const key = token();
      // Validate the entire reservation, including rate limits, before dropping a single entry.
      for (const victim of victims) reclaimed.push(this.detach(victim));
      reserves[key] = { bytes: bytes + COVER_RESERVE, owner, expiry: now + 3 * MINUTE };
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
        this.touchSelection(existing, now);
        return { chart: existing, retained: false };
      }
      chart.lastUsedAt = now;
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

  private touchSelection(chart: StoredChart, now: number) {
    chart.lastUsedAt = now;
    // A cached song selected near expiry must still cover the room's four-hour session.
    const ttl = limit(this.env, "CHART_TTL_SECONDS", 86_400, 172_800) * 1000;
    chart.expiry = Math.max(chart.expiry, now + Math.min(ttl, 4 * 60 * MINUTE));
  }

  private inUse(now: number) {
    return new Set(Object.values(this.state.rooms).filter(room => room.expiry > now).map(room => room.chartHash));
  }

  private planSpace(bytes: number, now: number): string[] {
    const { charts, reserves, pendingDeletes } = this.state;
    const capacity = limit(this.env, "MAX_STORAGE_BYTES", 8_000_000_000);
    const held = Object.values(reserves).reduce((n, r) => n + r.bytes, 0);
    const pending = Object.values(pendingDeletes ?? {}).reduce((n, size) => n + size, 0);
    const entries = Object.entries(charts);
    let needed = bytes + held + pending + entries.reduce((n, [, c]) => n + c.storedBytes, 0) - capacity;
    if (needed <= 0) return [];
    if (pending) throw new HttpError(503, "Room cache cleanup pending. Try again shortly.");
    const active = this.inUse(now);
    const ttl = limit(this.env, "CHART_TTL_SECONDS", 86_400, 172_800) * 1000;
    const last = (c: StoredChart) => c.lastUsedAt ?? c.expiry - ttl;
    // An older room listing may lack its selection. Wait for its next update.
    const candidates = entries.filter(([hash, c]) => !active.has(hash) &&
      (c.expiry <= now || (!active.has(undefined) && last(c) <= now - 2 * MINUTE)));
    candidates.sort(([, a], [, b]) => Number(a.expiry > now) - Number(b.expiry > now) || last(a) - last(b));
    const victims: string[] = [];
    for (const [hash, c] of candidates) {
      victims.push(hash);
      needed -= c.storedBytes;
      if (needed <= 0) return victims;
    }
    throw new HttpError(429, "Cloud chart storage quota reached.");
  }

  private detach(hash: string) {
    const chart = this.state.charts[hash];
    (this.state.pendingDeletes ??= {})[chart.objectKey] = chart.storedBytes;
    delete this.state.charts[hash];
    return chart.objectKey;
  }

  private async erase(keys: string[]) {
    for (let i = 0; i < keys.length; i += BATCH) {
      const batch = keys.slice(i, i + BATCH);
      await this.env.CHARTS.delete(batch.flatMap(key => [key + "/package", key + "/cover"]));
      for (const key of batch) delete this.state.pendingDeletes![key];
      save(this.ctx, this.state);
    }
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
    const pending = this.state.pendingDeletes ??= {};
    for (const [key, r] of Object.entries(this.state.reserves)) {
      if (r.expiry > now) continue;
      pending[key] = r.bytes;
      delete this.state.reserves[key];
    }
    const active = this.inUse(now);
    for (const [hash, chart] of Object.entries(this.state.charts)) {
      if (chart.expiry <= now && !active.has(hash)) this.detach(hash);
    }
    const keys = Object.keys(pending).slice(0, BATCH);
    save(this.ctx, this.state);
    if (keys.length || Object.keys(this.state.rooms).length || Object.keys(this.state.charts).length ||
        Object.keys(this.state.reserves).length || Object.keys(this.state.rates).length) {
      await this.ctx.storage.setAlarm(now + MINUTE);
    }
    if (keys.length) {
      try { await this.erase(keys); }
      catch { console.warn("room_cache_cleanup_retry", { count: keys.length }); }
    }
  }
}
