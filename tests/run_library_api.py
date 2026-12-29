"""Integration test against real temporary gateway and storage processes."""

import json
import hashlib
import hmac
import ipaddress
import os
import secrets
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import closing
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile
from urllib.error import HTTPError, URLError
from urllib.parse import urlunsplit
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from library import content_pair, room_digest, room_files
from test_library import fixture, repack


def reserve_ports():
    sockets = [socket.socket() for _ in range(3)]
    try:
        for listener in sockets:
            listener.bind(("127.0.0.1", 0))
        return [listener.getsockname()[1] for listener in sockets]
    finally:
        for listener in sockets:
            listener.close()


def run(root):
    gateway_port, pc_port, server_port = reserve_ports()
    legacy_token = secrets.token_hex(32)
    admin_token = secrets.token_hex(32)
    token = None
    storage_secret = secrets.token_hex(32)
    pc_secret = secrets.token_hex(32)
    room_read = secrets.token_hex(32)
    state = Path(root)
    env = dict(os.environ, ADX_PORT=str(gateway_port), ADX_HOST="127.0.0.1", ADX_STATE=str(state / "rooms"),
               ADX_PC_LIBRARY_PORT=str(pc_port), ADX_SERVER_LIBRARY_PORT=str(server_port), ADX_LIBRARY_TOKEN=legacy_token,
               ADX_ACCOUNT_ADMIN_TOKEN=admin_token, ADX_ACCOUNTS_DB=str(state / "accounts.sqlite3"),
               ADX_ROOM_READ_KEY=room_read,
               ADX_PC_STORAGE_SECRET=pc_secret, ADX_STORAGE_SECRET=storage_secret, ADX_TLS_CERT="", ADX_TLS_KEY="", ADX_DOWNLOAD_BPS="0",
               ADX_OSS_BUCKET="", ADX_OSS_ROLE="", ADX_APK_DIR=str(state / "downloads"))
    registration_key = secrets.token_hex(32)
    env["ADX_REGISTRATION_FORWARD_KEY"] = registration_key
    stats_key = secrets.token_hex(32)
    env["ADX_ROOM_STATS_KEY"] = stats_key
    processes = []

    def spawn(args, env=env):
        process = subprocess.Popen(args, env=env, stdin=subprocess.DEVNULL)
        processes.append(process)
        return process

    def stop(process):
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=12)

    def call(path, body=None, authorized=True, player=None, method=None, authorization=None, cookie=None, package_id=None,
             byte_range=None, room_key=None, registration=None):
        bearer = authorization or (token if authorized else None)
        headers = {"Authorization": "Bearer " + bearer} if bearer else {}
        if isinstance(body, dict):
            headers["Content-Type"] = "application/json"
            body = json.dumps(body).encode()
        if cookie:
            headers["Cookie"] = cookie
        if player is not None:
            headers = {"X-Player": player}
        if package_id is not None:
            headers["X-Chart-Package"] = package_id
        if room_key:
            headers["X-ADX-Room-Read"] = room_key
        if registration is not None:
            headers.update(registration)
        if byte_range is not None:
            headers["Range"] = byte_range
        req = Request(f"http://127.0.0.1:{gateway_port}{path}", headers=headers, data=body, method=method)
        with urlopen(req, timeout=4) as response:
            return response.status, response.headers, response.read()

    def rejected(status, path, **options):
        try:
            call(path, **options)
        except HTTPError as error:
            assert error.code == status, (error.code, status, path, error.read())
        else:
            raise AssertionError(f"Expected HTTP {status} at {path}")

    first_pass = secrets.token_hex(12)

    def login(name):
        _, headers, body = call("/api/accounts/login", {"username": name, "password": first_pass}, authorized=False)
        assert "HttpOnly" in headers["Set-Cookie"] and "SameSite=Strict" in headers["Set-Cookie"]
        return json.loads(body)

    def store(source, port):
        interpreter = [sys.executable, "-B"]
        if source == "server":
            interpreter.append("-S")  # Exercise gateway decoding when Pillow is absent on ECS.
        root_args = ["--root", str(state / "original")] if source == "pc" else []
        return spawn(interpreter + ["library.py", "--port", str(port), "--data", str(state / source)] + root_args,
                     env=dict(env, ADX_STORAGE_SECRET=pc_secret) if source == "pc" else env)

    try:
        (state / "original").mkdir()
        (state / "downloads").mkdir()
        apk_name = "astrodx-2.2.0.0023-lan.17.apk"
        apk_contents = b"PK fake client for download tests"
        (state / "downloads" / apk_name).write_bytes(apk_contents)
        resident = fixture("Already on the PC")
        with ZipFile(state / "original" / "Volume.zip", "w") as volume:
            volume.writestr("Existing.zip", resident)
        pc = store("pc", pc_port)
        store("server", server_port)
        gateway = spawn(["node", "gateway.mjs"])
        catalog = "/api/library/charts"
        revision_path = catalog + "/revision"
        admin = "/api/admin/accounts"
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            try:
                health = json.loads(call("/api/health", authorized=False)[2])
                if health["ok"]:
                    break
            except URLError:
                pass
            time.sleep(0.2)
        else:
            raise AssertionError("Temporary services did not become ready")

        apk_path = "/downloads/" + apk_name
        code, headers, data = call(apk_path, authorized=False, method="HEAD")
        assert code == 200 and not data and int(headers["Content-Length"]) == len(apk_contents)
        assert "attachment" in headers["Content-Disposition"] and headers["Accept-Ranges"] == "bytes"
        assert call(apk_path, authorized=False)[2] == apk_contents
        code, headers, data = call(apk_path, authorized=False, byte_range="bytes=0-3")
        assert code == 206 and data == apk_contents[:4] and headers["Content-Range"] == f"bytes 0-3/{len(apk_contents)}"
        assert call(apk_path, authorized=False, byte_range="bytes=-4")[2] == apk_contents[-4:]
        rejected(416, apk_path, authorized=False, byte_range="bytes=99-")
        rejected(404, "/downloads/astrodx-2.2.0.0023-lan.99.apk", authorized=False)

        call(admin, {"username": "catalog-user", "password": first_pass, "download": True, "upload": True},
             authorization=admin_token)
        token = login("catalog-user")["token"]
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            sources = json.loads(call(catalog)[2])["sources"]
            if all(item["online"] for item in sources) and any(item.get("total") for item in sources if item["source"] == "pc"):
                break
            time.sleep(0.2)
        else:
            raise AssertionError("Temporary storage did not become ready")

        rejected(401, catalog, authorization=legacy_token)
        rejected(401, admin, authorization=token)
        rejected(401, revision_path, authorized=False)
        rejected(400, revision_path + "?source=invalid")
        assert json.loads(call("/api/accounts/me", authorized=False, cookie="adx_session=" + token)[2])["account"]["username"] == "catalog-user"

        def catalog_revision(query=""):
            revision = json.loads(call(revision_path + query)[2])["sha256"]
            assert len(revision) == 64 and all(char in "0123456789abcdef" for char in revision)
            return revision

        initial_all = catalog_revision()
        initial_pc = catalog_revision("?source=pc")
        initial_server = catalog_revision("?source=server")
        assert initial_all == catalog_revision("?source=all&offset=5&limit=1&q=no-match")

        try:
            call(catalog, authorized=False)
            raise AssertionError("Unauthenticated request was accepted")
        except HTTPError as error:
            assert error.code == 401

        sha = hashlib.sha256(resident).hexdigest()
        duplicate = json.loads(call(f"{catalog}/duplicates?sha256={sha}&bytes={len(resident)}")[2])["chart"]
        assert duplicate["source"] == "pc" and duplicate["filename"] == "Existing.zip"
        status, _, same = call(catalog, body=resident)
        assert status == 200 and json.loads(same)["reused"] and not list((state / "pc" / "uploads").glob("*.zip"))
        rewrapped = repack(resident)
        chart_sha, music_sha = content_pair(rewrapped)
        pair_query = f"{catalog}/duplicates?chartSha256={chart_sha}&musicSha256={music_sha}"
        matched = json.loads(call(pair_query)[2])["chart"]
        assert matched["source"] == "pc" and matched["id"] == duplicate["id"]
        info_path = f"{catalog}/{matched['id']}/identity?source=pc"
        rejected(401, info_path, authorized=False)
        rejected(400, info_path.replace("source=pc", "source=all"))
        rejected(404, info_path.replace("source=pc", "source=server"))
        code, _, data = call(info_path)
        assert code == 200 and len(data) < 512
        bare, covered = room_files(resident)
        identity = json.loads(data)
        assert identity == {"id": matched["id"], "source": "pc", "chartSha256": chart_sha,
                            "musicSha256": music_sha, "roomHash": room_digest(covered or bare),
                            "chartBytes": len(bare["maidata.txt"]),
                            "musicBytes": next(len(v) for k, v in bare.items() if k.startswith("track."))}
        assert call(info_path)[2] == data
        status, _, same = call(catalog, body=rewrapped)
        assert status == 200 and json.loads(same)["reused"] and not list((state / "pc" / "uploads").glob("*.zip"))
        assert catalog_revision() == initial_all
        _, _, unmatched = call(pair_query.replace(music_sha, "0" * 64))
        assert json.loads(unmatched)["chart"] is None

        room_creation = json.loads(call("/api/create", body=b'{"name":"cache test"}', authorized=False)[2])
        player = room_creation["token"]
        path = "/api/room/" + room_creation["room"]["code"]
        try:
            chart_hash = room_digest(room_files(resident)[1])
            bridge = "/api/bridge/room-package/" + chart_hash
            rejected(404, bridge, authorized=False)
            rejected(404, bridge, room_key=storage_secret)
            rejected(404, bridge, room_key=admin_token)
            rejected(404, "/api/bridge/room-package/" + "0" * 64, room_key=room_read)
            rejected(401, "/api/library/charts", authorized=False, room_key=room_read)
            status, meta, reused_chart = call(bridge, authorized=False, room_key=room_read)
            assert status == 200 and meta["Cache-Control"] == "private, no-store"
            assert room_digest(room_files(reused_chart)[1]) == chart_hash
            check = json.dumps({"chartHash": identity["roomHash"], "difficulty": 5, "librarySource": "pc"}).encode()
            selection = json.loads(call(path + "/check", body=check, player=player)[2])
            assert selection["song"]["chartHash"] == chart_hash and selection["chartId"].endswith(":5")
            assert call(path + "/package", player=player, package_id=selection["song"]["id"])[2].startswith(b"PK")
            assert selection["song"]["hasCover"]
            with closing(sqlite3.connect(state / "statistics.sqlite3")) as tmp_db:
                for _ in range(60):
                    if tmp_db.execute("SELECT count(*) FROM stat_artwork").fetchone()[0]:
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError("Room thumbnail was not retained before cache expiry")
            miss = json.dumps({"chartHash": "0" * 64, "difficulty": 5}).encode()
            assert json.loads(call(path + "/check", body=miss, player=player)[2]) == {"exists": False}
        finally:
            call(path + "/leave", body=b"{}", player=player)

        body = fixture("PC upload integration")
        code, headers, payload = call(catalog, body=body)
        assert code == 201 and headers["X-Chart-Storage"] == "pc"
        assert catalog_revision() != initial_all and catalog_revision("?source=pc") != initial_pc
        assert catalog_revision("?source=server") == initial_server
        pc_id = json.loads(payload)["id"]
        assert json.loads(payload)["hasCover"]
        assert (state / "pc" / "uploads" / (pc_id + ".zip")).read_bytes() == body
        _, headers, content = call(f"{catalog}/{pc_id}/download?source=pc")
        assert content == body and "X-ADX-Chart-Stats" not in headers
        activity_path = state / "pc" / "logs" / "activity.sqlite3"

        def wait_for_events(path, check):
            deadline = time.monotonic() + 12
            while time.monotonic() < deadline:
                if path.exists():
                    with closing(sqlite3.connect(str(path))) as db:
                        events = [json.loads(row[0]) for row in db.execute("SELECT payload FROM events")]
                    if check(events):
                        return
                time.sleep(0.2)
            raise AssertionError(f"Activity events were not saved to {path}")

        wait_for_events(activity_path, lambda events:
                        any(row["event"] == "room_created" and row["room"] == room_creation["room"]["code"] for row in events)
                        and any(row["event"] == "completed" and row.get("file") == "library-package"
                                and row.get("transport") == "room-bridge" for row in events)
                        and any(row["event"] == "completed" and row.get("file") == "package"
                                and row["room"] == room_creation["room"]["code"] for row in events)
                        and any(row["event"] == "completed" and row.get("chartId") == pc_id
                                and row["bytes"] == len(body) for row in events))
        download_path = f"{catalog}/{pc_id}/download?source=pc"
        transfer = f"{catalog}/{pc_id}/transfer?source=pc"
        rejected(401, transfer, authorized=False)
        assert json.loads(call(transfer)[2]) == {"mode": "proxy", "url": download_path}
        assert json.loads(call(f"{catalog}/upload-transfer", {"bytes": len(body), "sha256": pc_id})[2]) == {"mode": "proxy"}
        rejected(401, "/api/admin/library/oss-cache", body={"source": "pc", "id": pc_id})
        rejected(503, "/api/admin/library/oss-cache", body={"source": "pc", "id": pc_id}, authorization=admin_token)
        call(admin, {"username": "upload-only", "password": first_pass, "upload": True},
             authorization=admin_token)
        uploader = login("upload-only")["token"]
        rejected(403, transfer, authorization=uploader)
        rejected(403, info_path, authorization=uploader)
        filtered = json.loads(call(catalog + "?source=pc&level=13%2B&q=PC%20upload")[2])["sources"][0]
        assert filtered["total"] == 1 and filtered["items"][0]["id"] == pc_id and filtered["items"][0]["hasCover"]
        cover_path = f"{catalog}/{pc_id}/thumbnail?source=pc"
        try:
            call(cover_path, authorized=False)
            raise AssertionError("Unauthenticated thumbnail request was accepted")
        except HTTPError as error:
            assert error.code == 401
        _, headers, image = call(cover_path)
        assert headers["Content-Type"] == "image/webp" and image[8:12] == b"WEBP"
        try:
            from PIL import Image
        except ImportError:
            pass
        else:
            with Image.open(BytesIO(image)) as thumbnail:
                assert thumbnail.size == (320, 200), thumbnail.size

        review_api = "/api/accounts/upload-requests"
        review_admin = "/api/admin/upload-requests"
        new_account = {"username": "审谱用户", "password": first_pass}
        call("/api/accounts/register", new_account, authorized=False)
        pending = login(new_account["username"])
        assert pending["account"]["status"] == "pending"
        pending_token = pending["token"]
        rename = "/api/accounts/display-name"
        assert pending["account"]["displayName"] == new_account["username"]
        rejected(401, rename, body={"displayName":"visitor"}, authorized=False)
        for value in ("", "   ", "A" * 19, "a\nb", "<color>", "\u202e", 123, None):
            rejected(400, rename, body={"displayName":value}, authorization=pending_token)
        renamed = json.loads(call(rename, {"displayName":"  测试 🎵  ", "username":"catalog-user",
                                           "download":True}, authorization=pending_token)[2])["account"]
        assert renamed == {**pending["account"], "displayName":"测试 🎵"}
        assert login(new_account["username"])["account"] == renamed
        assert json.loads(call("/api/accounts/me", authorization=pending_token)[2])["account"] == renamed
        print("Display name fallback, session isolation, pending permissions and re-login: OK")
        rejected(403, catalog, authorization=pending_token)
        payload = fixture("Reviewed chart integration")
        chart_hash, music_hash = content_pair(payload)
        draft = {"title": "Reviewed chart integration", "artist": "QA", "levels": {"5": "13.8"}, "bytes": len(payload),
                 "archiveSha256": hashlib.sha256(payload).hexdigest(), "chartSha256": chart_hash, "musicSha256": music_hash,
                 "filename": "single chart.zip", "note": "Review metadata only"}
        rejected(401, review_api, body=draft, authorized=False)
        rejected(415, review_api, body=payload, authorization=pending_token)
        before_review = set((state / "pc" / "uploads").glob("*.zip"))
        reviews = [json.loads(call(review_api, draft, authorization=pending_token)[2])["request"] for _ in range(10)]
        rejected(429, review_api, body=draft, authorization=pending_token)
        assert len(json.loads(call(review_api, authorization=pending_token)[2])["requests"]) == 10
        assert json.loads(call(review_api, authorization=token)[2])["requests"] == []
        pending_id = reviews[0]["id"]
        package = f"{review_api}/{pending_id}/package"
        assert set((state / "pc" / "uploads").glob("*.zip")) == before_review
        rejected(409, package, body=payload, authorization=pending_token)
        rejected(404, package, body=payload, authorization=token)
        decision = json.loads(call(f"{review_admin}/{pending_id}", {"action": "approve"}, method="PATCH",
                                   authorization=admin_token)[2])["request"]
        assert decision["status"] == "approved" and decision["source"] is None
        assert set((state / "pc" / "uploads").glob("*.zip")) == before_review
        call(review_api, draft, authorization=pending_token)
        wrong = payload[:-1] + bytes([payload[-1] ^ 1])
        rejected(400, package, body=wrong, authorization=pending_token)
        published = json.loads(call(package, body=payload, authorization=pending_token)[2])["request"]
        assert published["status"] == "published" and published["source"] == "pc"
        assert call(f"{catalog}/{published['chartId']}/download?source=pc")[2] == payload
        rejected(409, package, body=payload, authorization=pending_token)
        rejected(403, catalog, authorization=pending_token)
        from urllib.parse import quote
        user_path = admin + "/" + quote(new_account["username"])
        call(user_path, {"status": "active", "download": True}, method="PATCH", authorization=admin_token)
        assert call(f"{catalog}/{published['chartId']}/download?source=pc", authorization=pending_token)[2] == payload
        rejected(403, catalog, body=payload, authorization=pending_token)
        call(user_path, {"status": "disabled"}, method="PATCH", authorization=admin_token)
        rejected(401, catalog, authorization=pending_token)
        call("/api/admin/registration", {"open": False}, method="PATCH", authorization=admin_token)
        rejected(403, "/api/accounts/register", authorized=False,
                 body={"username": "closed-test", "password": "valid test password"})

        before_offline = catalog_revision()
        stop(pc)
        rejected(503, revision_path + "?source=pc")
        assert catalog_revision() != before_offline and catalog_revision("?source=server") == initial_server
        body = fixture("ECS fallback integration")
        code, headers, payload = call(catalog, body=body)
        assert code == 201 and headers["X-Chart-Storage"] == "server"
        server_id = json.loads(payload)["id"]
        assert (state / "server" / "uploads" / (server_id + ".zip")).read_bytes() == body
        assert call(f"{catalog}/{server_id}/download?source=server")[2] == body
        wait_for_events(state / "activity-pending.sqlite3", lambda events:
                        any(row["event"] == "completed" and row.get("chartId") == server_id for row in events))
        _, headers, image = call(f"{catalog}/{server_id}/thumbnail?source=server")
        assert headers["Content-Type"] == "image/webp" and image[8:12] == b"WEBP"
        _, _, payload = call(catalog, body=fixture("ECS chart without cover", cover=False))
        no_cover_id = json.loads(payload)["id"]
        try:
            call(f"{catalog}/{no_cover_id}/thumbnail?source=server")
            raise AssertionError("A chart with no cover returned a thumbnail")
        except HTTPError as error:
            assert error.code == 404
        print("Repacked chart/music duplicate preflight, direct upload, room reuse, thumbnails, filters and fallback: OK")
        stop(gateway)
        delivery_key = secrets.token_hex(32)
        edge = urlunsplit(("https", "archive.invalid", "", "", ""))
        mirror = urlunsplit(("https", "mirror.invalid", "", "", ""))
        signing = subprocess.check_output(["node", "-e",
            "const { privateKey }=require('node:crypto').generateKeyPairSync('ed25519');"
            "console.log(privateKey.export({type:'pkcs8',format:'der'}).toString('base64'))"]).decode().strip()
        env.update(ADX_UNIFIED_LIBRARY="1", ADX_LIBRARY_DELIVERY_KEY=delivery_key, ADX_LIBRARY_DELIVERY_ORIGIN=edge,
                   ADX_LIBRARY_MIRROR_ORIGIN=mirror, ADX_LIBRARY_MIRROR_SIGNING=signing, ADX_LIBRARY_REPLICATE_UPLOADS="0")
        spawn(["node", "gateway.mjs"])
        store("pc", pc_port)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            try:
                account_state = json.loads(call(admin, authorization=admin_token)[2])
                break
            except URLError:
                time.sleep(0.2)
        else:
            raise AssertionError("The restart did not complete")
        assert not account_state["registrationOpen"] and {row["username"] for row in account_state["accounts"]} == {
            "catalog-user", "upload-only", new_account["username"]}
        assert call(catalog, authorization=token)[0] == 200
        wait_for_events(activity_path, lambda events:
                        any(row["event"] == "completed" and row.get("chartId") == server_id for row in events))
        print("Room and download logs, offline buffering and delivery after restart: OK")
        one = json.loads(call(catalog + "?source=all")[2])["sources"]
        assert len(one) == 1 and one[0]["source"] == "server" and one[0]["online"]
        assert json.loads(call(catalog + "?source=pc")[2])["sources"][0]["items"] == []
        assert catalog_revision("?source=server") == catalog_revision()
        chart_path = f"{catalog}/{server_id}/transfer?source=server"
        assert json.loads(call(chart_path)[2])["mode"] == "proxy"
        plan_path = chart_path + "&route=auto"
        rejected(401, plan_path, authorized=False)
        plan = json.loads(call(plan_path)[2])
        assert plan["mode"] == "routes" and plan["sha256"] == server_id and plan["bytes"] == len(body)
        assert [route["mode"] for route in plan["routes"]] == ["mirror", "cloudflare"]
        assert [route["url"] for route in plan["routes"]] == [o + "/api/library/archive" for o in (mirror, edge)]
        assert all(text not in json.dumps(plan) for text in (delivery_key, signing, token))
        prefix, signature = plan["routes"][1]["grant"].rsplit(".", 1)
        assert prefix.split(".")[2:] == [str(len(body)), server_id, plan["receipt"]]
        assert signature == hmac.new(delivery_key.encode(), b"adx-archive-get-v1\n" + prefix.encode(), hashlib.sha256).hexdigest()
        receipt = catalog + "/download-receipt/" + plan["receipt"]
        rejected(400, receipt + "?route=other", body={})
        for _ in range(2):
            assert call(receipt + "?route=cloudflare", {})[0] == 200
        plan = json.loads(call(plan_path)[2])
        assert call(catalog + "/download-receipt/" + plan["receipt"] + "?route=mirror", {})[0] == 200
        control = "/api/admin/download-routing"
        dashboard = "/api/admin/dashboard?days=7"
        rejected(401, control, authorized=False)
        rejected(401, dashboard, authorized=False)
        def admin_json(path, payload=None):
            return json.loads(call(path, payload, authorization=admin_token)[2])
        original = admin_json(control)
        assert original["autoSkip"] and [x["mode"] for x in original["routes"]] == ["mirror","cloudflare","oss","gateway"]
        def setting(revision, order, active):
            return {"revision": revision, "autoSkip": True,
                    "routes": [{"mode": k, "enabled": k in active} for k in order.split()]}
        changes = setting(original["revision"], "gateway cloudflare mirror oss", ["gateway", "cloudflare"])
        rejected(400, control, body=setting(original["revision"], "oss mirror mirror gateway", ["gateway"]), authorization=admin_token)
        rejected(400, control, body=setting(original["revision"], "oss mirror cloudflare gateway", []), authorization=admin_token)
        changed = admin_json(control, changes)
        rejected(409, control, body=changes, authorization=admin_token)
        current_path = plan_path + "&plan=2"
        before = admin_json(dashboard)
        assert len(before["trend"]) == 7
        assert len(admin_json("/api/admin/dashboard?days=30")["trend"]) == 30
        rejected(400, "/api/admin/dashboard?days=4", authorization=admin_token)
        assert [r["mode"] for r in json.loads(call(plan_path)[2])["routes"]] == ["cloudflare"]
        current = json.loads(call(current_path)[2])
        assert current["mode"] == "ordered" and current["version"] == 2
        assert [r["mode"] for r in current["routes"]] == ["gateway","cloudflare"]
        assert "url" not in current["routes"][0]
        link = catalog + "/download-receipt/" + current["receipt"]
        rejected(400, link + "?route=mirror&result=ok", body={})
        rejected(409, link + "?route=gateway&result=ok", body={})
        rejected(400, link + "?route=cloudflare&result=timeout&ms=-1", body={})
        rejected(404, chart_path + "&route=oss&receipt=" + current["receipt"])
        assert call(f"{catalog}/{server_id}/download?source=server&receipt=" + current["receipt"])[2] == body
        for _ in range(2):
            assert call(link + "?route=gateway&result=ok&ms=310", {})[0] == 200
        current = json.loads(call(current_path)[2])
        link = catalog + "/download-receipt/" + current["receipt"]
        for _ in range(2):
            assert call(link + "?route=gateway&result=timeout&ms=25000", {})[0] == 200
        assert [r["mode"] for r in json.loads(call(current_path)[2])["routes"]] == ["cloudflare"]
        for _ in range(2):
            assert call(link + "?route=cloudflare&result=ok&ms=1400", {})[0] == 200
        after = admin_json(dashboard)
        assert after["counters"]["downloads"] == before["counters"]["downloads"] + 2
        routes = {r["route"]: r for r in after["routes"]}
        assert routes["gateway"]["timeouts"] == 1 and routes["cloudflare"]["recovered"] == 1
        assert routes["gateway"]["bytes"] >= len(body)
        assert not any(token in json.dumps(after) for token in [admin_token, delivery_key, signing])
        reset = admin_json(control + "/reset", {"mode":"gateway"})
        assert reset["routes"][0]["affected"] == 0
        only = admin_json(control, setting(changed["revision"], "mirror gateway cloudflare oss", ["mirror"]))
        rejected(503, f"{catalog}/{server_id}/download?source=server")
        assert [r["mode"] for r in json.loads(call(current_path)[2])["routes"]] == ["mirror"]
        assert [r["mode"] for r in json.loads(call(plan_path)[2])["routes"]] == ["mirror"]
        admin_json(control, setting(only["revision"], "mirror cloudflare oss gateway", ["mirror","cloudflare","oss","gateway"]))
        print("Ordered and legacy plans, disabled endpoints, scoped cooldowns, one completion, dashboard: OK")
        zipped = fixture("Unified upload")
        _, heads, saved = call(catalog + "?source=pc", zipped)
        assert heads["X-Chart-Storage"] == "server" and json.loads(saved)["id"] == hashlib.sha256(zipped).hexdigest()
        print("Unified uploads, archive tickets, separate receipts and legacy download compatibility: OK")
        assert any(item["status"] == "published" for item in json.loads(call(review_admin, authorization=admin_token)[2])["requests"])
        print("Login, isolated privileges, registration controls, metadata-only review, 10-request cap and restart persistence: OK")

        # A reset is performed by an administrator only. A signed-in player must then
        # supply that temporary password and choose a different password themselves.
        change = "/api/accounts/change-password"
        signin = "/api/accounts/login"
        who = "catalog-user"
        tmp_password, chosen = secrets.token_hex(12), secrets.token_hex(12)
        reset = {"password": tmp_password}
        call(admin + "/" + who, reset, method="PATCH", authorization=admin_token)
        for_session = {"currentPassword": tmp_password, "newPassword": chosen}
        rejected(401, change, body=for_session, authorized=False)
        rejected(401, change, body=for_session, authorization=token)
        rejected(401, signin, body={"username": who, "password": first_pass}, authorized=False)
        def start_session(password):
            return json.loads(call(signin, {"username": who, "password": password}, authorized=False)[2])
        first, other = start_session(tmp_password), start_session(tmp_password)
        bearer1, bearer2 = first["token"], other["token"]
        rejected(403, change, body={**for_session, "currentPassword": secrets.token_hex(12)}, authorization=bearer1)
        for invalid in (tmp_password, "short", "中" * 86):
            rejected(400, change, body={**for_session, "newPassword": invalid}, authorization=bearer1)
        assert call(catalog, authorization=bearer2)[0] == 200
        ok, headers, content = call(change, for_session, authorized=False, cookie="adx_session=" + bearer1)
        assert ok == 200 and json.loads(content) == {"ok": True} and "Max-Age=0" in headers["Set-Cookie"]
        for old in (bearer1, bearer2):
            assert json.loads(call("/api/accounts/me", authorization=old)[2])["account"] is None
        rejected(401, signin, body={"username": who, "password": tmp_password}, authorized=False)
        renewed = start_session(chosen)
        assert renewed["account"] == first["account"] and call(catalog, authorization=renewed["token"])[0] == 200
        print("Admin reset, self-service change, invalid input, old session revocation and preserved permissions: OK")

        # One registration from the same address predates the restart and is now disabled.
        call("/api/admin/registration", {"open": True}, method="PATCH", authorization=admin_token)
        loopback = str(ipaddress.IPv4Address(socket.INADDR_LOOPBACK))
        register, batch = "/api/accounts/register", admin + "/batch"

        def edge_headers(record, ip):
            now = int(time.time() * 1000)
            msg = f"adx-register-v1\n{now}\n{ip}\n".encode() + json.dumps(record).encode()
            mac = hmac.new(registration_key.encode(), msg, hashlib.sha256).hexdigest()
            return {"X-ADX-Registration": f"v1;{now};{ip};{mac}"}

        for idx in range(4):
            record = dict(username=f"batch-{idx}", password=first_pass)
            proof = edge_headers(record, "::ffff:" + loopback) if idx == 3 else {"X-Forwarded-For": "2001:db8::19"}
            result = json.loads(call(register, record, authorized=False, registration=proof)[2])["account"]
            assert "registrationIp" not in result and "id" not in result and "hidden" not in result
        other_ip = dict(username="separate", password=first_pass)
        rejected(429, register, body=other_ip, authorized=False, registration={"CF-Connecting-IP": "2001:db8::23"})
        rejected(400, register, body=other_ip, authorized=False, registration=edge_headers(record, "2001:db8::23"))
        assert call(register, other_ip, authorized=False, registration=edge_headers(other_ip, "2001:db8::23"))[0] == 201

        def rows():
            return json.loads(call(admin, authorization=admin_token)[2])["accounts"]

        accounts = rows()
        assert accounts[0]["registrationIp"] == "2001:db8::23" and accounts[-1]["registrationIp"] is None
        assert accounts == sorted(accounts, key=lambda x: (x["registeredAt"], x["id"]), reverse=True)
        assert sum(a["registrationIp"] == loopback for a in accounts) == 5
        chosen = [{"id": row["id"], "status": row["status"]} for row in accounts[1:4]]
        payload = {"action": "authorize", "targets": chosen, "download": True, "upload": False}
        rejected(401, batch, body=payload, authorization=renewed["token"])
        call(batch, {"action": "hide", "targets": chosen}, authorization=admin_token)
        assert all(a["hidden"] for a in rows()[1:4])
        rejected(409, batch, body=payload, authorization=admin_token)
        call(batch, {"action": "restore", "targets": chosen}, authorization=admin_token)
        assert json.loads(call(batch, payload, authorization=admin_token)[2])["updated"] == 3
        assert all(a["status"] == "active" and a["download"] and not a["upload"] for a in rows()[1:4])
        print("Shared 24-hour IP window, private registration details and atomic bulk review: OK")
        stats = "/api/admin/statistics"
        rejected(401, stats, authorization=renewed["token"])
        rejected(400, stats + "?view=accounts", authorization=admin_token)
        rejected(400, stats + "?sort=invalid", authorization=admin_token)
        def report(params=""):
            return json.loads(call(stats + params, authorization=admin_token)[2])
        summary = report()
        assert summary["routes"]["mirror"] == 1 and summary["routes"]["cloudflare"] == 2
        assert sum(summary["routes"].values()) == summary["totals"]["downloads"]
        assert summary["totals"]["downloads"] >= 3 and summary["totals"]["packages"] == 1, summary
        assert report("?q=PC%20upload")["items"][0]["downloads"] == 1
        assert summary["totals"]["plays"] == 0
        message = {"at": int(time.time()*1000), "kind": "round", "roomId": str(uuid.uuid4()), "round": 4,
                   "chart": {"identity": selection["song"]["identity"], "title": "Fixture"},
                   "players": [{"id": str(uuid.uuid4()), "name": "Test"} for _ in range(2)]}
        path = "/api/bridge/room-stats"
        rejected(404, path, body=message, authorized=False)
        proof = hmac.new(stats_key.encode(), b"adx-room-stats-v1\n" + json.dumps(message).encode(), hashlib.sha256)
        signing = {"X-ADX-Room-Stats": proof.hexdigest()}
        for _ in range(2):
            assert call(path, message, authorized=False, registration=signing)[0] == 200
        assert report("?view=players")["total"] == 2
        assert report("?view=names")["items"][0]["rounds"] == 2
        assert report("?sort=plays")["items"][0]["packages"] == 1
        room_row = report("?sort=plays")["items"][0]
        assert room_row["levels"] == {"5": "13.8"}, room_row
        assert "identity" not in room_row and "chartRow" not in room_row
        assert room_row.get("thumbnail", "").startswith("statistics/charts/"), room_row
        thumb = "/api/admin/" + room_row["thumbnail"]
        rejected(401, thumb, authorized=False)
        assert call(thumb, authorization=admin_token)[2][8:12] == b"WEBP"
        print("Private statistics, separate library and room counts, cross-server round receipts: OK")
        publish = "/api/admin/library/charts"
        duplicate = "/api/admin/library/duplicates"
        chart = fixture("Admin publish")
        chart_sha, music_sha = content_pair(chart)
        check = duplicate + f"?chartSha256={chart_sha}&musicSha256={music_sha}"
        options = {"authorization": admin_token, "registration": {"Content-Type": "application/zip"}}
        rejected(401, publish, body=chart, authorization=renewed["token"])
        rejected(401, check, authorized=False)
        rejected(400, duplicate, authorization=admin_token)
        rejected(415, publish, body=chart, authorization=admin_token)
        rejected(400, publish, body=b"not a zip", **options)
        assert admin_json(check)["chart"] is None
        token = renewed["token"]  # The password change revoked the original player session.
        revision = catalog_revision()
        status, _, data = call(publish, chart, **options)
        added = json.loads(data)
        assert status == 201 and added["title"] == "Admin publish" and not added["reused"]
        assert admin_json(check)["chart"]["id"] == added["id"] and catalog_revision() != revision
        status, _, data = call(publish, repack(chart), **options)
        assert status == 200 and json.loads(data)["reused"] and json.loads(data)["id"] == added["id"]
        assert (state / "server" / "uploads" / (added["id"] + ".zip")).read_bytes() == chart
        print("Administrator publication, ZIP validation, content preflight and repacked duplicate: OK")
        manage = publish + "/" + added["id"]
        player_chart = catalog + "/" + added["id"]
        cover = "/thumbnail?source=server"
        transfer = "/transfer?source=server"
        direct = "/download?source=server"
        rejected(401, publish, authorized=False)
        rejected(401, publish, authorization=token)
        rejected(400, publish + "?view=all", authorization=admin_token)
        rejected(400, publish + "?limit=9999", authorization=admin_token)
        current_list = admin_json(publish + "?q=Admin%20publish&limit=10")
        assert current_list["total"] == 1 and current_list["counts"]["trash"] == 0
        item, = current_list["items"]
        assert item["id"] == added["id"] and item["uploaded"] and item["removedAt"] is None
        assert "path" not in item and "member" not in item
        rev = catalog_revision()
        assert call(player_chart + cover)[0] == 200
        assert call(player_chart + "/identity?source=server")[0] == 200
        plan = json.loads(call(player_chart + transfer + "&route=auto&plan=2")[2])
        def guest(path, method="GET", age=0):
            now = str(int(time.time()*1000) - age)
            visitor = secrets.token_hex(12)
            signed = "\n".join(("adx-r2-read-v1", now, visitor, method, path))
            sig = hmac.new(delivery_key.encode(), signed.encode(), hashlib.sha256).hexdigest()
            return {"authorized": False, "registration": {"X-ADX-R2-Read": ";".join(("v1", now, visitor, sig))}}

        request_plan = player_chart + transfer + "&route=auto&plan=2"
        public = json.loads(call(request_plan, **guest(request_plan))[2])
        assert [r["mode"] for r in public["routes"]] == ["cloudflare"] and public["mode"] == "ordered"
        assert public["routes"][0]["url"] == edge + "/api/library/archive"
        assert json.loads(call(catalog, **guest(catalog))[2]) == json.loads(call(catalog)[2])
        for endpoint in (revision_path, player_chart + cover, player_chart + "/identity?source=server"):
            assert call(endpoint, **guest(endpoint))[0] == 200
        no_oss = player_chart + transfer + "&route=oss&receipt=" + public["receipt"]
        rejected(403, no_oss, **guest(no_oss))
        rejected(403, player_chart + direct, **guest(player_chart + direct))
        rejected(403, request_plan, **guest(request_plan, age=90000))
        rejected(403, request_plan, **guest(request_plan+"x"))
        rejected(403, catalog, body=chart, **guest(catalog, "POST"))
        rejected(401, publish, **guest(publish))
        rejected(401, request_plan, authorized=False)
        guest_report = catalog + "/download-receipt/" + public["receipt"] + "?route=cloudflare&result=ok&ms=123"
        rejected(404, guest_report, body={})
        assert call(guest_report, body={}, **guest(guest_report, "POST"))[0] == 200
        stats_row, = admin_json(stats + "?q=Admin%20publish")["items"]
        assert stats_row["levels"] == item["levels"] and stats_row["thumbnail"] == manage[len("/api/admin/"):] + "/thumbnail"
        print("Cloudflare proof for public R2 only, scoped reports, unchanged main authorization: OK")
        del_request = {"action": "trash", "revision": item["revision"]}
        admin_write = {"method": "PATCH", "authorization": admin_token}
        rejected(401, manage, method="PATCH", body=del_request, authorization=token)
        rejected(401, manage + "/thumbnail", authorization=token)
        rejected(400, manage, body={"action": "purge", "revision": item["revision"]}, **admin_write)
        rejected(400, manage, body={"action": "trash"}, **admin_write)
        rejected(404, manage, method="DELETE", authorization=admin_token)
        assert catalog_revision() == rev
        assert json.loads(call(manage, del_request, **admin_write)[2])["removedAt"] > 0
        rejected(409, manage, body=del_request, **admin_write)
        assert catalog_revision() != rev and admin_json(check) == {"inTrash": True, "chart": None}
        assert admin_json(publish + "?q=Admin%20publish")["total"] == 0
        rejected(404, request_plan, **guest(request_plan))
        rejected(404, player_chart + cover, **guest(player_chart + cover))
        assert not json.loads(call(catalog + "?q=Admin%20publish&view=trash")[2])["sources"][0]["items"]
        rejected(409, publish, body=repack(chart), **options)
        for suffix in [direct, cover, "/identity?source=server", transfer, transfer + "&route=auto",
                       transfer + "&route=auto&plan=2", direct + "&receipt=" + plan["receipt"],
                       transfer + "&route=oss&receipt=" + plan["receipt"]]:
            rejected(404, player_chart + suffix)
        rejected(404, catalog + "/download-receipt/" + plan["receipt"] + "?route=mirror&result=ok&ms=42", body={})
        assert call(manage + "/thumbnail", authorization=admin_token)[0] == 200
        assert admin_json(stats + "?q=Admin%20publish")["items"] == [stats_row]
        rejected(404, player_chart + cover)
        entry, = admin_json(publish + "?view=trash")["items"]
        assert entry["removedAt"] and entry["id"] == added["id"]
        assert (state / "server" / "uploads" / (added["id"] + ".zip")).read_bytes() == chart
        reverted = {"action": "restore", "revision": entry["revision"]}
        assert json.loads(call(manage, reverted, **admin_write)[2])["removedAt"] is None
        assert catalog_revision() == rev and call(player_chart + direct)[2] == chart
        assert call(request_plan, **guest(request_plan))[0] == 200
        rejected(409, manage, body=del_request, **admin_write)
        assert call(player_chart + cover)[0] == 200
        print("Administrator trash, authorization, receipt and preview eviction, exact restoration: OK")
    finally:
        for process in reversed(processes):
            stop(process)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        run(temp)
