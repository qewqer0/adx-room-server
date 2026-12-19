"""Optional outbound-only room song lookup. Requires websocket-client on the storage PC."""
import json
import re
import ssl
import struct
import time
from pathlib import Path
from urllib.parse import urlsplit

PACKET = 512 * 1024
LIMIT = 24 * 1024**2


def handle(socket, message, catalog):
    if not isinstance(message, str) or len(message) > 512:
        raise ValueError("Invalid request")
    request = json.loads(message)
    if not isinstance(request, dict):
        raise ValueError("Invalid metadata")
    ident = request.get("id")
    match = re.fullmatch(r"/api/bridge/room-package/([a-f0-9]{64})", str(request.get("path", "")))
    if (type(ident) is not int or not 0 < ident <= 0x7fffffff or not match
            or request.get("method") != "GET" or request.get("length") != 0
            or request.get("headers") != {} or set(request) != {"id", "path", "method", "length", "headers"}):
        raise ValueError("Expected a single content fingerprint")
    # Lookup is restricted to indexed catalog entries. No paths are accepted from the network.
    body = catalog.find_room_package(match[1])
    valid = body is not None and 0 < len(body) <= LIMIT
    if not valid:
        body = b""
    socket.send(json.dumps({"id": ident, "status": 200 if valid else 404, "length": len(body),
                            "headers": {"content-type": "application/zip"} if valid else {}}))
    for offset in range(0, len(body), PACKET):
        socket.send_binary(struct.pack(">I", ident) + body[offset:offset + PACKET])
    return len(body)


def start(catalog, path):
    import threading
    config = Path(path)
    if not config.is_file():
        return
    threading.Thread(target=connect, args=(catalog, config), daemon=True, name="chart-match").start()


def connect(catalog, path):
    state = path.with_suffix(".status")
    hits, misses, failures = 0, 0, 0

    def report(status, size=0, ms=0):
        # Operational diagnostics only. Never persist filenames, hashes, secrets or addresses.
        try:
            state.write_text(json.dumps(dict(status=status, time=int(time.time()), hits=hits, misses=misses,
                                             lastBytes=size, elapsedMs=ms)), "utf-8")
        except OSError:
            pass

    while path.is_file():
        ws = None
        try:
            import websocket
            settings = json.loads(path.read_text("utf-8-sig"))
            peer, key = settings["peer"], settings["key"]
            url = urlsplit(peer)
            if (url.scheme != "https" or url.username or url.password or url.query or url.fragment
                    or url.path not in ("", "/") or not url.hostname or url.port not in (None, 443)
                    or not re.fullmatch(r"[a-f0-9]{64}", key)):
                report("invalid-config")
                return
            ws = websocket.create_connection(
                "wss://" + url.netloc + "/api/chart-match", timeout=20, redirect_limit=0,
                header={"X-ADX-Library-Link": key}, suppress_origin=True,
                sslopt={"cert_reqs": ssl.CERT_REQUIRED, "check_hostname": True, "context": ssl.create_default_context()})
            if ws.getstatus() != 101:
                raise ValueError("Connector refused")
            failures = 0
            ws.settimeout(32)
            report("online")
            waiting = False
            while path.is_file():
                try:
                    opcode, payload = ws.recv_data(control_frame=True)
                except websocket.WebSocketTimeoutException:
                    if waiting:
                        raise
                    ws.ping()
                    waiting = True
                    continue
                waiting = False
                if opcode == websocket.ABNF.OPCODE_CLOSE:
                    break
                if opcode in (websocket.ABNF.OPCODE_PING, websocket.ABNF.OPCODE_PONG):
                    continue
                if opcode != websocket.ABNF.OPCODE_TEXT or len(payload) > 512:
                    raise ValueError("Invalid control frame")
                started = time.monotonic()
                size = handle(ws, payload if isinstance(payload, str) else payload.decode("utf-8"), catalog)
                if size:
                    hits += 1
                else:
                    misses += 1
                report("online", size, round(1000 * (time.monotonic() - started)))
        except ImportError:
            report("websocket-client-required")
            return
        except Exception as exc:
            report(type(exc).__name__)
        finally:
            if ws is not None:
                try:
                    ws.close(timeout=1)
                except Exception:
                    pass
        failures += 1
        time.sleep(min(45, 2 ** min(6, failures)))
    report("disabled")
