"""Generate a new private configuration directory for the single-host deployment."""
import argparse
import os
from pathlib import Path
import re
import secrets


def configure(domain, output):
    domain = domain.lower()
    if len(domain) > 253 or not re.fullmatch(
            r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", domain):
        raise ValueError("Use a DNS hostname only, without scheme, port or path")
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    storage = "ADX_STORAGE_SECRET=" + secrets.token_hex(32) + "\n"
    pc_secret = secrets.token_hex(32)
    gateway = (
        f"ADX_PUBLIC_ORIGIN=https://{domain}\n"
        "ADX_HOST=127.0.0.1\nADX_PORT=8780\nADX_TRUST_LOCAL_PROXY=1\n"
        "ADX_STATE=/var/lib/adx-room/rooms\n"
        "ADX_ACCOUNTS_DB=/var/lib/adx-room/accounts.sqlite3\n"
        "ADX_SERVER_LIBRARY_PORT=18767\nADX_PC_LIBRARY_PORT=0\n"
        f"ADX_PC_STORAGE_SECRET={pc_secret}\n"
        "MAX_PLAYERS=4\nADX_DOWNLOAD_BPS=0\n"
        "ADX_ACCOUNT_ADMIN_TOKEN=" + secrets.token_hex(32) + "\n" + storage
    )
    site = (domain + " {\n"
            "    reverse_proxy 127.0.0.1:8780 {\n"
            "        header_up X-ADX-Client-IP {remote_host}\n"
            "    }\n}\n")
    for name, body in [("gateway.env", gateway), ("library.env", storage), ("pc.env", "ADX_STORAGE_SECRET=" + pc_secret + "\n"),
                       ("Caddyfile", site)]:
        fd = os.open(output / name, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii", newline="\n") as file:
            file.write(body)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("domain", help="DNS hostname, e.g. rooms.example.org")
    parser.add_argument("--output", type=Path, default=Path("/etc/adx-room"))
    args = parser.parse_args()
    try:
        configure(args.domain, args.output)
    except FileExistsError:
        parser.error("Output already exists. Preserve the existing credentials and configuration.")
    except ValueError as exc:
        parser.error(str(exc))
    print("Created gateway.env, library.env, pc.env and Caddyfile in", args.output)
