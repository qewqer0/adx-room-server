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
