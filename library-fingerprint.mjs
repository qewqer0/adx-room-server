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
import { unzipSync } from "fflate";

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
