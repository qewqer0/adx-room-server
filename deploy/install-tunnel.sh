#!/usr/bin/env bash
# New, single-purpose account. Refuse to replace any existing account or key.
set -euo pipefail
user=adx-room-tunnel
home=/var/lib/adx-room-tunnel
[[ "$EUID" == 0 && "$#" == 1 && -f "$1" ]] || { echo "Run as root with one ED25519 .pub file" >&2; exit 2; }
if getent passwd "$user" >/dev/null || [[ -e "$home" || -L "$home" ]]; then
  echo "Account or home exists. Review the existing configuration." >&2
  exit 1
fi
read -r type key remainder < "$1" || [[ -n "${key:-}" ]]
[[ "$type" == ssh-ed25519 && "$key" =~ ^[A-Za-z0-9+/]+={0,2}$ ]]
printf '%s %s\n' "$type" "$key" | ssh-keygen -lf - >/dev/null
shell=$(command -v nologin)
useradd --system --user-group --home-dir "$home" --no-create-home --shell "$shell" "$user"
install -d -o "$user" -g "$user" -m 0700 "$home" "$home/.ssh"
umask 077
printf 'restrict,port-forwarding,permitlisten="127.0.0.1:18766",permitopen="127.0.0.1:1",command="/bin/false" %s %s\n' "$type" "$key" > "$home/.ssh/authorized_keys"
chown "$user:$user" "$home/.ssh/authorized_keys"
if command -v restorecon >/dev/null; then restorecon -R "$home"; fi
