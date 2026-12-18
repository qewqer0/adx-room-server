"""Boot the documented server-only setup with temporary data and loopback ports."""
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.request import Request, urlopen
from urllib.error import URLError

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from deploy.configure import configure


def read_env(path):
    return dict(line.split("=", 1) for line in path.read_text().splitlines())


class SetupTest(unittest.TestCase):
    def test_new_install(self):
        with tempfile.TemporaryDirectory() as work:
            config = Path(work) / "config"
            with self.assertRaises(ValueError):
                configure("bad.example/path", config)
            configure("rooms.example.org", config)
            with self.assertRaises(FileExistsError):
                configure("rooms.example.org", config)
            env = read_env(config / "gateway.env")
            library = read_env(config / "library.env")
            pc = read_env(config / "pc.env")
            self.assertEqual(pc["ADX_STORAGE_SECRET"], env["ADX_PC_STORAGE_SECRET"])
            self.assertNotEqual(pc["ADX_STORAGE_SECRET"], library["ADX_STORAGE_SECRET"])
            self.assertEqual(env["ADX_STORAGE_SECRET"], library["ADX_STORAGE_SECRET"])
            self.assertEqual(env["ADX_PC_LIBRARY_PORT"], "0")
            with socket.socket() as one, socket.socket() as two:
                for sock in (one, two):
                    sock.bind(("127.0.0.1", 0))
                port, storage = str(one.getsockname()[1]), str(two.getsockname()[1])
            env.update(ADX_PORT=port, ADX_SERVER_LIBRARY_PORT=storage, ADX_TLS_KEY="", ADX_TLS_CERT="",
                       ADX_STATE=str(Path(work) / "rooms"), ADX_ACCOUNTS_DB=str(Path(work) / "accounts.sqlite3"))
            origin = "http://127.0.0.1:" + port
            processes = []
            try:
                processes.append(subprocess.Popen([sys.executable, "-B", "library.py", "--data",
                    str(Path(work) / "data"), "--port", storage], cwd=ROOT, env={**os.environ, **library}))
                processes.append(subprocess.Popen(["node", "gateway.mjs"], cwd=ROOT, env={**os.environ, **env}))
                for _ in range(100):
                    try:
                        with urlopen(origin + "/api/health", timeout=2) as reply:
                            if json.load(reply)["ok"]:
                                break
                    except URLError:
                        time.sleep(.2)
                else:
                    self.fail("Startup timeout")
                subprocess.run(["node", "deploy/verify.mjs", origin], cwd=ROOT, check=True, timeout=50)
                user = dict(username="fixture", password=secrets.token_hex(18))
                def post(path, body, token=None):
                    headers = {"Content-Type": "application/json"}
                    if token:
                        headers["Authorization"] = "Bearer " + token
                    return urlopen(Request(origin + path, json.dumps(body).encode(), headers), timeout=8)
                with post("/api/admin/accounts", dict(**user, download=True), env["ADX_ACCOUNT_ADMIN_TOKEN"]):
                    pass
                with post("/api/accounts/login", user) as reply:
                    self.assertIn("Secure", reply.headers["Set-Cookie"])
                    token = json.load(reply)["token"]
                with urlopen(Request(origin + "/api/library/charts",
                                     headers={"Authorization": "Bearer " + token}), timeout=8) as reply:
                    online = [item["source"] for item in json.load(reply)["sources"] if item["online"]]
                    self.assertEqual(online, ["server"])
            finally:
                for proc in reversed(processes):
                    proc.terminate()
                    proc.wait(timeout=15)


if __name__ == "__main__":
    unittest.main()
