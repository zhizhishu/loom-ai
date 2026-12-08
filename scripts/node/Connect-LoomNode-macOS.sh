#!/usr/bin/env bash
# Loom Node kit (macOS): connect or reconnect this machine.
#
# The pairing code never touches argv, the environment, a file, or a log. It is
# read once from a hidden interactive prompt or from the first stdin line and
# handed to loom-node only through its stdin pipe (--pair-code-stdin).
#
# Requires bash (not POSIX sh): interactive read, character classes and
# parameter expansion below are bash features.
#
# Two optional devices are opt-in and mirror loom-node's own contract: the
# physical desktop is --computer-helper plus --computer-python, the virtual
# screen is the six LOOM_SHOWER_* values. See README.md before enabling either.
set -u

connect_path='/api/v1/nodes/connect'

die() {
    printf 'Connect-LoomNode: %s\n' "$*" >&2
    exit 1
}

# ---- arguments -------------------------------------------------------------
server=''
data_dir=''
computer_helper=''
computer_python=''
shower_sidecar=''
shower_node=''
usage='Connect-LoomNode.sh -s <ws://|wss://host/api/v1/nodes/connect> [-d <data dir>] [--computer-helper <file> --computer-python <file>] [--shower-sidecar <file> --shower-node <file>]'
while [ "$#" -gt 0 ]; do
    case "$1" in
        -s | --server)
            [ "$#" -ge 2 ] || die 'Missing the value for --server.'
            server=$2
            shift 2
            ;;
        -d | --data-dir)
            [ "$#" -ge 2 ] || die 'Missing the value for --data-dir.'
            data_dir=$2
            shift 2
            ;;
        --computer-helper)
            [ "$#" -ge 2 ] || die 'Missing the value for --computer-helper.'
            computer_helper=$2
            shift 2
            ;;
        --computer-python)
            [ "$#" -ge 2 ] || die 'Missing the value for --computer-python.'
            computer_python=$2
            shift 2
            ;;
        --shower-sidecar)
            [ "$#" -ge 2 ] || die 'Missing the value for --shower-sidecar.'
            shower_sidecar=$2
            shift 2
            ;;
        --shower-node)
            [ "$#" -ge 2 ] || die 'Missing the value for --shower-node.'
            shower_node=$2
            shift 2
            ;;
        *)
            die "Unknown argument: $1 (usage: $usage)"
            ;;
    esac
done

# ---- server: absolute ws/wss URL ending at the outbound node channel path ---
[ -n "$server" ] || die 'Server is empty. Pass -s wss://host/api/v1/nodes/connect.'
case "$server" in
    *[[:space:]]*) die 'Server must not contain whitespace.' ;;
esac
case "$server" in
    *'"'*) die 'Server must not contain a double quote.' ;;
esac
case "$server" in
    ws://?* | wss://?*) ;;
    *) die 'Server must be an absolute ws:// or wss:// URL.' ;;
esac

scheme=${server%%://*}
remainder=${server#*://}
authority=${remainder%%/*}
if [ "$authority" = "$remainder" ]; then
    url_path=''
else
    url_path=/${remainder#*/}
fi
case "$url_path" in
    *"$connect_path") ;;
    *) die "Server path must end with ${connect_path}." ;;
esac

host=${authority##*@}
case "$host" in
    \[*) host=${host%%]*} && host=${host#\[} ;;
    *) host=${host%%:*} ;;
esac
[ -n "$host" ] || die 'Server is missing a host.'
if [ "$scheme" = 'ws' ]; then
    host=$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')
    case "$host" in
        localhost | 127.0.0.1 | ::1) ;;
        *) die 'Plaintext ws:// is only allowed to a loopback host. Use wss:// for a remote server.' ;;
    esac
fi

# ---- data directory: holds loom-node's own node.json credential -------------
if [ -z "$data_dir" ]; then
    [ -n "${HOME:-}" ] || die 'HOME is unset. Pass -d with an explicit data directory.'
    data_dir="$HOME/Library/Application Support/LoomNode"
fi
while [ "${data_dir%/}" != "$data_dir" ]; do
    data_dir=${data_dir%/}
done
[ -n "$data_dir" ] || die 'DataDir must not be the filesystem root.'
mkdir -p -- "$data_dir" 2>/dev/null || die "Could not create the data directory: $data_dir"
[ -d "$data_dir" ] || die "Could not create the data directory: $data_dir"

# ---- loom-node beside this script, whatever the working directory is -------
script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P) || die 'Could not resolve the script directory.'
node_bin=$script_dir/loom-node
[ -f "$node_bin" ] || die "loom-node was not found beside this script: $node_bin"
[ -x "$node_bin" ] || die "loom-node is not executable: $node_bin"

# ---- optional devices: physical (Computer) and virtual (Shower) ------------
# loom-node keeps a device off unless an operator names it: the physical
# desktop needs --computer-helper and --computer-python as absolute existing
# files, the virtual screen needs all six LOOM_SHOWER_* values. Every option
# below forwards one of those trusted values; no path, identity or fallback is
# invented here, and nothing is enabled unless it was asked for.
#
# macOS has no backend for either device in this wave: the physical helper only
# speaks Windows GDI and X11, and the Shower manager only builds a win32 or
# linux backend. The flags are still accepted so the failure stays the node's
# own honest "unavailable" instead of a script that pretends to support it.

# resolve_kit_file <label> <path>: canonical absolute path in resolved_path.
# A relative path is resolved against this shell's working directory, never
# against PATH, so a typo cannot silently pick up an unrelated program.
resolve_kit_file() {
    case "$2" in
        *'"'*) die "$1 must not contain a double quote: $2" ;;
    esac
    parent_dir=$(CDPATH='' cd -- "$(dirname -- "$2")" 2>/dev/null && pwd -P) ||
        die "$1 is not inside an existing directory: $2"
    resolved_path=$parent_dir/$(basename -- "$2")
}

# resolve_kit_tool <label> <value>: a bare program name is looked up on PATH
# once, so loom-node still receives an absolute file.
resolve_kit_tool() {
    case "$2" in
        */*) resolve_kit_file "$1" "$2" ;;
        *)
            resolved_tool=$(command -v "$2" 2>/dev/null) || die "$1 was not found on PATH: $2"
            resolve_kit_file "$1" "$resolved_tool"
            ;;
    esac
}

# check_identity <name> <value>: the only shape loom-node and the sidecar take.
check_identity() {
    [ "${#2}" -le 128 ] || die "$1 is longer than 128 characters."
    case "$2" in
        *[!A-Za-z0-9._-]*) die "$1 may contain only A-Z a-z 0-9 . _ - : $2" ;;
    esac
}

if [ -n "$computer_helper" ] || [ -n "$computer_python" ]; then
    [ -n "$computer_helper" ] && [ -n "$computer_python" ] ||
        die 'Pass both --computer-helper and --computer-python, or neither: loom-node keeps the physical desktop off unless both are existing files.'
    resolve_kit_file '--computer-helper' "$computer_helper"
    computer_helper=$resolved_path
    [ -f "$computer_helper" ] || die "--computer-helper is not a file: $computer_helper"
    resolve_kit_tool '--computer-python' "$computer_python"
    computer_python=$resolved_path
    [ -f "$computer_python" ] || die "--computer-python is not a file: $computer_python"
    [ -x "$computer_python" ] || die "--computer-python is not executable: $computer_python"
    printf 'Physical desktop helper: %s\n' "$computer_helper"
fi

if [ -n "$shower_sidecar" ] || [ -n "$shower_node" ]; then
    [ -n "$shower_sidecar" ] && [ -n "$shower_node" ] ||
        die 'Pass both --shower-sidecar and --shower-node, or neither.'
    resolve_kit_file '--shower-sidecar' "$shower_sidecar"
    shower_sidecar=$resolved_path
    [ -f "$shower_sidecar" ] || die "--shower-sidecar is not a file: $shower_sidecar"
    resolve_kit_tool '--shower-node' "$shower_node"
    shower_node=$resolved_path
    [ -f "$shower_node" ] || die "--shower-node is not a file: $shower_node"
    [ -x "$shower_node" ] || die "--shower-node is not executable: $shower_node"
    LOOM_SHOWER_SIDECAR=$shower_sidecar
    LOOM_SHOWER_NODE=$shower_node
    export LOOM_SHOWER_SIDECAR LOOM_SHOWER_NODE
    printf 'Virtual screen sidecar: %s\n' "$shower_sidecar"
fi

# loom-node reads all six LOOM_SHOWER_* values and keeps the virtual screen off
# when any one is missing. Refuse a half-configured operator here instead of
# letting the node drop the device with a single stderr line.
if [ -n "${LOOM_SHOWER_NODE:-}" ] || [ -n "${LOOM_SHOWER_SIDECAR:-}" ] ||
    [ -n "${LOOM_SHOWER_DATA_ROOT:-}" ] || [ -n "${LOOM_SHOWER_TENANT_ID:-}" ] ||
    [ -n "${LOOM_SHOWER_DEVICE_ID:-}" ] || [ -n "${LOOM_SHOWER_BOT_ID:-}" ]; then
    missing_shower=''
    [ -n "${LOOM_SHOWER_NODE:-}" ] || missing_shower="$missing_shower LOOM_SHOWER_NODE"
    [ -n "${LOOM_SHOWER_SIDECAR:-}" ] || missing_shower="$missing_shower LOOM_SHOWER_SIDECAR"
    [ -n "${LOOM_SHOWER_DATA_ROOT:-}" ] || missing_shower="$missing_shower LOOM_SHOWER_DATA_ROOT"
    [ -n "${LOOM_SHOWER_TENANT_ID:-}" ] || missing_shower="$missing_shower LOOM_SHOWER_TENANT_ID"
    [ -n "${LOOM_SHOWER_DEVICE_ID:-}" ] || missing_shower="$missing_shower LOOM_SHOWER_DEVICE_ID"
    [ -n "${LOOM_SHOWER_BOT_ID:-}" ] || missing_shower="$missing_shower LOOM_SHOWER_BOT_ID"
    [ -z "$missing_shower" ] ||
        die "The virtual screen needs all six LOOM_SHOWER_* values; missing:$missing_shower"
    resolve_kit_tool 'LOOM_SHOWER_NODE' "$LOOM_SHOWER_NODE"
    LOOM_SHOWER_NODE=$resolved_path
    [ -f "$LOOM_SHOWER_NODE" ] || die "LOOM_SHOWER_NODE is not a file: $LOOM_SHOWER_NODE"
    [ -x "$LOOM_SHOWER_NODE" ] || die "LOOM_SHOWER_NODE is not executable: $LOOM_SHOWER_NODE"
    resolve_kit_file 'LOOM_SHOWER_SIDECAR' "$LOOM_SHOWER_SIDECAR"
    LOOM_SHOWER_SIDECAR=$resolved_path
    [ -f "$LOOM_SHOWER_SIDECAR" ] || die "LOOM_SHOWER_SIDECAR is not a file: $LOOM_SHOWER_SIDECAR"
    # The node requires an existing directory; create it like the data directory.
    mkdir -p -- "$LOOM_SHOWER_DATA_ROOT" 2>/dev/null ||
        die "Could not create LOOM_SHOWER_DATA_ROOT: $LOOM_SHOWER_DATA_ROOT"
    shower_root=$(CDPATH='' cd -- "$LOOM_SHOWER_DATA_ROOT" && pwd -P) ||
        die "LOOM_SHOWER_DATA_ROOT is not a directory: $LOOM_SHOWER_DATA_ROOT"
    LOOM_SHOWER_DATA_ROOT=$shower_root
    export LOOM_SHOWER_NODE LOOM_SHOWER_SIDECAR LOOM_SHOWER_DATA_ROOT
    check_identity LOOM_SHOWER_TENANT_ID "${LOOM_SHOWER_TENANT_ID:-}"
    check_identity LOOM_SHOWER_DEVICE_ID "${LOOM_SHOWER_DEVICE_ID:-}"
    check_identity LOOM_SHOWER_BOT_ID "${LOOM_SHOWER_BOT_ID:-}"
    printf 'Virtual screen owner: %s / %s / %s\n' \
        "$LOOM_SHOWER_TENANT_ID" "$LOOM_SHOWER_DEVICE_ID" "$LOOM_SHOWER_BOT_ID"
fi

# ---- loom-node arguments: trusted paths travel as argv, never through a shell
set -- --data-dir "$data_dir" --server "$server"
if [ -n "$computer_helper" ]; then
    set -- "$@" --computer-helper "$computer_helper" --computer-python "$computer_python"
fi

credential=$data_dir/node.json
if [ -e "$credential" ]; then
    printf 'Reconnecting with the stored node credential: %s\n' "$credential"
    exec "$node_bin" "$@"
fi

# ---- first pairing only: one code, never stored by this script --------------
printf 'Pairing this node once; the code is used once and not stored by this script.\n'
pair_code=''
if [ -t 0 ]; then
    printf 'One-time pairing code: ' >&2
    IFS= read -rs pair_code || true
    printf '\n' >&2
else
    IFS= read -r pair_code || true
fi
pair_code=${pair_code#"${pair_code%%[![:space:]]*}"}
pair_code=${pair_code%"${pair_code##*[![:space:]]}"}
# Errors below never echo the code itself.
[ -n "$pair_code" ] || die 'The pairing code is empty.'
[ "${#pair_code}" -le 4096 ] || die 'The pairing code is longer than loom-node accepts.'
case "$pair_code" in
    *[[:cntrl:]]*) die 'The pairing code contains control characters.' ;;
esac

printf '%s\n' "$pair_code" | "$node_bin" "$@" --pair-code-stdin
status=$?
unset pair_code
exit "$status"
