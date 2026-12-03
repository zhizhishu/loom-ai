#!/usr/bin/env bash
# Colab/Linux only. No production configuration or data is consumed.
set +x
set -Eeuo pipefail
umask 077

if [[ "$(uname -s)" != Linux ]]; then
  printf '%s\n' 'ERROR: this runner requires Colab/Linux.' >&2
  exit 2
fi
for tool in python3 cargo openssl mktemp setsid sha256sum; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    printf 'ERROR: missing prerequisite: %s\n' "$tool" >&2
    exit 2
  fi
done
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
ROOT="$(cd -- "$HERE/../../../.." && pwd -P)"
[[ -f "$ROOT/Cargo.lock" && -f "$ROOT/Cargo.toml" ]] || exit 2
[[ ! -L "$HERE/.runtime" ]] || { printf '%s\n' 'ERROR: .runtime must not be a symlink.' >&2; exit 2; }
mkdir -p -- "$HERE/.runtime"
RUN="$(mktemp -d "$HERE/.runtime/run-XXXXXXXX")"
mkdir -- "$RUN/tmp"
export TMPDIR="$RUN/tmp" MAIL_ACCEPTANCE_RUN_DIR="$RUN"
LOCK_BEFORE="$(sha256sum "$ROOT/Cargo.lock")"
OWNED_GROUP=''
STAGE=setup
cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [[ -n "$OWNED_GROUP" ]]; then
    kill -TERM -- "-$OWNED_GROUP" 2>/dev/null || true
    sleep 2
    kill -KILL -- "-$OWNED_GROUP" 2>/dev/null || true
    wait "$OWNED_GROUP" 2>/dev/null || true
  fi
  if [[ "$(sha256sum "$ROOT/Cargo.lock")" != "$LOCK_BEFORE" ]]; then
    printf '%s\n' 'ERROR: Cargo.lock changed; runner will not restore or regenerate it.' >&2
    rc=1
  fi
  printf 'Runner exit=%s stage=%s\n' "$rc" "$STAGE"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
step() {
  STAGE="$1"
  shift
  printf 'RUN %s\n' "$STAGE"
  setsid "$@" >"$RUN/$STAGE.log" 2>&1 &
  OWNED_GROUP=$!
  local rc=0
  wait "$OWNED_GROUP" || rc=$?
  kill -TERM -- "-$OWNED_GROUP" 2>/dev/null || true
  sleep 1
  kill -KILL -- "-$OWNED_GROUP" 2>/dev/null || true
  OWNED_GROUP=''
  printf 'EXIT %s=%s (private diagnostics retained; not printed)\n' "$STAGE" "$rc"
  return "$rc"
}
# Do not propagate deployment, OAuth, SMTP, proxy or custom compiler settings to fixtures.
for name in ${!LOOM_@} ${!ROVAI_@} ${!MIKKA_@} ${!RESEND_@}; do unset "$name"; done
unset SSL_CERT_FILE SSL_CERT_DIR HTTP_PROXY HTTPS_PROXY ALL_PROXY http_proxy https_proxy all_proxy
unset RUST_LOG RUSTFLAGS CARGO_ENCODED_RUSTFLAGS RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER CARGO_TARGET_DIR
unset PYTHONPATH PYTHONHOME
export PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1
export PIP_CONFIG_FILE=/dev/null PIP_NO_CACHE_DIR=1
unset PIP_INDEX_URL PIP_EXTRA_INDEX_URL PIP_TRUSTED_HOST
cd -- "$ROOT"
step venv python3 -m venv "$RUN/venv"
PY="$RUN/venv/bin/python"
step dependencies "$PY" -m pip install --disable-pip-version-check -r "$HERE/requirements.txt"
step ca openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=LOOM disposable CA' \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$RUN/ca.key" -out "$RUN/ca.pem"
step csr openssl req -newkey rsa:2048 -nodes -subj '/CN=localhost' \
  -keyout "$RUN/sink.key" -out "$RUN/sink.csr"
printf '%s\n' 'subjectAltName=DNS:localhost' 'basicConstraints=critical,CA:FALSE' \
  'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=serverAuth' > "$RUN/sink.ext"
step certificate openssl x509 -req -days 1 -in "$RUN/sink.csr" -CA "$RUN/ca.pem" -CAkey "$RUN/ca.key" \
  -CAcreateserial -extfile "$RUN/sink.ext" -out "$RUN/sink.pem"
export MAIL_SINK_CERT="$RUN/sink.pem" MAIL_SINK_KEY="$RUN/sink.key" MAIL_SINK_CA="$RUN/ca.pem"
step web-tests cargo test -p loom-web --locked
step web-test-build cargo test -p loom-web --lib --locked --no-run --message-format=json
step host-build cargo build -p loom-host --bin loom-host --locked --message-format=json
STAGE=executable-discovery
# Cargo compiler-artifact JSON, never a guessed target/debug/deps filename.
"$PY" - "$RUN" <<'PY'
import json
from pathlib import Path
import sys
root = Path(sys.argv[1])
for log, name, kind, testing, output in (
    ('web-test-build', 'loom_web', 'lib', True, 'web-test-path'),
    ('host-build', 'loom-host', 'bin', False, 'host-path'),
):
    matches = set()
    for line in (root / (log + '.log')).read_text().splitlines():
        try:
            item = json.loads(line)
        except ValueError:
            continue
        target = item.get('target', {})
        if (item.get('reason') == 'compiler-artifact' and target.get('name') == name
                and kind in target.get('kind', []) and item.get('profile', {}).get('test') == testing
                and item.get('executable')):
            matches.add(str(Path(item['executable']).resolve(strict=True)))
    if len(matches) != 1:
        raise SystemExit('ERROR: expected exactly one Cargo executable artifact')
    (root / output).write_text(matches.pop())
PY
export LOOM_MAIL_TEST_BINARY="$(<"$RUN/web-test-path")"
export LOOM_MAIL_HOST_BINARY="$(<"$RUN/host-path")"
cd -- "$HERE"
# Each Python process owns its sink. Transport teardown finishes before Host E2E starts.
for suite in Acceptance HostAcceptance; do
  step "$suite" "$PY" test_acceptance.py "$suite"
done
STAGE=complete
printf '%s\n' 'Transport and SMTP/HTTP Host API E2E stages returned zero; browser/Server OAuth acceptance was not run.'
