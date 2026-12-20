import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { strToU8, unzipSync, zipSync } from "fflate";
import { fingerprintChartZip, packSong, prepareSong, songFiles } from "../library-fingerprint.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

test("folder import selects playable files only and keeps the two original byte streams intact", async () => {
  const chart = new File(["\uFEFF&title=Folder QA\r\n&lv_5=13.7\r\n&inote_5=1,E\r\n"], "MAIDATA.TXT");
  const track = new File([new Uint8Array([9, 15, 25, 35])], "TRACK.MP3");
  const cover = new File(["x"], "Bg.PnG");
  const files = [new File(["x"], "cover.jpg"), chart, cover, track, new File(["x"], "unrelated.txt")];
  const prepared = await prepareSong(files);
  assert.equal(prepared.cover, cover);
  const blob = packSong(prepared, { name: "bg.jpg", bytes: new Uint8Array([1, 2, 3]) });
  const entries = unzipSync(blob);
  assert.deepEqual(Object.keys(entries).sort(), ["bg.jpg", "maidata.txt", "track.mp3"]);
  assert.deepEqual(entries["maidata.txt"], new Uint8Array(await chart.arrayBuffer()));
  assert.deepEqual(entries["track.mp3"], new Uint8Array(await track.arrayBuffer()));
  assert.deepEqual(await fingerprintChartZip(blob), prepared.pair);
  assert.deepEqual(await fingerprintChartZip(packSong(prepared)), prepared.pair);
  assert.throws(() => songFiles([chart, track, new File(["x"], "track.wav")]));
  assert.throws(() => songFiles([chart, chart, track]));
  assert.throws(() => songFiles([chart]));
  assert.throws(() => songFiles([chart, { name: "track.ogg", size: 24 * 1024 ** 2 + 1 }]));
  assert.throws(() => packSong({ ...prepared, track: "../track.mp3" }));
  assert.throws(() => packSong(prepared, { name: "../bg.jpg", bytes: new Uint8Array([0]) }));
});

test("browser hashes only extracted maidata and music from a repacked ZIP", async () => {
  const chart = strToU8("&title=QA\n&lv_5=13.7\n&inote_5=1,E\n");
  const music = new Uint8Array([9, 15, 25, 35]);
  const original = zipSync({ "maidata.txt": chart, "track.wav": music, "bg.png": new Uint8Array([1]) });
  const repacked = zipSync({ "Wrapped/maidata.txt": chart, "Wrapped/track.wav": music }, { level: 0 });
  assert.notEqual(sha(original), sha(repacked));
  const expected = { chartSha256: sha(chart), musicSha256: sha(music) };
  assert.deepEqual(await fingerprintChartZip(original), expected);
  assert.deepEqual(await fingerprintChartZip(repacked), expected);
  const altered = zipSync({ "maidata.txt": chart, "track.wav": new Uint8Array([9, 15, 25, 36]) });
  assert.notEqual((await fingerprintChartZip(altered)).musicSha256, expected.musicSha256);
});
