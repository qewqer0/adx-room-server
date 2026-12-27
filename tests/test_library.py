import hashlib
import json
import io
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

from library import Catalog, CatalogConflict, OSS_INCOMING, content_pair, oss_request, read_cover, room_digest, room_files


def png_cover():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">2I5B", 640, 400, 8, 2, 0, 0, 0)
    rows = (b"\0" + b"\x16\x57\x90" * 640) * 400
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


def fixture(title="Synthetic catalog QA", cover=True):
    payload = io.BytesIO()
    with ZipFile(payload, "w") as zip_file:
        zip_file.writestr("maidata.txt", f"&title={title}\n&artist=QA\n&lv_5=13.8\n&inote_5=1,E\n")
        zip_file.writestr("track.wav", b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00"
                          b"\x40\x1f\x00\x00\x80\x3e\x00\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
        if cover:
            zip_file.writestr("bg.png", png_cover())
    return payload.getvalue()


def repack(body):
    output = io.BytesIO()
    with ZipFile(io.BytesIO(body)) as original, ZipFile(output, "w", compression=ZIP_DEFLATED) as changed:
        for name in original.namelist():
            if name != "bg.png":
                changed.writestr("Renamed folder/" + name, original.read(name))
    return output.getvalue()


class IndexAndPolicyTests(unittest.TestCase):
    def test_low_only(self):
        from library import r2_allowed
        for labels in [["11+", "11.9"], ["1", "6", "10.0"]]:
            self.assertFalse(r2_allowed({"levels":dict(enumerate(labels))}))
        for x in ("12", "12.0", "12+", "13.5", "11?", "?", "0", "15²"):
            self.assertTrue(r2_allowed({"levels":{"2":"6.0","5":x}}))
        self.assertTrue(r2_allowed({"levels":{}}))
        self.assertTrue(r2_allowed({"levels":{"5":"11"}}, 0))

    def test_wmc_index(self):
        from library import WmcIndex, wmc_compare
        raw = '全部曲目索引（3）<a href="/song/010001">Ａ &amp; B — X</a>' + (
            '<a href="/song/000001">Ａ &amp; B — X</a>' * 2)
        with self.assertRaises(ValueError):
            WmcIndex.parse(raw.replace('（3）', '（5）'))
        rows = WmcIndex.parse(raw)
        song = dict(title="[DX] A & B",artist="X",levels={"5":"12"})
        values = wmc_compare(rows, [], [(json.dumps(song), 1)])
        self.assertEqual([r["status"] for r in values], ["trash", "missing", "missing"])
        self.assertTrue(values[-1]["duplicateId"])


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.data = self.root / "data"
        self.catalog = Catalog(self.data, self.root, 1024 * 1024)

    def test_last_preview(self):
        body = fixture("Page 1 last row")
        (self.root / "with-cover.zip").write_bytes(body)
        (self.root / "second-copy.zip").write_bytes(repack(body))
        self.catalog.scan()
        self.catalog.index_fingerprints()
        chart, music = content_pair(body)
        key = chart + ":" + music
        missing = [f"{i:064x}:{music}" for i in range(49)]
        # End on both a hit and a miss. A retained copy is still valid for admin statistics.
        for page in [missing + [key], [key] + missing, [key]]:
            result = self.catalog.admin_previews(page)
            self.assertEqual(list(result), [key])
            self.assertTrue(result[key]["hasCover"])
            self.assertEqual(result[key]["levels"], {"5": "13.8"})
        with self.assertRaises(ValueError):
            self.catalog.admin_previews(missing + [key, key])
        with self.assertRaises(ValueError):
            self.catalog.admin_previews([key, "invalid"])

    def test_trash_survives_rescan_by_pair(self):
        body = fixture("Identical title")
        other = io.BytesIO()
        with ZipFile(io.BytesIO(body)) as src, ZipFile(other, "w") as z:
            z.writestr("maidata.txt", src.read("maidata.txt"))
            z.writestr("track.wav", src.read("track.wav") + b"another mix")
        path = self.root / "single.zip"
        path.write_bytes(body)
        with ZipFile(self.root / "collection.zip", "w") as z:
            z.writestr("same.zip", repack(body))
            z.writestr("different.zip", other.getvalue())
        self.catalog.scan()
        self.catalog.index_fingerprints()
        before = self.catalog.catalog_revision()
        songs = self.catalog.admin_list({})
        self.assertEqual(songs["counts"], {"active": 2, "trash": 0})
        chosen, = [r for r in songs["items"] if r["copies"] == 2]
        args = chosen["id"], "trash", chosen["revision"]
        result = self.catalog.set_visibility(*args)
        self.assertEqual(len(result["affected"]), 2)
        self.assertNotEqual(before, self.catalog.catalog_revision())
        chart, music = content_pair(body)
        self.assertTrue(self.catalog.held(chart, music))
        key = chart + ":" + music
        self.assertTrue(self.catalog.admin_previews([key])[key]["hasCover"])
        self.assertIsNone(self.catalog.find_content(chart, music))
        self.assertIsNone(self.catalog.find_package(hashlib.sha256(body).hexdigest(), len(body)))
        self.assertIsNone(self.catalog.find_room_package(room_digest(room_files(body)[0])))
        for song_id in result["affected"]:
            with self.assertRaises(FileNotFoundError):
                self.catalog.identity(song_id)
            self.assertIsNone(self.catalog.chart_stats(song_id))
        with self.assertRaises(CatalogConflict):
            self.catalog.set_visibility(*args)
        reboot = Catalog(self.data, self.root, 1024 * 1024)
        with reboot.connect() as db:
            db.execute("UPDATE volumes SET stamp='rescan'")
        reboot.scan()
        self.assertEqual(reboot.list_charts({})["total"], 1)
        reboot.index_fingerprints()
        self.assertEqual(reboot.list_charts({"view": ["trash"]})["total"], 1)
        self.assertEqual(path.read_bytes(), body)
        alt = repack(body)
        with self.assertRaises(CatalogConflict):
            reboot.upload(io.BytesIO(alt), len(alt))
        self.assertFalse(list(self.catalog.uploads.iterdir()))
        row, = reboot.admin_list({"view": ["trash"]})["items"]
        self.assertIsNotNone(row["removedAt"])
        reboot.set_visibility(row["id"], "restore", row["revision"])
        self.assertEqual(reboot.catalog_revision(), before)
        self.assertEqual(reboot.list_charts({"unified": ["1"]})["total"], 2)
        self.assertTrue(reboot.find_content(chart, music))
        with self.assertRaises(CatalogConflict):
            reboot.set_visibility(*args)

    def test_trash_quota_and_conflicts(self):
        body = fixture()
        song = self.catalog.upload(io.BytesIO(body), len(body))
        row, = self.catalog.admin_list({})["items"]
        self.assertEqual(row["id"], song["id"])
        self.catalog.set_visibility(row["id"], "trash", row["revision"])
        restarted = Catalog(self.data, self.root, len(body))
        self.assertEqual(restarted.list_charts({})["items"], [])
        self.assertEqual(restarted.admin_list({"view": ["trash"]})["total"], 1)
        other = fixture("Extra")
        with self.assertRaises(OverflowError):
            restarted.upload(io.BytesIO(other), len(other))
        with self.assertRaises(CatalogConflict):
            restarted.set_visibility(row["id"], "restore", row["revision"])
        self.assertEqual((restarted.uploads / (song["id"] + ".zip")).read_bytes(), body)

    def test_nested_archive_is_indexed_without_extracting_and_filtered(self):
        body = fixture()
        with ZipFile(self.root / "Outer.zip", "w") as archive:
            archive.writestr("Nested.zip", body)
        self.catalog.scan()
        result = self.catalog.list_charts({"level": ["13+"], "slot": ["5"]})
        self.assertEqual(result["total"], 1)
        self.assertEqual(result["items"][0]["bytes"], len(body))
        self.assertTrue(result["items"][0]["hasCover"])
        self.assertFalse(list(self.data.rglob("*.zip")))
        self.assertEqual(self.catalog.list_charts({"level": ["13"]})["total"], 0)
        self.assertEqual(self.catalog.list_charts({"min": ["13.9"]})["total"], 0)

    def test_upload_is_atomic_and_reuses_same_content(self):
        body = fixture()
        expected = hashlib.sha256(body).hexdigest()
        with self.assertRaises(ValueError):
            self.catalog.upload(io.BytesIO(body[:5]), len(body))
        self.assertFalse(list(self.catalog.uploads.iterdir()))
        for _ in range(2):
            self.assertEqual(self.catalog.upload(io.BytesIO(body), len(body))["id"], expected)
        self.assertEqual(self.catalog.list_charts({})["total"], 1)
        self.assertEqual((self.catalog.uploads / (expected + ".zip")).read_bytes(), body)

    def test_pair_before_pagination(self):
        body = fixture()
        original = self.catalog.upload(io.BytesIO(body), len(body))
        self.assertEqual(self.catalog.chart_stats(original["id"])["archiveSha256"], hashlib.sha256(body).hexdigest())
        with self.catalog.connect() as db:
            for idx in (1, 2, 3):
                alt = str(idx) * 64
                db.execute("INSERT INTO charts SELECT ?,path,member,size,metadata,0 FROM charts WHERE id=?",
                           (alt, original["id"]))
                db.execute("""INSERT INTO fingerprints SELECT ?,?,bare,with_cover,chart_sha,music_sha,version
                    FROM fingerprints WHERE id=?""", (alt, alt, original["id"]))
            db.execute("UPDATE fingerprints SET music_sha=? WHERE id=?", ("4" * 64, "2" * 64))
            db.execute("UPDATE fingerprints SET chart_sha=? WHERE id=?", ("5" * 64, "3" * 64))
        self.assertEqual(self.catalog.list_charts({})["total"], 4)
        pages = [self.catalog.list_charts({"unified": ["1"], "limit": ["1"], "offset": [str(i)]}) for i in range(3)]
        self.assertEqual([p["total"] for p in pages], [3, 3, 3])
        self.assertEqual([p["items"][0]["id"] for p in pages], [str(i) * 64 for i in (1, 2, 3)])

    def test_oss_import_rejects_mismatched_archive_before_publishing(self):
        body = fixture()
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.catalog.upload(io.BytesIO(body), len(body), expected_sha="0" * 64)
        self.assertFalse(list(self.catalog.uploads.iterdir()))

    def test_oss_import_rejects_other_hosts_and_object_prefixes(self):
        object_path = "/adx-selfhost/incoming/" + "a" * 48 + ".zip?signature=test"
        for url in ("http://100.100.100.200" + object_path,
                    "https://bucket.oss-cn-shanghai.aliyuncs.com@other.example" + object_path,
                    "https://bucket.oss-cn-shanghai.aliyuncs.com" + object_path.replace("incoming", "cache")):
            with self.assertRaisesRegex(ValueError, "Invalid Shanghai OSS URL"):
                oss_request(url, OSS_INCOMING, "GET")

    def test_preflight_and_direct_upload_reuse_a_nested_zip(self):
        body = fixture()
        with ZipFile(self.root / "Outer.zip", "w") as archive:
            archive.writestr("Resident.zip", body)
        self.catalog.scan()
        digest = hashlib.sha256(body).hexdigest()
        resident = self.catalog.find_package(digest, len(body))
        self.assertEqual(resident["filename"], "Resident.zip")
        self.assertTrue(self.catalog.upload(io.BytesIO(body), len(body))["reused"])
        self.assertFalse(list(self.catalog.uploads.iterdir()))

    def test_room_fingerprint_reuses_pc_archive_with_exact_contents(self):
        body = fixture()
        with ZipFile(self.root / "Outer.zip", "w") as archive:
            archive.writestr("Song.zip", body)
        self.catalog.scan()
        self.catalog.index_fingerprints()
        bare, covered = room_files(body)
        for files in (bare, covered):
            expected = room_digest(files)
            result = self.catalog.find_room_package(expected)
            with ZipFile(io.BytesIO(result)) as archive:
                self.assertEqual({name: archive.read(name) for name in archive.namelist()}, files)
        self.assertIsNone(self.catalog.find_room_package("0" * 64))

    def test_same_music_and_chart_are_reused_across_different_zip_and_cover(self):
        body = fixture()
        with ZipFile(self.root / "Outer.zip", "w") as archive:
            archive.writestr("Song.zip", body)
        self.catalog.scan()
        self.catalog.index_fingerprints()
        candidate = repack(body)
        self.assertNotEqual(hashlib.sha256(candidate).digest(), hashlib.sha256(body).digest())
        self.assertEqual(content_pair(candidate), content_pair(body))
        existing = self.catalog.find_content(*content_pair(candidate))
        self.assertEqual(existing["filename"], "Song.zip")
        self.assertTrue(self.catalog.upload(io.BytesIO(candidate), len(candidate))["reused"])
        self.assertFalse(list(self.catalog.uploads.iterdir()))

    def test_thumbnail_uses_only_supported_cover_file_in_the_chart_folder(self):
        with ZipFile(io.BytesIO(fixture(cover=False))) as archive:
            self.assertIsNone(read_cover(archive))
        with ZipFile(io.BytesIO(fixture())) as archive:
            content, kind, resized = read_cover(archive)
        if resized:
            self.assertEqual(kind, "image/webp")
            self.assertEqual(content[8:12], b"WEBP")
        else:
            self.assertEqual(kind, "image/png")
            self.assertEqual(content, png_cover())


if __name__ == "__main__":
    unittest.main()
