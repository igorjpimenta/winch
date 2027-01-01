# Docker

Winch is cloud-agnostic: the portable build is the container - plain Node +
a SQLite file on a volume, no cloud SDKs or provider APIs.

    docker build -t winch .
    docker run -d --name winch --restart unless-stopped \
      -v winch-data:/data -p 38292:38292 winch

The default entrypoint runs the shared MCP HTTP daemon on
`WINCH_MCP_HTTP_PORT` (default 38292). `GET /health` is unauthenticated; every
`/mcp` request authenticates with a per-profile bearer token. Terminate TLS in
front. Back up the volume like any stateful file.

### Permissions and profiles

Permissions live at `~/.winch/permissions.yaml`; in the image the `winch` user's
home is `/home/winch`, so the container reads
`/home/winch/.winch/permissions.yaml`. The image ships `permissions.yaml.example` at
`/app/permissions.yaml.example`. Mount the host's `~/.winch` there so winch
can refresh `permissions.yaml.last-good`, append deny-wins warning comments, and
rename invalid files to timestamped `.rejected` copies:

    mkdir -p ~/.winch
    cp /path/to/your/permissions.yaml ~/.winch/permissions.yaml
    docker run -d --name winch --restart unless-stopped \
      -v winch-data:/data \
      -v "$HOME/.winch:/home/winch/.winch" \
      -p 38292:38292 winch

Without that file `/mcp` fails closed with HTTP 503
`permissions_unavailable` and logs a warning; there is no unrestricted or
admin-bearer mode.

Once permissions load, each request must send exactly one profile token as
`Authorization: Bearer wmcp_...`. There is no global bearer and no separate
profile header. Mint tokens against the same volume after the container is
running:

    docker exec winch winch profile token add --profile worker --name laptop
    docker exec winch winch profile token list
    docker exec winch winch profile token revoke MTK-...

`add` validates the profile name against the live path (falling back only
to a valid `.last-good` when the active file is invalid; an absent active file
refuses), stores only the SHA-256 hash in SQLite, and prints the `wmcp_...`
secret once. The server reloads permissions changes on a one-second poll
without a restart; invalid edits are rejected with a `.rejected` copy and the
previous `.last-good` policy keeps serving. See
[Permissions and profiles](../src/permissions/README.md).

The dispatch server is a separate process and is not started by the default
entrypoint. Run it against the same volume with an explicit command, publish
its port, and set the management token because the bind is not loopback:

    docker run -d --name winch-dispatch --restart unless-stopped \
      -e WINCH_DISPATCH_TOKEN="$(openssl rand -base64 32)" \
      -e WINCH_DB=/data/store.sqlite \
      -v winch-data:/data -p 38293:38293 winch \
      webhook serve --host 0.0.0.0 --port 38293

Use one dispatch process per database; it owns retries, offer expiry, and
handing an attempt to another consumer. Keep the MCP and dispatch containers on the same SQLite
volume, and do not run two dispatch replicas against it: the second takes the
`serve.lock` conflict and exits, so under `--restart unless-stopped` it loops
on `another dispatch pump is serving this store`. A lock left by a killed
container is replaced on the next start. Set the same
`WINCH_DISPATCH_URL` and `WINCH_DISPATCH_TOKEN` on the MCP/CLI side so enqueue
notifications reach this server.
