/*!
MIT License, fflate, Copyright (c) 2026 Arjun Barrett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
import { unzipSync, zipSync } from "fflate";

const isMusic = /^track\.(mp3|ogg|wav|aac|opus)$/i;
const chartLimit = 256 * 1024;
const expandedLimit = 128 * 1024 * 1024;

function filename(path) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function directory(path) {
  return path.slice(0, path.lastIndexOf("/") + 1);
}

export async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

function extractChartZip(zip) {
  const entries = [];
  unzipSync(zip, { filter(entry) { entries.push(entry); return false; } });
  if (entries.length > 100) throw new Error("请选择单曲 ZIP。");
  const charts = entries.filter(entry => filename(entry.name).toLowerCase() === "maidata.txt");
  if (charts.length !== 1 || charts[0].originalSize < 1 || charts[0].originalSize > chartLimit) {
    throw new Error("单曲 ZIP 必须包含一份有效的 maidata.txt。");
  }
  const chart = charts[0];
  const music = entries.filter(entry => directory(entry.name) === directory(chart.name) && isMusic.test(filename(entry.name)));
  if (music.length !== 1 || music[0].originalSize < 1 || music[0].originalSize + chart.originalSize > expandedLimit) {
    throw new Error("请在 maidata.txt 的同一目录放一份有效的 track 音乐文件。");
  }
  const selected = unzipSync(zip, { filter: entry => entry.name === chart.name || entry.name === music[0].name });
  return { chart: selected[chart.name], music: selected[music[0].name] };
}

export async function fingerprintChartZip(zip) {
  const { chart, music } = extractChartZip(zip);
  return { chartSha256: await sha256(chart), musicSha256: await sha256(music) };
}

// A dropped directory is never an instruction to send all its contents. Normalize just the
// playable files, with no user-supplied paths or unrelated files in the resulting archive.
const fileLimit = 24 * 1024 ** 2;
export function songFiles(files) {
  const charts = files.filter(f => /^maidata\.txt$/i.test(f.name));
  const tracks = files.filter(f => isMusic.test(f.name));
  if (charts.length !== 1 || !charts[0].size || charts[0].size > chartLimit) {
    throw new Error("文件夹里需要一份非空、256 KiB 以内的 maidata.txt。");
  }
  if (tracks.length !== 1 || !tracks[0].size || tracks[0].size > fileLimit) {
    throw new Error("请在同一文件夹放一份有效的 track 音乐，大小不超过 24 MiB。");
  }
  const covers = files.filter(f => /^(bg|cover)\.(png|jpe?g|webp)$/i.test(f.name));
  const rank = f => (/^bg\./i.test(f.name) ? 0 : 4) +
    ["jpg", "png", "jpeg", "webp"].indexOf(f.name.split(".").pop().toLowerCase());
  covers.sort((a, b) => rank(a) - rank(b));
  return { chart: charts[0], music: tracks[0], cover: covers[0] };
}

export async function prepareSong(files) {
  const { chart, music, cover } = songFiles(files);
  const text = new Uint8Array(await chart.arrayBuffer());
  const audio = new Uint8Array(await music.arrayBuffer());
  const [chartSha256, musicSha256] = await Promise.all([sha256(text), sha256(audio)]);
  const pair = { chartSha256, musicSha256 };
  return { text, audio, pair, track: music.name.toLowerCase(), cover };
}

// No resampling of chart or audio data. Avoid deflating already compressed media a second time.
export function packSong({ text, audio, track }, bg) {
  if (!isMusic.test(track)) throw new Error("不支持这个音频文件名。");
  const entries = { "maidata.txt": [text, { level: 6 }], [track]: audio };
  if (bg) {
    if (!["bg.jpg", "bg.png"].includes(bg.name)) throw new Error("背景图格式不支持。");
    entries[bg.name] = bg.bytes;
  }
  const zip = zipSync(entries, { level: 0 });
  if (zip.byteLength > fileLimit) throw new Error("打包后超过 24 MiB，请减小音频或背景图后重新添加。");
  return zip;
}

export async function compressCover(file) {
  if (!file) return null;
  if (!file.size || file.size > 48 * 1024 ** 2) throw new Error("背景图为空或超过 48 MiB，请检查图片。");
  const url = URL.createObjectURL(file);
  const image = new Image();
  const canvas = document.createElement("canvas");
  try {
    image.src = url;
    await image.decode();
    const w = image.naturalWidth, h = image.naturalHeight;
    if (!w || !h || w * h > 64 * 1024 ** 2) throw new Error("背景图像素过多，请先缩小图片。");
    const scale = Math.min(1, 1280 / Math.max(w, h));
    const width = canvas.width = Math.max(1, Math.round(w * scale));
    const height = canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(image, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    let alpha = false;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] !== 255) { alpha = true; break; }
    }
    let result = await new Promise(resolve => canvas.toBlob(resolve, alpha ? "image/png" : "image/jpeg", 0.84));
    if (!result || !result.size) throw new Error("无法压缩背景图。");
    let name = result.type === "image/jpeg" ? "bg.jpg" : "bg.png";
    // Keep a small compatible image intact if encoding would make it larger.
    if (scale === 1 && result.size >= file.size) {
      const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
      const jpeg = head[0] === 255 && head[1] === 216 && head[2] === 255;
      const png = head[0] === 137 && head[1] === 80 && head[2] === 78 && head[3] === 71;
      if (jpeg || png) { result = file; name = jpeg ? "bg.jpg" : "bg.png"; }
    }
    return { name, width, height, bytes: new Uint8Array(await result.arrayBuffer()) };
  } catch (e) {
    throw new Error(/^背景图|^无法压缩/.test(e.message) ? e.message : "背景图无法解码或压缩，请检查图片后重新添加。");
  } finally {
    canvas.width = canvas.height = 0;
    URL.revokeObjectURL(url);
  }
}

export async function describeChartZip(zip) {
  const { chart, music } = extractChartZip(zip);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(chart);
  const fields = new Map([...text.matchAll(/^&([a-zA-Z0-9_]+)\s*=[ \t]*([^\r\n]*)/gm)].map(([, key, value]) => [key, value]));
  const field = (key, max) => Array.from((fields.get(key) ?? "").trim()).slice(0, max).join("");
  const levels = {};
  for (let slot = 1; slot <= 7; slot++) {
    const value = field(`lv_${slot}`, 24);
    if (value && fields.has(`inote_${slot}`)) levels[slot] = value;
  }
  if (!Object.keys(levels).length) throw new Error("谱包中没有可识别的难度。");
  return { title: field("title", 200), artist: field("artist", 180), levels,
    chartSha256: await sha256(chart), musicSha256: await sha256(music), archiveSha256: await sha256(zip) };
}
