import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { fingerprintChartZip } from "../library-fingerprint.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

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
