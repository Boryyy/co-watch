#!/bin/sh
# Turns the public link off and stops the server (macOS and Linux). Windows: go-offline.cmd
cd "$(dirname "$0")" || exit 1
exec node online.js off
