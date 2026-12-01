#!/bin/sh
# Install/update the user's LAN service; run with the Mac's stable LAN IP.
set -eu
if [ "$#" -ne 1 ]; then
  echo "用法: $0 局域网IP" >&2
  exit 2
fi
python_bin=$(command -v python3)
src=$(CDPATH= cd "$(dirname "$0")" && pwd)
target="$HOME/Library/Application Support/MyTV/backend"
logs="$HOME/Library/Logs/MyTV"
plist="$HOME/Library/LaunchAgents/local.mytv.routes.plist"
domain="gui/$(id -u)"
umask 077
mkdir -p "$target" "$logs" "$HOME/Library/LaunchAgents"
"$python_bin" -c 'import ipaddress,sys; ip=ipaddress.IPv4Address(sys.argv[1]); assert ip.is_private and not ip.is_loopback and not ip.is_link_local' "$1"
for file in service network discovery probe direct_catalog open_films; do
  install -m 0600 "$src/$file.py" "$target/$file.py"
done
"$python_bin" - "$plist" "$python_bin" "$target" "$logs" "$1" <<'PY'
import plistlib, sys
from pathlib import Path
plist, python, target, logs, ip = sys.argv[1:]
settings = dict(Label="local.mytv.routes",
    ProgramArguments=[python, "-B", target+"/service.py", "--bind", ip,
                      "--base-url", "http://"+ip+":18765"],
    RunAtLoad=True, KeepAlive=True, ThrottleInterval=30,
    StandardOutPath=logs+"/backend.log", StandardErrorPath=logs+"/backend.log")
with Path(plist).open("wb") as f:
    plistlib.dump(settings, f)
PY
if launchctl print "$domain/local.mytv.routes" >/dev/null 2>&1; then
  launchctl bootout "$domain/local.mytv.routes"
fi
attempt=0
until launchctl bootstrap "$domain" "$plist"; do
  attempt=$((attempt + 1))
  [ "$attempt" -lt 6 ] || exit 1
  sleep 1
done
