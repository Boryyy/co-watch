#!/bin/sh
# Starts the server and turns on the public Tailscale link (macOS and Linux). Windows: go-online.cmd
cd "$(dirname "$0")" || exit 1
command -v node >/dev/null 2>&1 || { echo "Node.js isn't installed. Get it from https://nodejs.org and run this again." >&2; exit 1; }
exec node online.js on
