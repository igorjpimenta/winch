#!/bin/sh
# Default to the shared HTTP daemon on $PORT; any explicit args replace it
# (e.g. `watch`). /mcp authenticates with per-profile bearer tokens minted
# against ~/.winch/permissions.yaml and fails closed without that file.
set -e
if [ "$#" -eq 0 ]; then
  set -- serve --mcp http --host 0.0.0.0 --port "${PORT:-38292}"
fi
exec node bin/winch.js "$@"
