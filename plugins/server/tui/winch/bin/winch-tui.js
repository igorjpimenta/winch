#!/bin/sh
SELF="$0"
while [ -L "$SELF" ]; do
  DIR=$(cd -P "$(dirname "$SELF")" && pwd)
  LINK=$(readlink "$SELF")
  case "$LINK" in
    /*) SELF="$LINK" ;;
    *) SELF="$DIR/$LINK" ;;
  esac
done
DIR=$(cd -P "$(dirname "$SELF")" && pwd)
ENTRY="$DIR/../dist/cli.js"
if [ ! -f "$ENTRY" ]; then
  echo "winch-tui: missing $ENTRY (run npm run build in plugins/server/tui/winch)" >&2
  exit 1
fi
if command -v bun >/dev/null 2>&1; then
  # Bun resolves bare solid-js to its SSR server build unless the browser
  # condition is set; OpenTUI's Solid runtime needs the client build.
  exec bun --conditions=browser "$ENTRY" "$@"
fi
exec node "$ENTRY" "$@"
