import type { Chart } from "./common.ts";
import { HttpError, readBytes, sha } from "./common.ts";

const CHART_LIMIT = 256 * 1024;
const COVER_LIMIT = 4 * 1024 * 1024;
const AUDIO = /^track\.(mp3|ogg|wav|aac|opus)$/;
const COVER = /^bg\.(jpg|png)$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

interface Entry { name: string; method: number; offset: number; compressed: number; size: number; }

function bad(): never { throw new HttpError(400, "Invalid or unsafe song ZIP."); }

function entries(bytes: Uint8Array<ArrayBuffer>, maxBytes: number) {
  if (bytes.length < 22) bad();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const end = bytes.length - 22;
  if (u32(end) !== 0x06054b50 || u16(end + 4) || u16(end + 6) || u16(end + 20)) bad();
  const count = u16(end + 10);
  const central = u32(end + 16);
  if (count < 2 || count > 3 || u16(end + 8) !== count || central + u32(end + 12) !== end) bad();
  const found: Entry[] = [];
  const spans: [number, number][] = [];
  let at = central;
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || u32(at) !== 0x02014b50) bad();
    const flags = u16(at + 8), method = u16(at + 10);
    const compressed = u32(at + 20), size = u32(at + 24);
    const length = u16(at + 28), local = u32(at + 42);
    const next = at + 46 + length + u16(at + 30) + u16(at + 32);
    if (next > end || length > 64 || !length || u16(at + 34) || (flags & ~0x080e) ||
        ![0, 8].includes(method) || !size || !compressed || local + 30 > central ||
        (u32(at + 38) >>> 16 & 0xf000) === 0xa000 || (u32(at + 38) & 16)) bad();
    const nameBytes = bytes.subarray(at + 46, at + 46 + length);
    const name = decoder.decode(nameBytes);
    const cap = name === "maidata.txt" ? CHART_LIMIT : AUDIO.test(name) ? maxBytes : COVER.test(name) ? COVER_LIMIT : 0;
    if (size > cap || found.some(entry => entry.name === name)) bad();
    if (u32(local) !== 0x04034b50 || u16(local + 6) !== flags || u16(local + 8) !== method ||
        u16(local + 26) !== length || !nameBytes.every((value, j) => bytes[local + 30 + j] === value)) bad();
    const offset = local + 30 + length + u16(local + 28);
    const stop = offset + compressed;
    if (stop > central || (method === 0 && size !== compressed) ||
        spans.some(([start, finish]) => local < finish && stop > start)) bad();
    spans.push([local, stop]);
    found.push({ name, method, size, compressed, offset });
    at = next;
  }
  if (at !== end || !found.some(entry => entry.name === "maidata.txt") ||
      found.filter(e => AUDIO.test(e.name)).length !== 1 ||
      found.reduce((total, entry) => total + entry.size, 0) > maxBytes + COVER_LIMIT + CHART_LIMIT) bad();
  return found.sort((a, b) => a.name < b.name ? -1 : 1);
}

async function extract(bytes: Uint8Array<ArrayBuffer>, entry: Entry) {
  const part = bytes.subarray(entry.offset, entry.offset + entry.compressed);
  if (entry.method === 0) return part;
  const stream = new Blob([part]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const data = await readBytes(stream, entry.size);
  if (data.byteLength !== entry.size) bad();
  return data;
}

export async function inspectPackage(bytes: Uint8Array<ArrayBuffer>, max: number, expiry: number) {
  try {
    const files = [];
    let text = "", chartDigest = "", trackDigest = "";
    let cover: Uint8Array | undefined;
    let coverType: string | undefined;
    for (const entry of entries(bytes, max)) {
      const contents = await extract(bytes, entry);
      const digest = await sha(contents);
      if (entry.name === "maidata.txt") chartDigest = digest;
      if (AUDIO.test(entry.name)) trackDigest = digest;
      files.push(entry.name + "\t" + contents.byteLength + "\t" + digest + "\n");
      if (entry.name === "maidata.txt") text = decoder.decode(contents);
      if (COVER.test(entry.name)) {
        cover = contents;
        coverType = entry.name.endsWith(".png") ? "image/png" : "image/jpeg";
      }
    }
    const options: Record<string, string> = {};
    for (const match of text.matchAll(/^\s*&inote_([1-7])\s*=\s*([^&\s])/gm)) {
      const slot = match[1];
      options[slot] = text.match(new RegExp("^\\s*&lv_" + slot + "\\s*=([^\\r\\n]*)", "m"))?.[1].trim().slice(0, 20) || slot;
    }
    if (!Object.keys(options).length) bad();
    const field = (key: string) => text.match(new RegExp("^\\s*&" + key + "\\s*=([^\\r\\n]*)", "m"))?.[1].trim().slice(0, 80) ?? "";
    const chart: Chart = {
      id: await sha(bytes), identity: chartDigest + ":" + trackDigest, chartHash: await sha(files.join("")), title: field("title") || "Simai",
      artist: field("artist"), options, hasCover: Boolean(cover), bytes: bytes.byteLength, expiry,
    };
    return { chart, cover, coverType };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return bad();
  }
}
