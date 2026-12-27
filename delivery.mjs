import { AccountError } from "./accounts.mjs";

export const modes = Object.freeze(["mirror", "cloudflare", "oss", "gateway"]);
const defaults = () => ({ autoSkip: true, routes: modes.map(mode => ({ mode, enabled: true })) });
const windowMs = 90_000;
const pauseMs = 90_000;

// Saving the routing policy does not change the source locations or their credentials.
// A ticket already issued to an external service remains valid until its own expiry.
export class DownloadControl {
  constructor(db, configured, now = Date.now) {
    this.db = db;
    this.now = now;
    this.configured = { ...configured, gateway: true };
    this.health = new Map(modes.map(mode => [mode, { recent: new Map(), until: 0, lastFailure: 0, lastOk: 0 }]));
    db.exec(`CREATE TABLE IF NOT EXISTS download_policy (
      id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, data TEXT NOT NULL)`);
    db.prepare("INSERT OR IGNORE INTO download_policy VALUES(1,1,0,?)").run(JSON.stringify(defaults()));
    this.read();
  }

  read() {
    const row = this.db.prepare("SELECT * FROM download_policy WHERE id=1").get();
    this.revision = row.revision;
    this.updatedAt = row.updated_at;
    this.policy = JSON.parse(row.data);
  }

  state(mode) {
    const state = this.health.get(mode);
    const now = this.now();
    if (state.until && state.until <= now) {
      state.until = 0;
      state.recent.clear();
    }
    for (const [key, at] of state.recent) if (at <= now - windowMs) state.recent.delete(key);
    return state;
  }

  report() {
    const { revision, updatedAt, policy } = this;
    return { revision, updatedAt, autoSkip: policy.autoSkip, serverNow: this.now(),
      routes: policy.routes.map(({ mode, enabled }) => {
        const { recent, until, lastOk, lastFailure } = this.state(mode);
        return { mode, enabled, configured: Boolean(this.configured[mode]),
          until: policy.autoSkip ? until : 0, lastOk, lastFailure, affected: recent.size };
      }) };
  }

  save({ routes, autoSkip, revision }) {
    if (!Number.isSafeInteger(revision) || typeof autoSkip !== "boolean" ||
        !Array.isArray(routes) || routes.length !== modes.length ||
        !routes.every(row => row && modes.includes(row.mode) && typeof row.enabled === "boolean") ||
        new Set(routes.map(r => r.mode)).size !== modes.length) {
      throw new AccountError(400, "请为四条下载线路设置完整且不重复的顺序与开关。");
    }
    if (!routes.some(row => row.enabled && this.configured[row.mode])) {
      throw new AccountError(400, "请至少保留一条已配置的下载线路。");
    }
    const data = { autoSkip, routes: routes.map(({ mode, enabled }) => ({ mode, enabled })) };
    const result = this.db.prepare(`UPDATE download_policy SET revision=revision+1,updated_at=?,data=?
      WHERE id=1 AND revision=?`).run(this.now(), JSON.stringify(data), revision);
    if (!result.changes) {
      this.read();
      throw new AccountError(409, "其他窗口已更新下载策略，请重新读取后再保存。");
    }
    for (const { mode, enabled } of routes) {
      if (!autoSkip || this.policy.routes.find(r => r.mode === mode).enabled !== enabled) this.clear(mode);
    }
    this.read();
    return this.report();
  }

  clear(mode) {
    if (!modes.includes(mode)) throw new AccountError(400, "未知下载线路。");
    const state = this.health.get(mode);
    state.until = 0;
    state.recent.clear();
  }

  enabled(mode) {
    return Boolean(this.configured[mode] && this.policy.routes.some(row => row.mode === mode && row.enabled));
  }

  // One failure cools down just that account. A single caller cannot disable a route globally.
  outcome(mode, account, result) {
    if (!this.enabled(mode)) return;
    const state = this.state(mode);
    if (result === "ok") {
      state.lastOk = this.now();
      this.clear(mode);
    } else if (result !== "missing" && this.policy.autoSkip && !state.until) {
      state.lastFailure = this.now();
      state.recent.set(account, state.lastFailure);
      if (state.recent.size >= 3) state.until = state.lastFailure + pauseMs;
    }
  }

  order(source, account, digest = true, r2Allowed = true) {
    const all = this.policy.routes.map(r => r.mode).filter(mode => this.enabled(mode) && (mode !== "cloudflare" || r2Allowed) &&
      (mode === "gateway" || mode === "oss" || (source === "server" && digest)));
    if (!this.policy.autoSkip || all.length <= 1) return all;
    const ready = all.filter(mode => {
      const current = this.state(mode);
      return !current.until && !current.recent.has(account);
    });
    // If no alternative exists, allow one probe sequence. Never reinstate a disabled route.
    return ready.length ? ready : all;
  }
}
