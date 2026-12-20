import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const retention = 30 * 86400_000;
const roomEvents = /^(room_created|member_joined|chart_uploaded|round_scheduled|round_results|member_left|room_destroyed)(?: |$)/;

export class ActivityLog {
  constructor(path, send) {
    this.send = send;
    try {
      this.db = new DatabaseSync(path);
      this.db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, created INTEGER NOT NULL, payload TEXT NOT NULL);`);
      setInterval(() => void this.flush(), 5000).unref();
    } catch (error) {
      this.db = null;
      this.warn(error);
    }
  }

  warn(error) {
    if (Date.now() < this.nextWarning) return;
    this.nextWarning = Date.now() + 60_000;
    console.warn("ADX activity log unavailable", error.code ?? error.name);
  }

  write(kind, event, details) {
    if (!this.db) return;
    try {
      const created = Date.now();
      this.db.prepare("INSERT INTO events(created,payload) VALUES (?,?)").run(created,
        JSON.stringify({ id: randomUUID(), at: new Date(created).toISOString(), kind, event, ...details }));
    } catch (error) {
      this.warn(error);
    }
  }

  room({ message }) {
    const event = roomEvents.exec(message)?.[1];
    const room = /\broom: ['"](\d{4})['"]/.exec(message)?.[1];
    if (!event || !room) return;
    const details = { room };
    for (const key of ["players", "round", "bytes"]) {
      const value = new RegExp(`\\b${key}: (\\d+)`).exec(message)?.[1];
      if (value) details[key] = Number(value);
    }
    this.write("room", event, details);
  }

  async flush() {
    if (this.sending || !this.db) return;
    this.sending = true;
    try {
      this.db.prepare(`DELETE FROM events WHERE created < ? OR seq <= (SELECT max(seq)-20000 FROM events)`)
        .run(Date.now() - retention);
      const rows = this.db.prepare("SELECT seq,payload FROM events ORDER BY seq LIMIT 100").all();
      if (!rows.length) return;
      try {
        await this.send(rows.map(row => JSON.parse(row.payload)));
      } catch {
        return;
      }
      this.db.prepare("DELETE FROM events WHERE seq <= ?").run(rows.at(-1).seq);
    } catch (error) {
      this.warn(error);
    } finally {
      this.sending = false;
    }
  }
}

// Compact daily counters live outside the log spool, which is drained whenever the PC is online.
const dayMs = 86400_000;
const dayOf = ms => Math.floor((ms + 8 * 3600_000) / dayMs);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const identity = /^[a-f0-9]{64}:[a-f0-9]{64}$/;
const hash = /^[a-f0-9]{64}$/;
const label = x => typeof x === "string" ? x.slice(0, 80) : "";

export class PlayStatistics {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS stat_charts (
        id INTEGER PRIMARY KEY, identity TEXT UNIQUE NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stat_intervals (
        day INTEGER NOT NULL, chart INTEGER NOT NULL, downloads INTEGER NOT NULL, oss INTEGER NOT NULL,
        packages INTEGER NOT NULL, plays INTEGER NOT NULL, rounds INTEGER NOT NULL, PRIMARY KEY(day,chart)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS stat_routes (
        day INTEGER NOT NULL, route TEXT NOT NULL, downloads INTEGER NOT NULL, PRIMARY KEY(day,route)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS stat_players (
        day INTEGER NOT NULL, player TEXT NOT NULL, name TEXT NOT NULL, server TEXT NOT NULL,
        rounds INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY(day,player)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS stat_seen (event TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS stat_started (id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS stat_time ON stat_seen(at);`);
    this.db.prepare("INSERT OR IGNORE INTO stat_started VALUES(1,?)").run(Date.now());
    this.since = this.db.prepare("SELECT at FROM stat_started WHERE id=1").get().at;
  }

  record(event, server) {
    const { kind, chart, at } = event;
    const players = event.players ?? [];
    const now = Date.now();
    if (!Number.isSafeInteger(at) || at > now + 300_000 || at < now - 7 * dayMs || !chart) return false;
    if (kind === "download") {
      if (server !== "library" || !["pc", "server"].includes(event.source) || !hash.test(event.chartId)) return false;
    } else {
      if (!["main", "edge"].includes(server) || !["package", "round"].includes(kind) ||
          !identity.test(chart.identity) && !hash.test(chart.chartHash)) return false;
      if (kind === "round") {
        if (!Array.isArray(players) || !players.length || players.length > 8 ||
            players.some(p => !uuid.test(p?.id) || typeof p?.name !== "string" || p.name.length > 18) ||
            new Set(players.map(p => p.id)).size !== players.length ||
            !Number.isSafeInteger(event.round) || event.round < 1 || !uuid.test(event.roomId)) return false;
      } else if (!uuid.test(event.id)) return false;
    }
    const key = identity.test(chart.identity) ? chart.identity :
      kind === "download" ? event.source + ":" + event.chartId : "room:" + chart.chartHash;
    const day = dayOf(at);
    const db = this.db;
    db.exec("BEGIN IMMEDIATE");
    try {
      // Retries use the original room generation and round. Reusing a 4-digit code is safe.
      if (kind !== "download" || event.receipt) {
        const eventId = kind === "round" ? event.roomId + ":" + event.round : event.receipt ?? event.id;
        const inserted = db.prepare("INSERT OR IGNORE INTO stat_seen VALUES (?,?)")
          .run(server + ":" + kind + ":" + eventId, at);
        if (!inserted.changes) { db.exec("COMMIT"); return true; }
        db.prepare("DELETE FROM stat_seen WHERE at < ?").run(now - 8 * dayMs);
      }
      const row = db.prepare(`INSERT INTO stat_charts(identity,title,artist) VALUES (?,?,?)
        ON CONFLICT(identity) DO UPDATE SET title=coalesce(nullif(excluded.title,''),title),
        artist=coalesce(nullif(excluded.artist,''),artist) RETURNING id`)
        .get(key, label(chart.title), label(chart.artist));
      db.prepare(`INSERT INTO stat_intervals VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(day,chart) DO UPDATE SET downloads=downloads+excluded.downloads, oss=oss+excluded.oss,
        packages=packages+excluded.packages, plays=plays+excluded.plays, rounds=rounds+excluded.rounds`)
        .run(day, row.id, Number(kind === "download"), Number(kind === "download" && !!event.receipt &&
          !["cloudflare", "mirror"].includes(event.transport)),
          Number(kind === "package"), kind === "round" ? players.length : 0, Number(kind === "round"));
      if (kind === "download" && event.receipt && ["mirror", "cloudflare"].includes(event.transport)) {
        db.prepare("INSERT INTO stat_routes VALUES(?,?,1) ON CONFLICT(day,route) DO UPDATE SET downloads=downloads+1")
          .run(day, event.transport);
      }
      if (kind === "round") {
        const count = db.prepare(`INSERT INTO stat_players VALUES(?,?,?,?,1,?)
          ON CONFLICT(day,player) DO UPDATE SET rounds=rounds+1,last_at=max(last_at,excluded.last_at)`);
        for (const player of players) count.run(day, server + ":" + player.id, player.name, server, at);
      }
      db.exec("COMMIT");
      return true;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  report(params) {
    const view = params.get("view") || "charts";
    const days = Number(params.get("days") || 0);
    const offset = Number(params.get("offset") || 0);
    const query = (params.get("q") || "").trim();
    const limit = 50;
    const order = params.get("sort") || (view === "charts" ? "plays" : "rounds");
    const options = view === "charts" ? ["plays","downloads","rounds","packages"] : ["rounds","lastAt"];
    if (!["charts","players","names"].includes(view) || ![0,1,7,30].includes(days) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset > 10000000 || query.length > 128 ||
        !options.includes(order)) return null;
    const after = days ? dayOf(Date.now()) - days + 1 : 0;
    const sums = "coalesce(sum(downloads),0) AS downloads, coalesce(sum(oss),0) AS oss, " +
      "coalesce(sum(packages),0) AS packages, coalesce(sum(plays),0) AS plays, coalesce(sum(rounds),0) AS rounds";
    const totals = this.db.prepare("SELECT " + sums + " FROM stat_intervals WHERE day>=?").get(after);
    const byName = view === "names";
    const sql = view === "charts" ? `SELECT c.title,c.artist, substr(c.identity,1,12) AS ref, ${sums}
        FROM stat_intervals i JOIN stat_charts c ON c.id=i.chart WHERE day>=?
        AND instr(lower(c.title || ' ' || c.artist || ' ' || c.identity),lower(?)) GROUP BY c.id`
      : `SELECT name, ${byName ? "count(DISTINCT player) AS sessions" : "server, substr(player,6,8) AS ref"},
        sum(rounds) AS rounds,max(last_at) AS lastAt FROM stat_players WHERE day>=?
        AND instr(lower(name),lower(?)) GROUP BY ${byName ? "name" : "player"}`;
    const total = this.db.prepare("SELECT count(*) AS n FROM (" + sql + ")").get(after, query).n;
    const tie = view === "charts" ? "title,c.id" : byName ? "name" : "name,player";
    const items = this.db.prepare(sql + " ORDER BY " + order + " DESC," + tie + " LIMIT ? OFFSET ?")
      .all(after, query, limit, offset);
    const routes = { mirror: 0, cloudflare: 0, oss: totals.oss };
    for (const row of this.db.prepare("SELECT route, sum(downloads) AS n FROM stat_routes WHERE day>=? GROUP BY route").all(after)) {
      if (row.route === "mirror" || row.route === "cloudflare") routes[row.route] = row.n;
    }
    routes.gateway = totals.downloads - routes.mirror - routes.cloudflare - routes.oss;
    return { view, days, since: this.since, totals: { ...totals }, routes, total, offset, limit, items };
  }
}
