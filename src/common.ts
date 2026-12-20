export interface Env {
  ROOMS: DurableObjectNamespace;
  DIRECTORY: DurableObjectNamespace;
  CHARTS: R2Bucket;
  LIBRARY_ZIPS?: R2Bucket;
  [setting: string]: unknown;
}

export interface Chart {
  id: string;
  chartHash: string;
  identity?: string;
  title: string;
  artist: string;
  options: Record<string, string>;
  hasCover: boolean;
  bytes: number;
  expiry: number;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function errorResponse(error: unknown) {
  if (error instanceof HttpError) return json({ error: error.message }, error.status);
  console.error("server_error", error instanceof Error ? error.name : "unknown");
  return json({ error: "Room service temporarily unavailable." }, 503);
}

export function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

export function limit(env: Env, key: string, fallback: number, maximum = Number.MAX_SAFE_INTEGER) {
  const value = Number(env[key]);
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}

export function token() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, "0")).join("");
}

export async function sha(bytes: Uint8Array<ArrayBuffer> | string) {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map(x => x.toString(16).padStart(2, "0")).join("");
}

export const isHash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "Invalid message.");
  return value as Record<string, unknown>;
}

export async function readBytes(stream: ReadableStream<Uint8Array> | null, cap: number) {
  if (!stream) throw new HttpError(400, "Missing request body.");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > cap) throw new HttpError(413, "Body exceeds its size limit.");
      chunks.push(value);
    }
    const bytes = new Uint8Array(length);
    let index = 0;
    for (const chunk of chunks) { bytes.set(chunk, index); index += chunk.byteLength; }
    return bytes;
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export async function readJson(request: Request) {
  try { return object(JSON.parse(new TextDecoder().decode(await readBytes(request.body, 8192)))); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON.");
  }
}

export function load<T>(ctx: DurableObjectState, fallback: T): T {
  const sql = ctx.storage.sql;
  sql.exec("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY, value TEXT NOT NULL)");
  const row = sql.exec<{value: string}>("SELECT value FROM state WHERE id=1").toArray()[0];
  return row ? JSON.parse(row.value) as T : fallback;
}

export function save(ctx: DurableObjectState, value: unknown) {
  ctx.storage.sql.exec("INSERT OR REPLACE INTO state (id,value) VALUES (1,?)", JSON.stringify(value));
}

export function directory(env: Env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName("directory"));
}

export async function registry<T>(env: Env, action: string, data: unknown): Promise<T> {
  const res = await directory(env).fetch("https://internal/" + action, { method: "POST", body: JSON.stringify(data) });
  const result = await res.json() as T & { error?: string };
  if (!res.ok) throw new HttpError(res.status, result.error ?? "Directory unavailable.");
  return result;
}
