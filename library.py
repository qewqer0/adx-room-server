"""Loopback-only chart storage and catalog. One instance per storage location."""

import argparse
from html.parser import HTMLParser
from collections import Counter, defaultdict
import unicodedata
import hashlib
import hmac
import io
import json
import os
import re
import shutil
import socket
import sqlite3
import struct
import tempfile
import threading
import time
import zlib
from contextlib import closing, contextmanager
from functools import lru_cache
from http.client import HTTPException, HTTPSConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path, PurePosixPath
from socketserver import ThreadingMixIn
from urllib.parse import parse_qs, quote, urlsplit
from zipfile import BadZipFile, ZIP_STORED, ZipFile

try:
    from PIL import Image, ImageOps
except ImportError:
    Image = ImageOps = None


MAX_UPLOAD = 24 * 1024**2
MAX_MEMBER = 128 * 1024**2
MAX_CHART_TEXT = 256 * 1024
MAX_COVER_BYTES = 8 * 1024**2
MAX_COVER_PIXELS = 16 * 1024**2
INDEX_VERSION = 2
FINGERPRINT_VERSION = 2
TRACKS = {f"track.{ext}" for ext in ("mp3", "ogg", "wav", "aac", "opus")}
IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp"}
ID_PATTERN = re.compile(r"[a-f0-9]{64}")
OSS_HOST = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.oss-cn-shanghai\.aliyuncs\.com")
OSS_INCOMING = re.compile(r"/adx-selfhost/incoming/[a-f0-9]{48}\.zip")
OSS_CACHE = re.compile(r"/adx-selfhost/cache/(?:pc|server)/[a-f0-9]{64}/[a-f0-9]{64}\.zip")


def oss_request(url, pattern, method, headers=None, body=None):
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or not OSS_HOST.fullmatch(parsed.netloc)
            or not pattern.fullmatch(parsed.path) or not parsed.query or parsed.fragment):
        raise ValueError("Invalid Shanghai OSS URL")
    connection = HTTPSConnection(parsed.netloc, timeout=20)
    try:
        connection.request(method, parsed.path + "?" + parsed.query, body=body, headers=headers or {})
        return connection, connection.getresponse()
    except BaseException:
        connection.close()
        raise


class LibraryServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True

    def server_bind(self):
        if os.name == "nt":
            self.allow_reuse_address = False
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def remove_if_present(path):
    try:
        path.unlink()
    except FileNotFoundError:
        pass


class Slice(io.RawIOBase):
    def __init__(self, handle, start, size):
        self.handle, self.start, self.size, self.position = handle, start, size, 0

    def seekable(self):
        return True

    def readable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, offset, whence=0):
        base = (0, self.position, self.size)[whence]
        if base + offset < 0:
            raise OSError("negative ZIP offset")
        self.position = base + offset
        return self.position

    def readinto(self, buffer):
        length = min(len(buffer), self.size - self.position)
        if length <= 0:
            return 0
        self.handle.seek(self.start + self.position)
        count = self.handle.readinto(memoryview(buffer)[:length])
        self.position += count
        return count


@contextmanager
def nested_zip(path, outer, member):
    if member.file_size > MAX_MEMBER or member.flag_bits & 1:
        raise BadZipFile("unsupported nested archive")
    if member.compress_type != ZIP_STORED:
        with ZipFile(io.BytesIO(outer.read(member))) as inner:
            yield inner
        return

    with path.open("rb") as handle:
        handle.seek(member.header_offset)
        header = handle.read(30)
        if len(header) != 30 or header[:4] != b"PK\x03\x04":
            raise BadZipFile("invalid ZIP header")
        name_size, extra_size = struct.unpack_from("<HH", header, 26)
        start = member.header_offset + 30 + name_size + extra_size
        if member.compress_size != member.file_size or start + member.file_size > path.stat().st_size:
            raise BadZipFile("invalid ZIP member extent")
        with io.BufferedReader(Slice(handle, start, member.file_size)) as reader, ZipFile(reader) as inner:
            yield inner


def find_cover(entries, parent):
    for entry in entries:
        name = PurePosixPath(entry.filename)
        if (name.parent == parent and name.stem.lower() in {"bg", "cover"} and name.suffix.lower() in IMAGE_TYPES
                and 0 < entry.file_size <= MAX_COVER_BYTES and not entry.flag_bits & 1):
            return entry


def read_cover(archive):
    entries = [entry for entry in archive.infolist() if not entry.is_dir()]
    charts = [PurePosixPath(entry.filename).parent for entry in entries
              if PurePosixPath(entry.filename).name.lower() == "maidata.txt"]
    if len(charts) != 1:
        return None
    cover = find_cover(entries, charts[0])
    if cover is None:
        return None
    data = archive.read(cover)
    content_type = IMAGE_TYPES[PurePosixPath(cover.filename).suffix.lower()]
    if Image is None:
        return data, content_type, False

    try:
        with Image.open(io.BytesIO(data)) as decoded:
            if decoded.format not in {"JPEG", "PNG", "WEBP"} or decoded.width * decoded.height > MAX_COVER_PIXELS:
                raise ValueError("Unsupported cover image or dimensions")
            image = ImageOps.exif_transpose(decoded)
            mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
            image = image.convert(mode)
            image.thumbnail((320, 320), getattr(Image, "Resampling", Image).LANCZOS)
            result = io.BytesIO()
            image.save(result, format="WEBP", quality=78, method=4)
            return result.getvalue(), "image/webp", True
    except Image.DecompressionBombError as error:
        raise ValueError("Cover image dimensions exceed the limit") from error


def chart_metadata(archive, *, upload=False):
    entries = [entry for entry in archive.infolist() if not entry.is_dir()]
    if upload:
        if not entries or len(entries) > 100 or sum(e.file_size for e in entries) > MAX_MEMBER:
            raise ValueError("ZIP expanded size or entry count exceeds the limit")
        names = set()
        for entry in entries:
            name = entry.filename
            parts = name.split("/")
            if ("\\" in name or ":" in name or any(p in {"", ".", ".."} for p in parts)
                    or name.casefold() in names or entry.flag_bits & 1
                    or (entry.external_attr >> 16) & 0o170000 == 0o120000):
                raise ValueError("ZIP has an unsafe, duplicate or encrypted entry")
            names.add(name.casefold())
    chart = [entry for entry in entries if PurePosixPath(entry.filename).name.lower() == "maidata.txt"]
    if len(chart) != 1 or chart[0].file_size > MAX_CHART_TEXT:
        raise ValueError("ZIP must contain one maidata.txt of at most 256 KiB")
    parent = PurePosixPath(chart[0].filename).parent
    if not any(PurePosixPath(e.filename).parent == parent and PurePosixPath(e.filename).name.lower() in TRACKS
               and e.file_size > 0 for e in entries):
        raise ValueError("ZIP must include supported track audio beside maidata.txt")
    text = archive.read(chart[0]).decode("utf-8-sig")
    fields = dict(re.findall(r"^&([a-zA-Z0-9_]+)\s*=[ \t]*([^\r\n]*)", text, re.MULTILINE))
    levels = {str(i): fields[f"lv_{i}"].strip()[:24] for i in range(1, 8)
              if fields.get(f"lv_{i}", "").strip() and f"inote_{i}" in fields}
    if not levels:
        raise ValueError("No chart difficulty found")
    if upload and archive.testzip() is not None:
        raise ValueError("ZIP integrity check failed")
    return {"title": fields.get("title", "").strip()[:200], "artist": fields.get("artist", "").strip()[:180],
            "levels": levels, "hasCover": find_cover(entries, parent) is not None}


def pack_id(path, member=None):
    return hashlib.sha256(f"{path}\0{member or ''}".encode()).hexdigest()


def package_bytes(path, member, size, limit=MAX_UPLOAD):
    if not 0 < size <= limit:
        raise ValueError("ZIP exceeds the supported size")
    if member:
        with ZipFile(path) as outer, outer.open(member) as stream:
            data = stream.read(size + 1)
    else:
        with path.open("rb") as stream:
            data = stream.read(size + 1)
    if len(data) != size:
        raise ValueError("The chart archive changed while reading")
    return data


def main_zip_entries(archive):
    files = [entry for entry in archive.infolist() if not entry.is_dir()]
    charts = [entry for entry in files if PurePosixPath(entry.filename).name.lower() == "maidata.txt"]
    if len(charts) != 1 or not 0 < charts[0].file_size <= MAX_CHART_TEXT:
        return None
    folder = PurePosixPath(charts[0].filename).parent
    siblings = [entry for entry in files if PurePosixPath(entry.filename).parent == folder]
    audio = [entry for entry in siblings if PurePosixPath(entry.filename).name.lower() in TRACKS]
    if len(audio) != 1 or not 0 < audio[0].file_size <= MAX_MEMBER:
        return None
    return charts[0], audio[0], siblings


def room_files(body):
    """Match the unchanged files ADX uses when it publishes a CloudRooms chart."""
    with ZipFile(io.BytesIO(body)) as archive:
        main = main_zip_entries(archive)
        if main is None:
            return {}, {}
        chart, audio, siblings = main
        size = chart.file_size + audio.file_size
        if size > MAX_UPLOAD - 1024:
            return {}, {}
        bare = {"maidata.txt": archive.read(chart), PurePosixPath(audio.filename).name.lower(): archive.read(audio)}
        budget = min(4 * 1024**2, MAX_UPLOAD - size - 1024)
        for entry in sorted(siblings, key=lambda item: item.filename):
            name = PurePosixPath(entry.filename)
            if (name.stem.lower() not in {"bg", "background", "cover", "jacket"}
                    or name.suffix.lower() not in {".jpg", ".jpeg", ".png"} or not 0 < entry.file_size <= budget):
                continue
            data = archive.read(entry)
            if data.startswith(b"\x89PNG\r\n\x1a\n"):
                return bare, {**bare, "bg.png": data}
            if data.startswith(b"\xff\xd8\xff"):
                return bare, {**bare, "bg.jpg": data}
        return bare, {}


def room_digest(files):
    if not files:
        return None
    manifest = "".join(f"{name}\t{len(data)}\t{hashlib.sha256(data).hexdigest()}\n"
                       for name, data in sorted(files.items()))
    return hashlib.sha256(manifest.encode("utf-8")).hexdigest()


def content_pair(body, bare=None):
    if bare:
        music = next(data for name, data in bare.items() if name in TRACKS)
        return hashlib.sha256(bare["maidata.txt"]).hexdigest(), hashlib.sha256(music).hexdigest()
    with ZipFile(io.BytesIO(body)) as archive:
        main = main_zip_entries(archive)
        if main is None:
            return None, None
        hashes = []
        for entry in main[:2]:
            digest = hashlib.sha256()
            with archive.open(entry) as stream:
                for data in iter(lambda: stream.read(65536), b""):
                    digest.update(data)
            hashes.append(digest.hexdigest())
        return tuple(hashes)


def indexed_item(row):
    chart_id, path, member, size, metadata = row[:5]
    meta = json.loads(metadata)
    filename = PurePosixPath(member).name if member else Path(path).name
    return {**meta, "id": chart_id, "filename": filename, "title": meta["title"] or Path(filename).stem, "bytes": size}


# WMC public index only. No remote URLs or credentials are supplied by the caller.
def r2_allowed(meta, minimum=12):
    levels = list(meta.get("levels", {}).values())
    return not levels or any(not re.fullmatch(r"[0-9]{1,2}(?:[.][0-9]+|[+])?", value)
                             or not 0 < float(value.rstrip("+")) < minimum for value in levels)


class WmcIndex(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.song = None

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self.song = re.fullmatch(r"/song/([0-9]{1,10})", dict(attrs).get("href") or "")
            self.label = ""

    def handle_data(self, text):
        if self.song:
            self.label += text

    def handle_endtag(self, tag):
        if tag == "a" and self.song:
            title, _, artist = self.label.partition(" — ")
            self.rows.append((self.song[1], title.strip(), artist.strip()))
            self.song = None

    @classmethod
    def parse(cls, raw):
        page = cls()
        page.feed(raw)
        page.close()
        total = re.search(r"全部曲目索引[（(]([0-9]+)[）)]", raw)
        if not total or not 0 < len(page.rows) == int(total[1]) <= 10000:
            raise ValueError("Incomplete WMC index")
        return page.rows


def wmc_fetch():
    conn = HTTPSConnection("download.wmc.pub", timeout=10)
    try:
        conn.request("GET", "/songs", headers={"Accept": "text/html", "Accept-Encoding": "identity"})
        resp = conn.getresponse()
        if resp.status != 200:
            raise ValueError("WMC unavailable")
        raw = resp.read(3000001)
        if len(raw) > 3000000:
            raise ValueError("Index too large")
        return WmcIndex.parse(raw.decode("utf-8-sig"))
    finally:
        conn.close()


def wmc_key(s):
    return " ".join(unicodedata.normalize("NFKC", s).casefold().split())


def wmc_compare(index, snapshot, records):
    # Keep repeated IDs and repeated titles. One local package can satisfy one WMC row.
    refs = defaultdict(list)
    for ref in snapshot:
        name = ref.get("displayTitle", ref["title"]).strip() or "未知 [DX]"
        refs[(ref["shortid"], wmc_key(name), wmc_key(ref["artist"]))].append(ref)
    members = defaultdict(list)
    for data, removed in records:
        meta = json.loads(data)
        members[wmc_key(meta["title"])].append((meta, removed))
    counts = Counter(row[0] for row in index)
    result = []
    for seq, (sid, name, artist) in enumerate(index):
        ref = next(iter(refs.get((sid, wmc_key(name), wmc_key(artist)), [])), None)
        if ref:
            refs[(sid, wmc_key(name), wmc_key(artist))].pop(0)
        typ = {"00": "ST", "01": "DX"}.get(sid[:2], "宴")
        bare = "" if name == "未知 [DX]" and ref and not ref["title"] else name
        full = ("[" + typ + "] " if typ != "宴" else "") + bare
        oc = ref.get("isOc") if ref else None
        label = ref["title"] if oc else full.strip()
        levels = {k: v["raw"] for k, v in ref["levels"].items()} if ref else {}
        group = members.get(wmc_key(label), [])
        loose = [wmc_key(name), wmc_key("[OC] " + name), wmc_key(full)]
        status = "review" if group or any(members.get(k) for k in loose) else "missing"
        for i, (meta, removed) in enumerate(group):
            if wmc_key(meta["artist"]) != wmc_key(artist) or (levels and levels != meta["levels"]) or (not levels and (counts[sid] > 1 or typ == "宴")):
                continue
            status = "trash" if removed else "owned"
            group.pop(i)
            break
        result.append(dict(id=sid, title=name, artist=artist, kind=typ, version=ref["versionFolder"] if ref else "",
                           deleted=oc, levels=levels, status=status, duplicateId=counts[sid] > 1))
    return result


def wmc_report(catalog):
    with catalog.wmc_lock:
        if not catalog.wmc_rows or time.time() - catalog.wmc_checked >= 60:
            rows = wmc_fetch()
            catalog.wmc_rows, catalog.wmc_checked = rows, int(time.time())
        index, checked = catalog.wmc_rows, catalog.wmc_checked
    source = catalog.data / "wmc-index.json"
    refs = json.loads(source.read_text("utf8")) if source.is_file() else []
    with catalog.connect() as db:
        rows = db.execute("""SELECT c.metadata,v.removed_at FROM catalog_items c
            LEFT JOIN chart_visibility v ON c.content=v.content
            GROUP BY c.content ORDER BY v.removed_at IS NOT NULL,c.id""").fetchall()
    return dict(checked=checked, count=sum(removed is None for _, removed in rows),
                items=wmc_compare(index, refs, rows))


class CatalogConflict(Exception):
    """The requested change would overwrite a newer decision about this chart."""


class Catalog:
    def __init__(self, data, root, quota):
        self.data, self.root, self.quota = data, root, quota
        self.wmc_lock = threading.Lock()
        self.wmc_rows, self.wmc_checked = [], 0
        policy = data / "r2-min-level"
        self.r2_min = 12 if policy.is_file() and policy.read_text("ascii").strip() == "12" else 0
        self.uploads = data / "uploads"
        self.uploads.mkdir(parents=True, exist_ok=True)
        self.db = data / "catalog.sqlite3"
        self.write_lock = threading.Lock()
        # A cold identity lookup can open a large nested ZIP. Bound memory independently of uploads.
        self.identity_lock = threading.Lock()
        self.scanning = True
        with self.connect() as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS volumes(path TEXT PRIMARY KEY, stamp TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS charts(id TEXT PRIMARY KEY, path TEXT NOT NULL,
                  member TEXT, size INTEGER NOT NULL, metadata TEXT NOT NULL, uploaded INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS chart_path ON charts(path, uploaded);
                CREATE INDEX IF NOT EXISTS chart_size ON charts(size);
                CREATE TABLE IF NOT EXISTS fingerprints(id TEXT PRIMARY KEY REFERENCES charts(id) ON DELETE CASCADE,
                  raw TEXT, bare TEXT, with_cover TEXT, chart_sha TEXT, music_sha TEXT, version INTEGER NOT NULL DEFAULT 1);
                CREATE INDEX IF NOT EXISTS fingerprint_raw ON fingerprints(raw);
                CREATE INDEX IF NOT EXISTS fingerprint_bare ON fingerprints(bare);
                CREATE INDEX IF NOT EXISTS fingerprint_cover ON fingerprints(with_cover);
            """)
            columns = {column[1] for column in db.execute("PRAGMA table_info(fingerprints)")}
            for name, sql_type in (("chart_sha", "TEXT"), ("music_sha", "TEXT"), ("version", "INTEGER NOT NULL DEFAULT 1")):
                if name not in columns:
                    db.execute(f"ALTER TABLE fingerprints ADD COLUMN {name} {sql_type}")
            db.execute("CREATE INDEX IF NOT EXISTS fingerprint_pair ON fingerprints(chart_sha,music_sha)")
            # Keep visibility independent of the source files and scan/reconciliation cycles.
            # Repacking, renaming or changing a cover must not republish a removed song.
            db.executescript("""
                CREATE TABLE IF NOT EXISTS chart_visibility(
                    content TEXT PRIMARY KEY, version INTEGER NOT NULL, removed_at INTEGER);
                CREATE TABLE IF NOT EXISTS held_chart_ids(id TEXT PRIMARY KEY, content TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS held_by_content ON held_chart_ids(content);
                CREATE VIEW IF NOT EXISTS catalog_items AS
                  SELECT c.*, c.rowid AS sequence, f.raw, f.chart_sha, f.music_sha,
                    COALESCE(f.chart_sha || ':' || f.music_sha, 'zip:' || f.raw, h.content, 'id:' || c.id) AS content
                  FROM charts c LEFT JOIN fingerprints f ON f.id=c.id LEFT JOIN held_chart_ids h ON h.id=c.id;
                CREATE VIEW IF NOT EXISTS published_charts AS
                  SELECT c.* FROM catalog_items c LEFT JOIN chart_visibility v ON v.content=c.content
                  WHERE v.removed_at IS NULL;
            """)
        for partial in self.uploads.glob(".part-*"):
            remove_if_present(partial)
        self.reconcile_uploads()

    @contextmanager
    def connect(self):
        db = sqlite3.connect(str(self.db), timeout=15)
        try:
            db.execute("PRAGMA foreign_keys=ON")
            with db:
                yield db
        finally:
            db.close()

    def reconcile_uploads(self):
        with self.connect() as db:
            known = set()
            for chart_id, path, metadata in db.execute(
                    "SELECT id,path,metadata FROM charts WHERE uploaded=1").fetchall():
                if Path(path).is_file():
                    known.add(chart_id)
                    if "hasCover" not in json.loads(metadata):
                        try:
                            with ZipFile(path) as archive:
                                meta = chart_metadata(archive)
                            db.execute("UPDATE charts SET metadata=? WHERE id=?", (json.dumps(meta), chart_id))
                        except (OSError, BadZipFile, ValueError, NotImplementedError, RuntimeError):
                            print(f"Unable to refresh stored upload {chart_id}", flush=True)
                else:
                    db.execute("DELETE FROM charts WHERE id=?", (chart_id,))
            for path in self.uploads.glob("*.zip"):
                if path.stem in known or not ID_PATTERN.fullmatch(path.stem):
                    continue
                try:
                    with ZipFile(path) as archive:
                        meta = chart_metadata(archive)
                    db.execute("INSERT OR IGNORE INTO charts VALUES (?,?,NULL,?,?,1)",
                               (path.stem, str(path), path.stat().st_size, json.dumps(meta)))
                except (OSError, BadZipFile, ValueError, NotImplementedError, RuntimeError):
                    print(f"Unable to index stored upload {path.name}", flush=True)

    def scan(self):
        if self.root is None:
            return
        if not self.root.is_dir():
            raise OSError("Chart root is not available")
        paths = sorted(p for p in self.root.rglob("*") if p.is_file() and p.suffix.lower() == ".zip"
                       and self.uploads not in p.parents and self.root in p.resolve().parents)
        with self.connect() as db:
            known = dict(db.execute("SELECT path,stamp FROM volumes"))
        for path in paths:
            try:
                state = path.stat()
                stamp = f"{INDEX_VERSION}:{state.st_size}:{state.st_mtime_ns}"
                if known.get(str(path)) == stamp:
                    continue
                rows = self.index_zip(path, state.st_size)
                with self.connect() as db:
                    db.execute("DELETE FROM charts WHERE path=? AND uploaded=0", (str(path),))
                    db.executemany("INSERT INTO charts VALUES (?,?,?,?,?,0)", rows)
                    db.execute("INSERT OR REPLACE INTO volumes VALUES (?,?)", (str(path), stamp))
            except (OSError, BadZipFile, ValueError, NotImplementedError, RuntimeError):
                print(f"Unable to index {path.name}", flush=True)
        gone = set(known).difference(map(str, paths))
        with self.connect() as db:
            for path in gone:
                db.execute("DELETE FROM charts WHERE path=? AND uploaded=0", (path,))
                db.execute("DELETE FROM volumes WHERE path=?", (path,))

    @staticmethod
    def index_zip(path, size):
        rows = []
        with ZipFile(path) as outer:
            try:
                meta = chart_metadata(outer)
                return [(pack_id(path), str(path), None, size, json.dumps(meta))]
            except ValueError:
                pass
            for member in outer.infolist():
                if (member.is_dir() or not member.filename.lower().endswith(".zip")
                        or outer.getinfo(member.filename) is not member):
                    continue
                try:
                    with nested_zip(path, outer, member) as inner:
                        meta = chart_metadata(inner)
                    rows.append((pack_id(path, member.filename), str(path), member.filename, member.file_size,
                                 json.dumps(meta)))
                except (OSError, BadZipFile, ValueError, NotImplementedError, RuntimeError):
                    continue
        return rows

    def scan_loop(self):
        while True:
            self.scanning = True
            try:
                self.scan()
            except OSError as error:
                print(str(error), flush=True)
            finally:
                self.scanning = False
            self.index_fingerprints()
            time.sleep(90)

    def index_fingerprints(self):
        with self.connect() as db:
            rows = db.execute("""SELECT c.id,c.path,c.member,c.size FROM charts c
                LEFT JOIN fingerprints f ON f.id=c.id WHERE (f.id IS NULL OR f.version<>?) AND c.size BETWEEN 1 AND ?
                ORDER BY c.path,c.id""", (FINGERPRINT_VERSION, MAX_MEMBER)).fetchall()
        for chart_id, path, member, size in rows:
            try:
                raw = package_bytes(Path(path), member, size, MAX_MEMBER)
                bare, covered = room_files(raw) if size <= MAX_UPLOAD else ({}, {})
                with self.connect() as db:
                    self.remember(db, chart_id, raw, bare, covered, content_pair(raw, bare))
            except (OSError, BadZipFile, ValueError, NotImplementedError, KeyError, RuntimeError, zlib.error):
                continue

    @staticmethod
    def remember(db, chart_id, raw, bare, covered, fingerprints):
        db.execute("""INSERT OR REPLACE INTO fingerprints(id,raw,bare,with_cover,chart_sha,music_sha,version)
            VALUES (?,?,?,?,?,?,?)""", (chart_id, hashlib.sha256(raw).hexdigest(), room_digest(bare), room_digest(covered),
            *fingerprints, FINGERPRINT_VERSION))

    def identity(self, chart_id):
        """Return only file digests and lengths. Neither a path nor the package leaves the provider."""
        with self.connect() as db:
            row = db.execute("SELECT path,member,size FROM published_charts WHERE id=?", (chart_id,)).fetchone()
        if not row:
            raise FileNotFoundError()
        path, member, size = row
        state = Path(path).stat()
        with self.identity_lock:
            return self._identity(chart_id, path, member, size, state.st_size, state.st_mtime_ns)

    @lru_cache(maxsize=4096)
    def _identity(self, chart_id, path, member, size, outer_size, modified):
        # A path-based catalog ID can survive replacement of its volume. Cache by volume revision too.
        raw = package_bytes(Path(path), member, size, MAX_MEMBER)
        with ZipFile(io.BytesIO(raw)) as archive:
            main = main_zip_entries(archive)
            if main is None:
                raise ValueError("No unique chart and music pair")
            chart_size, music_size = main[0].file_size, main[1].file_size
        bare, covered = room_files(raw) if size <= MAX_UPLOAD else ({}, {})
        pair = content_pair(raw, bare)
        state = Path(path).stat()
        if (state.st_size, state.st_mtime_ns) != (outer_size, modified):
            raise FileNotFoundError()
        # On a fresh scan the background indexer may not yet have reached this song.
        with self.connect() as db:
            current = db.execute("SELECT path,member,size FROM published_charts WHERE id=?", (chart_id,)).fetchone()
            if current != (path, member, size):
                raise FileNotFoundError()
            row = db.execute("SELECT chart_sha,music_sha,bare,with_cover,version FROM fingerprints WHERE id=?",
                             (chart_id,)).fetchone()
            if row != (*pair, room_digest(bare), room_digest(covered), FINGERPRINT_VERSION):
                self.remember(db, chart_id, raw, bare, covered, pair)
        return {"id": chart_id, "chartSha256": pair[0], "musicSha256": pair[1],
                "chartBytes": chart_size, "musicBytes": music_size, "roomHash": room_digest(covered or bare)}

    def find_package(self, digest, size):
        if not ID_PATTERN.fullmatch(digest) or not 0 < size <= MAX_UPLOAD:
            raise ValueError("Provide a ZIP SHA-256 and its byte length")
        with self.connect() as db:
            rows = db.execute("""SELECT c.id,c.path,c.member,c.size,c.metadata FROM published_charts c
                WHERE c.size=? AND (c.id=? OR c.raw=? OR c.raw IS NULL)
                ORDER BY c.uploaded, CASE WHEN c.raw=? THEN 0 ELSE 1 END LIMIT 32""",
                              (size, digest, digest, digest)).fetchall()
        for row in rows:
            try:
                if hashlib.sha256(package_bytes(Path(row[1]), row[2], size)).hexdigest() == digest:
                    return indexed_item(row)
            except (OSError, BadZipFile, ValueError, NotImplementedError, KeyError, RuntimeError, zlib.error):
                continue

    def find_room_package(self, digest):
        with self.connect() as db:
            rows = db.execute("""SELECT c.path,c.member,c.size FROM fingerprints f JOIN published_charts c ON c.id=f.id
                WHERE f.bare=? OR f.with_cover=? ORDER BY c.uploaded LIMIT 8""", (digest, digest)).fetchall()
        for path, member, size in rows:
            try:
                bare, covered = room_files(package_bytes(Path(path), member, size))
                selected = covered if room_digest(covered) == digest else bare if room_digest(bare) == digest else None
                if selected is None:
                    continue
                out = io.BytesIO()
                with ZipFile(out, "w", compression=ZIP_STORED, allowZip64=False) as archive:
                    for name, data in sorted(selected.items()):
                        archive.writestr(name, data)
                return out.getvalue()
            except (OSError, BadZipFile, ValueError, NotImplementedError, KeyError, RuntimeError, zlib.error):
                continue

    def find_content(self, chart_sha, music_sha):
        if not ID_PATTERN.fullmatch(chart_sha) or not ID_PATTERN.fullmatch(music_sha):
            raise ValueError("Provide both the maidata.txt and music SHA-256")
        with self.connect() as db:
            rows = db.execute("""SELECT c.id,c.path,c.member,c.size,c.metadata FROM published_charts c
                WHERE c.chart_sha=? AND c.music_sha=? ORDER BY c.uploaded LIMIT 16""",
                              (chart_sha, music_sha)).fetchall()
        for row in rows:
            try:
                raw = package_bytes(Path(row[1]), row[2], row[3], MAX_MEMBER)
                if content_pair(raw) == (chart_sha, music_sha):
                    return indexed_item(row)
            except (OSError, BadZipFile, ValueError, NotImplementedError, KeyError, RuntimeError, zlib.error):
                continue

    def held(self, chart_sha, music_sha):
        if not all(ID_PATTERN.fullmatch(s) for s in (chart_sha, music_sha)):
            raise ValueError("Provide both the maidata.txt and music SHA-256")
        with self.connect() as db:
            return db.execute("""SELECT 1 FROM chart_visibility WHERE content=? AND removed_at IS NOT NULL""",
                              (chart_sha + ":" + music_sha,)).fetchone() is not None

    @staticmethod
    def _admin_revision(row):
        # Changing the bytes at an indexed path or restoring a song invalidates a stale dialog.
        return hashlib.sha256(json.dumps(row, separators=(",", ":")).encode()).hexdigest()

    def admin_previews(self, identities):
        """Look up one statistics page by both digests, including retained catalogue entries."""
        if not isinstance(identities, list) or len(identities) > 50:
            raise ValueError()
        items = {}
        # A cover match can end iteration early, including on the last row of a
        # full page. Older sqlite3 bindings require finalizing that cursor first.
        with self.connect() as db, closing(db.cursor()) as cursor:
            for key in identities:
                if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}:[a-f0-9]{64}", key):
                    raise ValueError()
                rows = cursor.execute("""SELECT c.id,c.metadata FROM fingerprints f JOIN charts c ON f.id=c.id
                    WHERE f.chart_sha=? AND f.music_sha=? ORDER BY c.uploaded,c.id""", key.split(":"))
                for chart_id, raw in rows:
                    metadata = json.loads(raw)
                    cover = bool(metadata.get("hasCover"))
                    items[key] = {"id": chart_id, "levels": metadata.get("levels", {}), "hasCover": cover}
                    if cover:
                        break
        return items

    _admin_rows = """SELECT c.id,c.path,c.member,c.size,c.metadata,c.uploaded,c.sequence,
                     c.content,c.raw,v.removed_at,COALESCE(v.version,0)
                     FROM catalog_items c LEFT JOIN chart_visibility v ON c.content=v.content"""

    def admin_list(self, params):
        value = lambda key, default="": params.get(key, [default])[0].strip()
        view = value("view", "active")
        query, level = value("q").casefold(), value("level")
        offset, limit = int(value("offset", "0")), int(value("limit", "20"))
        if view not in ("active", "trash") or len(query) > 200 or len(level) > 24 or offset < 0 or not 1 <= limit <= 100:
            raise ValueError("请检查筛选条件和分页参数。")
        with self.connect() as db:
            rows = db.execute(self._admin_rows + " ORDER BY c.uploaded,c.id").fetchall()
        # The representative and group match the unified player catalogue, including nested ZIPs.
        groups = {}
        for row in rows:
            groups.setdefault(row[7], []).append(row)
        counts = {"active": 0, "trash": 0}
        results = []
        for group in groups.values():
            row = group[0]
            state = "trash" if row[9] is not None else "active"
            counts[state] += 1
            if state != view:
                continue
            item = indexed_item(row)
            if query and query not in " ".join((item["title"], item["artist"], item["filename"], item["id"])).casefold():
                continue
            if level and not any(self.level_matches(label, level, None, None) for label in item["levels"].values()):
                continue
            item.update(removedAt=row[9], uploaded=bool(row[5]), copies=len(group),
                        revision=self._admin_revision(group) if row[8] else None)
            newest = row[9] if state == "trash" else row[6] if row[5] else 0
            results.append((-newest, item["title"].casefold(), item["id"], item))
        results.sort()
        return {"items": [r[3] for r in results[offset:offset + limit]], "view": view, "counts": counts,
                "total": len(results), "limit": limit, "offset": offset, "scanning": self.scanning}

    def set_visibility(self, chart_id, action, revision):
        if (action not in ("trash", "restore") or not isinstance(revision, str)
                or not ID_PATTERN.fullmatch(revision) or not ID_PATTERN.fullmatch(chart_id)):
            raise ValueError("请指定谱面、操作和列表版本。")
        with self.write_lock, self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            current = db.execute("SELECT content FROM catalog_items WHERE id=?", (chart_id,)).fetchone()
            if current is None:
                raise FileNotFoundError()
            key = current[0]
            group = db.execute(self._admin_rows + " WHERE c.content=? ORDER BY c.uploaded,c.id", (key,)).fetchall()
            row = group[0]
            if (not row[8] or row[0] != chart_id or (row[9] is None) != (action == "trash")
                    or self._admin_revision(group) != revision):
                raise CatalogConflict("谱面或状态已变化，请刷新后重新确认。")
            removed = int(time.time() * 1000) if action == "trash" else None
            if removed is not None:
                # Preserve the block for a known ID during a rescan until fingerprints are rebuilt.
                db.executemany("INSERT OR REPLACE INTO held_chart_ids(id,content) VALUES(?,?)",
                               [(r[0], key) for r in group])
            else:
                if not any(Path(r[1]).is_file() for r in group):
                    raise CatalogConflict("源文件暂不可用，请检查谱库后重试。")
                db.execute("DELETE FROM held_chart_ids WHERE content=?", (key,))
            db.execute("INSERT OR REPLACE INTO chart_visibility(content,version,removed_at) VALUES (?,?,?)",
                       (key, row[10] + 1, removed))
        return {"id": chart_id, "removedAt": removed, "affected": [r[0] for r in group]}

    def catalog_revision(self, r2=False):
        digest = hashlib.sha256(b"adx-catalog-v1\0")
        with self.connect() as db:
            for row in db.execute("""
                SELECT c.id,c.member,c.size,c.metadata,v.stamp
                FROM published_charts c LEFT JOIN volumes v ON v.path=c.path AND c.uploaded=0
                ORDER BY c.id
            """):
                if r2 and not r2_allowed(json.loads(row[3]), self.r2_min):
                    continue
                digest.update(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
                digest.update(b"\n")
        return digest.hexdigest()

    def chart_stats(self, chart_id):
        """Small, storage-internal labels. Do not reopen a ZIP just to count a download."""
        with self.connect() as db:
            row = db.execute("""SELECT metadata,chart_sha,music_sha,raw FROM published_charts
                WHERE id=?""", (chart_id,)).fetchone()
        if not row:
            return None
        metadata = json.loads(row[0])
        identity = row[1] + ":" + row[2] if row[1] and row[2] else None
        return {"identity": identity, "r2Allowed": r2_allowed(metadata, self.r2_min), "title": (metadata.get("title") or "")[:80],
                "artist": (metadata.get("artist") or "")[:80], "archiveSha256": row[3]}

    def list_charts(self, params):
        def arg(name, default=""):
            return params.get(name, [default])[0]

        q, level = arg("q").casefold(), arg("level").strip()
        slot = arg("slot")
        minimum = float(arg("min")) if arg("min") else None
        maximum = float(arg("max")) if arg("max") else None
        if not all(value is None or 0 <= value <= 20 for value in (minimum, maximum)):
            raise ValueError("Level bounds must be between 0 and 20")
        if minimum is not None and maximum is not None and maximum < minimum:
            raise ValueError("max must be at least min")
        if slot and slot not in "1 2 3 4 5 6 7".split():
            raise ValueError("slot must be between 1 and 7")
        offset = max(0, int(arg("offset", "0")))
        limit = min(200, max(1, int(arg("limit", "50"))))
        with self.connect() as db:
            if arg("unified") == "1":
                rows = db.execute("""SELECT id,path,member,size,metadata,chart_sha,music_sha
                    FROM published_charts ORDER BY uploaded,id""").fetchall()
            else:
                rows = db.execute("SELECT id,path,member,size,metadata FROM published_charts").fetchall()
        items = []
        seen = set()
        for row in rows:
            if len(row) == 7 and row[5] and row[6]:
                pair = row[5], row[6]
                if pair in seen:
                    continue
                seen.add(pair)
            item = indexed_item(row)
            if q and q not in f"{item['title']} {item['artist']} {item['filename']}".casefold():
                continue
            if arg("r2") == "1" and not r2_allowed(item, self.r2_min):
                continue
            labels = [label for key, label in item["levels"].items() if not slot or slot == key]
            if not any(self.level_matches(label, level, minimum, maximum) for label in labels):
                continue
            items.append(item)
        items.sort(key=lambda item: (item["title"].casefold(), item["id"]))
        return {"items": items[offset:offset + limit], "total": len(items), "offset": offset,
                "limit": limit, "scanning": self.scanning}

    @staticmethod
    def level_matches(label, level, low, high):
        if (not level or level == label) and low is None and high is None:
            return True
        try:
            number = float(label[:-1]) + 0.6 if label.endswith("+") else float(label)
        except ValueError:
            return False
        if level and label != level:
            if re.fullmatch(r"\d+\+?", level):
                base = int(level.rstrip("+"))
                lower, upper = (base + 0.6, base + 1) if level.endswith("+") else (base, base + 0.6)
                if not lower <= number < upper:
                    return False
            else:
                try:
                    if float(level) != number:
                        return False
                except ValueError:
                    return False
        return (low is None or number >= low) and (high is None or number <= high)

    def upload(self, stream, length, expected_sha=None):
        if not 0 < length <= MAX_UPLOAD:
            raise ValueError("ZIP must be between 1 byte and 24 MiB")
        with self.write_lock:
            with self.connect() as db:
                used = db.execute("SELECT COALESCE(SUM(size),0) FROM charts WHERE uploaded=1").fetchone()[0]
            if shutil.disk_usage(self.uploads).free < length + 64 * 1024**2:
                raise OverflowError("Not enough free disk space to receive a chart")
            fd, name = tempfile.mkstemp(prefix=".part-", dir=str(self.uploads))
            pending = Path(name)
            try:
                digest = hashlib.sha256()
                remaining = length
                with os.fdopen(fd, "wb") as handle:
                    while remaining:
                        chunk = stream.read(min(65536, remaining))
                        if not chunk:
                            raise ValueError("Upload was interrupted")
                        remaining -= len(chunk)
                        digest.update(chunk)
                        handle.write(chunk)
                    handle.flush()
                    os.fsync(handle.fileno())
                chart_id = digest.hexdigest()
                if expected_sha is not None and chart_id != expected_sha:
                    raise ValueError("ZIP SHA-256 does not match")
                existing = self.find_package(chart_id, length)
                if existing:
                    return {**existing, "reused": True}
                with ZipFile(pending) as archive:
                    metadata = chart_metadata(archive, upload=True)
                raw = pending.read_bytes()
                bare, covered = room_files(raw)
                fingerprints = content_pair(raw, bare)
                with self.connect() as db:
                    pair = ":".join(fingerprints) if all(fingerprints) else ""
                    if db.execute("""SELECT 1 FROM chart_visibility
                                     WHERE content IN (?,?) AND removed_at IS NOT NULL""",
                                  (pair, "zip:" + chart_id)).fetchone():
                        raise CatalogConflict("该谱已下架，请联系管理员从回收站恢复。")
                if all(fingerprints):
                    existing = self.find_content(*fingerprints)
                    if existing:
                        return {**existing, "reused": True}
                if used + length > self.quota:
                    raise OverflowError("Chart storage quota reached")
                path = self.uploads / f"{chart_id}.zip"
                with self.connect() as db:
                    if not path.is_file():
                        pending.replace(path)
                    db.execute("INSERT OR IGNORE INTO charts VALUES (?,?,NULL,?,?,1)",
                               (chart_id, str(path), length, json.dumps(metadata)))
                    self.remember(db, chart_id, raw, bare, covered, fingerprints)
                return {"id": chart_id, "bytes": length, "reused": False, **metadata}
            finally:
                remove_if_present(pending)


class Handler(BaseHTTPRequestHandler):
    def handle_one_request(self):
        # A new filter, page or tab cancels pending covers, including idle sockets.
        try:
            return super().handle_one_request()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            self.close_connection = True

    def log_message(self, _format, *args):
        pass

    def json(self, value, status=200):
        body = json.dumps(value, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, no-store")
        self.end_headers()
        self.wfile.write(body)

    def authenticated(self):
        self.connection.settimeout(180)
        supplied = self.headers.get("X-Storage-Secret", "").encode()
        if not hmac.compare_digest(supplied, self.server.secret):
            self.json({"error": "Unauthorized"}, 401)
            return False
        return True

    def save_activity_events(self):
        catalog = self.server.catalog
        if catalog.root is None or not catalog.root.is_dir():
            return self.json({"error": "PC log storage unavailable"}, 503)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                return self.json({"error": "Invalid activity batch length"}, 413)
            events = json.loads(self.rfile.read(length).decode("utf-8"))
            if (not isinstance(events, list) or not 0 < len(events) <= 100 or any(
                    not isinstance(event, dict) or event.get("kind") not in ("room", "download")
                    or not re.fullmatch(r"[a-f0-9-]{36}", str(event.get("id"))) for event in events)):
                return self.json({"error": "Invalid activity batch"}, 400)
        except ValueError:
            return self.json({"error": "Invalid activity batch"}, 400)

        path = catalog.data / "logs" / "activity.sqlite3"
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with closing(sqlite3.connect(str(path))) as db, db:
                db.execute("""CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY,
                           id TEXT NOT NULL UNIQUE, received INTEGER NOT NULL, payload TEXT NOT NULL)""")
                now = int(time.time())
                db.executemany("INSERT OR IGNORE INTO events(id,received,payload) VALUES (?,?,?)",
                               [(event["id"], now, json.dumps(event, ensure_ascii=False)) for event in events])
                db.execute("DELETE FROM events WHERE received < ? OR seq <= (SELECT max(seq)-100000 FROM events)",
                           (now - 30 * 86400,))
        except (OSError, sqlite3.Error):
            return self.json({"error": "PC log storage unavailable"}, 503)
        return self.json({"ok": True})

    def do_GET(self):
        if not self.authenticated():
            return
        url = urlsplit(self.path)
        try:
            if url.path == "/health":
                return self.json({"ok": True})
            if url.path == "/catalog-revision":
                return self.json({"sha256": self.server.catalog.catalog_revision(url.query == "r2=1")})
            if url.path == "/admin/wmc":
                try:
                    return self.json(wmc_report(self.server.catalog))
                except (ValueError, OSError, HTTPException, KeyError):
                    return self.json({"error": "WMC 曲目索引暂时无法读取或不完整，请稍后再试。"}, 503)
            if url.path == "/admin/charts":
                return self.json(self.server.catalog.admin_list(parse_qs(url.query)))
            if url.path == "/admin/duplicates":
                args = parse_qs(url.query)
                chart = args.get("chartSha256", [""])[0]
                music = args.get("musicSha256", [""])[0]
                if self.server.catalog.held(chart, music):
                    return self.json({"chart": None, "inTrash": True})
                return self.json({"chart": self.server.catalog.find_content(chart, music)})
            match = re.fullmatch(r"/admin/charts/([a-f0-9]{64})/thumbnail", url.path)
            if match:
                return self.thumbnail(match[1], admin=True)
            if url.path == "/uploaded-archives":
                # Only completed, validated uploads. The initial read-only catalog is seeded separately.
                with self.server.catalog.connect() as db:
                    rows = db.execute("""SELECT id,size,metadata FROM published_charts
                        WHERE uploaded=1 AND id=raw AND member IS NULL ORDER BY id""").fetchall()
                return self.json({"items": [{"id": row[0], "bytes": row[1], "r2Allowed": r2_allowed(json.loads(row[2]), self.server.catalog.r2_min)} for row in rows]})
            if url.path == "/charts":
                return self.json(self.server.catalog.list_charts(parse_qs(url.query)))
            if url.path == "/duplicates":
                arguments = parse_qs(url.query)
                if "chartSha256" in arguments or "musicSha256" in arguments:
                    chart = arguments.get("chartSha256", [""])[0]
                    music = arguments.get("musicSha256", [""])[0]
                    return self.json({"chart": self.server.catalog.find_content(chart, music)})
                digest = arguments.get("sha256", [""])[0]
                size = int(arguments.get("bytes", ["0"])[0])
                return self.json({"chart": self.server.catalog.find_package(digest, size)})
            match = re.fullmatch(r"/room-package/([a-f0-9]{64})", url.path)
            if match:
                data = self.server.catalog.find_room_package(match[1])
                if data is None:
                    return self.json({"error": "No identical room package in this library"}, 404)
                return self.send_zip(io.BytesIO(data), "chart.zip", len(data))
            match = re.fullmatch(r"/charts/([a-f0-9]{64})/identity", url.path)
            if match:
                try:
                    return self.json(self.server.catalog.identity(match[1]))
                except (BadZipFile, KeyError, NotImplementedError, RuntimeError, zlib.error):
                    return self.json({"error": "Archive unavailable"}, 422)
            match = re.fullmatch(r"/charts/([a-f0-9]{64})/thumbnail", url.path)
            if match:
                return self.thumbnail(match[1])
            match = re.fullmatch(r"/charts/([a-f0-9]{64})/revision", url.path)
            if match:
                _, _, size, revision = self.chart_revision(match[1])
                return self.json({"bytes": size, "revision": revision, "stats": self.server.catalog.chart_stats(match[1])})
            match = re.fullmatch(r"/charts/([a-f0-9]{64})", url.path)
            if match:
                return self.download(match[1])
            self.json({"error": "Not found"}, 404)
        except ValueError as error:
            self.json({"error": str(error)}, 400)
        except FileNotFoundError:
            self.json({"error": "Archive changed or is offline"}, 404)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return

    def download(self, chart_id):
        with self.server.catalog.connect() as db:
            row = db.execute("SELECT path,member,size,metadata FROM published_charts WHERE id=?", (chart_id,)).fetchone()
        if row is None:
            return self.json({"error": "Chart not found"}, 404)
        file, member, expected_size, metadata = row
        path = Path(file)
        try:
            if member:
                with ZipFile(path) as archive:
                    info = archive.getinfo(member)
                    if info.file_size != expected_size:
                        raise FileNotFoundError()
                    with archive.open(info) as stream:
                        return self.send_zip(stream, PurePosixPath(member).name, expected_size, chart_id)
            with path.open("rb") as stream:
                if os.fstat(stream.fileno()).st_size != expected_size:
                    raise FileNotFoundError()
                title = json.loads(metadata)["title"]
                return self.send_zip(stream, title + ".zip" if title else path.name, expected_size, chart_id)
        except (FileNotFoundError, KeyError):
            self.json({"error": "Archive changed or is offline"}, 404)

    def chart_revision(self, chart_id):
        with self.server.catalog.connect() as db:
            row = db.execute("SELECT path,member,size FROM published_charts WHERE id=?", (chart_id,)).fetchone()
        if row is None:
            raise FileNotFoundError()
        path, member, size = row
        state = Path(path).stat()
        if not member and state.st_size != size:
            raise FileNotFoundError()
        revision = hashlib.sha256(f"{chart_id}:{size}:{state.st_size}:{state.st_mtime_ns}".encode()).hexdigest()
        return Path(path), member, size, revision

    def oss_transfer(self, chart_id):
        length = int(self.headers.get("Content-Length", "0"))
        if not 0 < length <= 8192:
            return self.json({"error": "Invalid OSS request length"}, 400)
        payload = json.loads(self.rfile.read(length).decode())
        url = payload.get("url") if isinstance(payload, dict) else None
        if not isinstance(url, str):
            return self.json({"error": "Invalid OSS URL"}, 400)
        if chart_id is not None:
            return self.oss_cache(chart_id, payload, url)
        size, digest = payload.get("bytes"), payload.get("sha256")
        if type(size) is not int or not 0 < size <= MAX_UPLOAD or not ID_PATTERN.fullmatch(str(digest)):
            return self.json({"error": "Invalid ZIP size or SHA-256"}, 400)
        if not self.server.incoming.acquire(blocking=False):
            return self.json({"error": "Another chart upload is in progress"}, 429)
        try:
            connection, response = oss_request(url, OSS_INCOMING, "GET")
            try:
                if response.status != 200 or response.getheader("Content-Length") != str(size):
                    return self.json({"error": "OSS package is unavailable"}, 502)
                result = self.server.catalog.upload(response, size, expected_sha=digest)
                return self.json(result, 200 if result["reused"] else 201)
            finally:
                connection.close()
        finally:
            self.server.incoming.release()

    def oss_cache(self, chart_id, payload, url):
        path, member, size, revision = self.chart_revision(chart_id)
        if payload.get("revision") != revision or not 0 < size <= MAX_UPLOAD:
            return self.json({"error": "Archive changed or is too large for OSS"}, 409)
        data = package_bytes(path, member, size)
        if self.chart_revision(chart_id)[3] != revision:
            return self.json({"error": "Archive changed"}, 409)
        connection, response = oss_request(url, OSS_CACHE, "PUT", body=data, headers={
            "Content-Type": "application/zip", "Content-Length": str(size), "x-oss-forbid-overwrite": "true",
        })
        try:
            if response.status not in (200, 409):
                return self.json({"error": "OSS cache write failed"}, 502)
            return self.json({"bytes": size, "revision": revision})
        finally:
            connection.close()

    def thumbnail(self, chart_id, admin=False):
        with self.server.catalog.connect() as db:
            query = ("SELECT path,member FROM charts WHERE id=?" if admin else
                     "SELECT path,member FROM published_charts WHERE id=?")
            row = db.execute(query, (chart_id,)).fetchone()
        if row is None:
            return self.json({"error": "Chart not found"}, 404)
        name, member = row
        path = Path(name)
        try:
            with ZipFile(path) as original:
                if member:
                    with nested_zip(path, original, original.getinfo(member)) as inner:
                        cover = read_cover(inner)
                else:
                    cover = read_cover(original)
        except (FileNotFoundError, KeyError):
            return self.json({"error": "Archive changed or is offline"}, 404)
        except (OSError, BadZipFile, ValueError, NotImplementedError, RuntimeError, zlib.error):
            return self.json({"error": "Cover image could not be read"}, 422)
        if cover is None:
            return self.json({"error": "Chart has no cover"}, 404)
        data, kind, processed = cover
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, no-store")
        if processed:
            self.send_header("X-ADX-Thumbnail", "1")
        self.end_headers()
        self.wfile.write(data)

    def send_zip(self, stream, name, size, chart_id=None):
        stats = self.server.catalog.chart_stats(chart_id) if chart_id else None
        self.send_response(200)
        if stats:
            self.send_header("X-ADX-Chart-Stats", quote(json.dumps(stats, ensure_ascii=False), safe=""))
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Length", str(size))
        self.send_header("Content-Disposition", "attachment; filename*=UTF-8''" + quote(name, safe=""))
        self.send_header("Cache-Control", "private, no-store")
        self.end_headers()
        shutil.copyfileobj(stream, self.wfile, 65536)

    def do_POST(self):
        if not self.authenticated():
            return
        if self.path == "/admin/previews":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 8192:
                    raise ValueError()
                return self.json(self.server.catalog.admin_previews(json.loads(self.rfile.read(length))))
            except ValueError:
                return self.json({"error": "请检查统计页谱面摘要。"}, 400)
        change = re.fullmatch(r"/admin/charts/([a-f0-9]{64})", self.path)
        if change:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 1024:
                    raise ValueError()
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict) or set(payload) != {"action", "revision"}:
                    raise ValueError()
                result = self.server.catalog.set_visibility(change[1], payload["action"], payload["revision"])
                return self.json(result)
            except ValueError:
                return self.json({"error": "请指定谱面、操作和列表版本。"}, 400)
            except FileNotFoundError:
                return self.json({"error": "未找到这份谱面。"}, 404)
            except CatalogConflict as error:
                return self.json({"error": str(error)}, 409)
            except sqlite3.Error:
                return self.json({"error": "谱库状态未能保存，请刷新后重试。"}, 503)
        if self.path == "/activity-events":
            return self.save_activity_events()
        cache = re.fullmatch(r"/charts/([a-f0-9]{64})/oss-cache", self.path)
        if self.path == "/oss-import" or cache:
            try:
                return self.oss_transfer(cache[1] if cache else None)
            except CatalogConflict as error:
                return self.json({"error": str(error)}, 409)
            except OverflowError as error:
                return self.json({"error": str(error)}, 507)
            except (BadZipFile, ValueError, NotImplementedError, RuntimeError, zlib.error) as error:
                return self.json({"error": str(error)}, 400)
            except (FileNotFoundError, KeyError):
                return self.json({"error": "Archive changed or is offline"}, 404)
            except (HTTPException, OSError):
                return self.json({"error": "OSS transfer failed"}, 502)
        if self.path == "/validate":
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_UPLOAD:
                    return self.json({"error": "ZIP must be between 1 byte and 24 MiB"}, 413)
                data = self.rfile.read(length)
                if len(data) != length:
                    return self.json({"error": "Upload was interrupted"}, 400)
                with ZipFile(io.BytesIO(data)) as archive:
                    metadata = chart_metadata(archive, upload=True)
                chart_sha, music_sha = content_pair(data)
                return self.json({**metadata, "chartSha256": chart_sha, "musicSha256": music_sha})
            except (BadZipFile, ValueError, NotImplementedError, RuntimeError, zlib.error) as error:
                return self.json({"error": str(error)}, 400)
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                return
        if self.path != "/charts":
            return self.json({"error": "Not found"}, 404)
        if not self.server.incoming.acquire(blocking=False):
            return self.json({"error": "Another chart upload is in progress"}, 429)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            result = self.server.catalog.upload(self.rfile, length)
            self.json(result, 200 if result["reused"] else 201)
        except CatalogConflict as error:
            self.json({"error": str(error)}, 409)
        except OverflowError as error:
            self.json({"error": str(error)}, 507)
        except (BadZipFile, ValueError, NotImplementedError, RuntimeError) as error:
            self.json({"error": str(error)}, 400)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            pass
        finally:
            self.server.incoming.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--root", type=Path)
    parser.add_argument("--quota", type=int, default=256 * 1024**2)
    parser.add_argument("--secret-file", type=Path)
    args = parser.parse_args()
    if args.secret_file:
        lines = args.secret_file.read_text(encoding="ascii").splitlines()
        secret = next((line.partition("=")[2] for line in lines if line.startswith("ADX_STORAGE_SECRET=")), "")
    else:
        secret = os.environ.get("ADX_STORAGE_SECRET", "")
    secret = secret.encode()
    if len(secret) < 32:
        parser.error("ADX_STORAGE_SECRET is too short")
    with LibraryServer(("127.0.0.1", args.port), Handler) as server:
        catalog = Catalog(args.data.resolve(), args.root.resolve() if args.root else None, args.quota)
        server.catalog, server.secret = catalog, secret
        server.incoming = threading.BoundedSemaphore(1)
        threading.Thread(target=catalog.scan_loop, daemon=True).start()
        if args.root and args.secret_file:
            match_config = args.secret_file.with_name("chart-match.json")
            if match_config.is_file():
                try:
                    from cloudflare.pc_link import start as start_matches
                    start_matches(catalog, match_config)
                except (ImportError, OSError):
                    # Local storage and the existing tunnel remain independent of this optional connector.
                    pass
        server.serve_forever()


if __name__ == "__main__":
    main()
