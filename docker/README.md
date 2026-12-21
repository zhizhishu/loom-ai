# LOOM Host + Web container — candidate

A Linux x64 container for the **standalone LOOM Server**: the native
`loom-server` Host plus its matching WebUI, bundled Skill library and native Pi runtime.

This is a **release-profile candidate build, not a release**, and it is deliberately
narrow. Read the non-claims before relying on it.

## What is in the image

| Path | Content |
| --- | --- |
| `/opt/loom/loom-server` | Native standalone Server entrypoint (root-owned, read-only) |
| `/opt/loom/loom-host`, `/opt/loom/loom` | Host entrypoint and the `loom` Agent CLI |
| `/opt/loom/web-ui/` | Matching WebUI build (the Server requires it beside the binary) |
| `/opt/loom/skills/` | Bundled Skill resources (`cli-operations/SKILL.md` is required at startup) |
| `/opt/loom/runtime/pi/` | Verified native Pi bundle, including `pi-bundle.json` and executable `node/node` |
| `/usr/local/bin/node` | Symlink to the bundled Node runtime (Node ≥ 22) |
| `/opt/loom/scripts/loom-canvas/`, `/opt/loom/node_modules/` | Canvas compiler and its packaged dependencies |
| `/opt/loom/manifest.json`, `linux-abi.json` | Package provenance and the recorded GLIBC ≤ 2.35 ABI report |
| `/data` | Data root, pre-owned by uid 10001 (mount a volume here) |

Runtime identity: **uid/gid 10001**, `HOME=/home/loom`, `STOPSIGNAL SIGTERM`,
port **8767**, `HEALTHCHECK` on the public `GET /`.
`LOOM_EMBEDDED_PI_ROOT=/opt/loom/runtime/pi` selects the bundled Pi runtime.
Office preview tools (LibreOffice and Poppler) are included; build tools
`npm`, `pnpm`, `cargo`, `rustc` and `python3` are absent from the runtime image.

## Non-claims (do not overstate)

- **Pi is bundled, not model-qualified.** The native bundle is verified before
  packaging; image checks validate embedded Node and Canvas syntax, not a model
  call or an end-to-end Pi agent turn.
- **Other agent Runtimes are not bundled.** Core does not install Claude Code or
  Codex; their availability still depends on separate installation.
- **No automatic authentication.** There is no default token, no token
  environment variable is read at all, and no seeded Owner session. The Owner
  token is minted on first start and lives only in `/data/web-auth.json`;
  nothing in the image consumes a token from the environment.
- **Not a release channel.** No `latest` tag, no draft GitHub Release, no channel
  pointer promotion, no upgrade path from `scripts/server-release-tag.txt`.
- **New installation only.** This candidate is not an upgrade of any earlier
  installation and performs no data migration: it never adopts, reads, repairs
  or deletes a data root from an earlier installation, and the database, Owner
  token, sessions, pairings and node identities stored there are not reused.
  Start from a new, empty volume and sign in / pair again. The exclusion applies
  only to that earlier generation: a later LOOM candidate may keep using this
  candidate's data root.
- **Single Owner, trusted self-hosted Host.** No same-UID isolation claim.
- Feishu/DingTalk channels are Desktop-only; they do not exist on the standalone
  Server.

## Build

The image is built by `.github/workflows/loom-v2-container.yml` only, from a
fixed commit, on an `ubuntu-22.04` runner:

1. `actions/checkout` at `github.sha`, then pinned Rust 1.97.1, Node 24.14.1,
   pnpm 11.20.0.
2. Copy `scripts/runtime/pi-source/package.json` and `package-lock.json` into
   `$RUNNER_TEMP/loom-pi-source`; install with
   `npm ci --ignore-scripts --no-audit --no-fund`. Build the native launcher with
   `cargo build --locked -p loom-pi-launcher --release`, then stage the native
   Node and Pi closure with `scripts/package-embedded-pi.mjs` into
   `$RUNNER_TEMP/loom-pi-runtime` and run its `--verify` check. Both source install
   and bundle stay outside the checkout so they do not dirty package provenance.
3. Set `LOOM_PI_RUNTIME_DIR` to that verified bundle and run
   `node scripts/build-server.mjs --target-key linux-x64` (release profile).
   Its `manifest.json` must record `dirty=false` for that exact commit, and its
   ABI gate rejects GLIBC > 2.35.
4. Resolve `ubuntu:22.04` to an immutable digest; the image build uses
   `--build-arg BASE_IMAGE=ubuntu@sha256:…` and records that digest.
5. The allowlisted package plus `docker/Dockerfile`, `docker/entrypoint.sh`,
   `docker/healthcheck.sh` and `scripts/smoke-linux-server.py` are staged into a
   temporary directory. The Docker context contains **no source checkout,
   no `.git` and no credential**.
6. `--target verify` runs `scripts/smoke-linux-server.py --expected-profile release`
   inside the image as uid 10001; `--target runtime` is the artifact.

Trigger: `workflow_dispatch` (publishes only when `publish` is true) or a push to
`main` that touches the workflow's allowlisted build inputs,
including Docker files, Pi packaging and the pinned Pi source lockfile.
Never on pull requests, schedules or releases.

Tag: `ghcr.io/<owner>/<repo>-server-candidate:sha-<full 40-hex commit>`.
Tags are immutable — a pre-push `docker manifest inspect` refuses to reuse an
existing tag. No `latest`.

## Run

This is a fresh installation, not an upgrade. The image and this document have
no path from an earlier installation generation: nothing here imports that
database, Owner token, session, pairing or node identity, and nothing cleans it
up either. Mount a **new, empty** volume at `/data` — never reuse a volume from
an earlier installation (note that `docker volume create <name>` silently
reuses an existing volume of the same name).

Pick a fresh volume name (for example `loom-data` on a clean host, or
`loom-data-fresh` if `loom-data` already exists) and verify it does not exist
before creating it. Publish only to host loopback; the Server speaks plain HTTP
on 8767 unless you put TLS or a private network (Tailscale, VPN) in front of it:

```sh
LOOM_DATA_VOLUME=loom-data-fresh
if docker volume inspect "$LOOM_DATA_VOLUME" >/dev/null 2>&1; then
  echo "Refusing to reuse existing volume: $LOOM_DATA_VOLUME" >&2
  exit 1
fi
docker volume create "$LOOM_DATA_VOLUME"   # guaranteed new, empty volume
docker run -d --name loom \
  -p 127.0.0.1:8767:8767 \
  -v "$LOOM_DATA_VOLUME:/data" \
  ghcr.io/<owner>/<repo>-server-candidate:sha-<commit>
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8767/   # 200, public index
```

Then open `http://127.0.0.1:8767/` and log in with the Owner token. If an older
volume exists on the host, leave it untouched and start from a brand-new volume
name: the old volume's contents are neither read, migrated nor deleted.

### Optional built-in desktop

The image includes Xvfb, Fluxbox, Falkon (a native Ubuntu package), xterm,
x11vnc, xdotool and xclip. No desktop process starts with the server. The Owner
can start or stop the 1280×800 desktop from the computer panel. Stop and idle
expiry close active viewers and terminate the managed process groups; the private
profile and downloads in `/data/builtin-computer/` persist. A viewer exchanging
frames counts as active. Set `LOOM_BUILTIN_COMPUTER_IDLE_SECONDS` to a positive
number of seconds (default 900), or `LOOM_BUILTIN_COMPUTER=0` to disable it.

Only the existing Web port is published. Do not publish a VNC port, use host
networking, or share the container's network namespace, UID or data volume with
untrusted workloads. This desktop is part of the Owner's trust domain, not a
separate security sandbox. Use TLS outside loopback. Do not log query strings
or cookies on the WebSocket route. Browser tickets live for 60 seconds, require
the issuing browser's short-lived cookie, and cannot be replayed. While the
desktop is running, the Owner may separately grant a local assistant bounded
view or control access (`deviceId: "builtin:desktop"`) through the bundled
Node.js MCP bridge (`/opt/loom/scripts/loom-computer-bridge/mcp_bridge.mjs`),
with per-step approval or full mode and immediate revocation when stopped or
idle-expired. Grants for this desktop stay strictly separate from physical
host or paired node grants.

### Read the Owner token

The token is created on first start and stored only in
`<DATA_DIR>/web-auth.json`. Container stdio is not a terminal, so the startup
banner never prints it, and the workflow never reads it:

```sh
docker exec loom /opt/loom/loom-server --data-dir /data token
```

Treat that stdout as a secret: do not paste it into CI logs, issues, URLs or
chat. It is not rotatable by restart; a change requires the explicit reset path,
not a redeploy.

### Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATA_DIR` | `/data` | Absolute, existing, writable, non-symlink data root |
| `LISTEN` | `0.0.0.0:8767` | `host:port`; a non-loopback host adds `--allow-insecure-lan` |
| `PUBLIC_ORIGIN` | unset | Exact reverse-proxy origin; must match the address clients use |
| `VERBOSE` | `0` | `1` mirrors diagnostics to the terminal as well as `<DATA_DIR>/logs/server.log` |

The entrypoint accepts no arguments; use `docker exec` for the Server’s own
subcommands (`token`, `paths`, `node-*`).

### Behaviour you can rely on

- `/data` holds `loom.sqlite`, `mcp.json`, `skills/`, `instances/<key>/runtime-files/`,
  `logs/server.log` and `web-auth.json`. Back up the whole root, not just the
  database, while the Server is stopped.
- A second Host on the same data root refuses to start (`owned_by_active_core`).
- `SIGTERM`/`docker stop` performs the durable shutdown and exits `0`; a killed
  container is not a completed run and the next start recovers from Core.
- **Never run this image as root** (`--user 0`). Opening an existing database as
  root rewrites WAL owner metadata and the next start is refused with
  `IdentityChanged{stage:Revalidation}`.
- Untrusted networks need TLS/VPN and `PUBLIC_ORIGIN`; a mismatched origin is
  rejected as `origin_not_allowed`. Do not enable URI logging on
  `/api/v1/downloads/*`.

## Verification the workflow performs (all of it runs before any push)

Container contract test, package `manifest.json` commit/dirty/profile refusal,
the existing Server entry/lifecycle/Web/install tests, the packaged ABI gate,
`scripts/smoke-linux-server.py` as uid 10001 inside the image (WebUI, auth,
bundled Skills, exclusive data root, durable SIGTERM, restart persistence),
runtime image uid 10001, Pi manifest and executable Node presence, Node ≥ 22,
`node --check /opt/loom/scripts/loom-canvas/compile-canvas.mjs`, absence of
`npm pnpm cargo rustc python3`, and container
acceptance (unauthenticated `GET /` = 200, unauthenticated API = 401,
`docker stop` exit 0). A run is only evidence for the commit it names; nothing
in this document promotes a candidate smoke result to release qualification. The smoke
keeps `release` as its default and records `packageProfile=release` /
`releaseProfileVerified=true` for this candidate. `container-proof.json` records
`agentRuntimeBundled: true` and `piBundled: true`; the Step Summary also reports
bundled Pi, without claiming model-call qualification.

Not covered here: any agent Runtime execution, any model call, real-phone
acceptance, and container-specific qualification. The Server-level Gate B
(Runtime × version × OS) remains outstanding, exactly as for the native package.
