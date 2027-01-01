#!/usr/bin/env sh
# Installs (or reinstalls) the agent-bus LaunchAgents.
#
# On the machine that hosts the bus:
#   ai.rawr.agent-bus.fluree  the bus's own Fluree transaction server (loopback only); its data
#                             and admin APIs require the token in fluree-token
#   ai.rawr.agent-bus         `agent-bus serve`: this machine's MCP endpoint and Codex delivery
# On first install it creates the signing key and token and points the bus at the Fluree ledger
# (config.json).
#
# On a new machine use a verified release with --role station --prepare-station.
# Pair the returned UUID with the authority, then repeat without --prepare-station.
# Only a remote writer that can verify its current binding can use
# --remote SSH_HOST to refresh its Fluree token and tunnel.
#
# --runtime-only --bun /absolute/path/to/bun updates just the managed command and serve
# LaunchAgent, verifying the existing binding without reprovisioning Fluree, SSH or credentials.
# It also supports same-binding rollback:
# run this retained installer with AGENT_BUS_REPO=/absolute/canonical/source and the old
# explicit Bun after restoring that source. The selected Bun must match its package pin.
# Full installs may omit --bun to select the Bun currently on PATH.
#
# --release /abs/releases/<id> --expect <manifest sha256> binds the managed command to a
# verified release instead of a source checkout (docs/frames/release-packaging.md). It needs
# no checkout. A release pins the host Bun by hash and carries its installer and
# verifier. Pass --bun with the real executable when PATH uses a shim. The release must sit directly in AGENT_BUS_RELEASES (default
# ~/.local/share/agent-bus/releases) and match the anchored manifest digest. An update
# touches only the launcher and the serve LaunchAgent, and it records the
# previous launcher in the releases directory's sibling bindings/. Either mode adopts a
# launcher the other wrote, and keeps an existing owned serve LaunchAgent unchanged (its port
# and state directory included; a disagreeing AGENT_BUS_PORT or AGENT_BUS_DIR is refused).
# Before running anything a release holds, it checks the files it runs with system tools
# against the anchored manifest. Run this installer from known code: the reviewed checkout,
# or a release copy checked the same way first (docs/frames/release-packaging.md).
# --bind-only with --release and --expect changes the launcher without starting serve. It
# requires the existing owned job to be persistently disabled, unloaded and off its port.
# The operator must separately establish that the previously running process has exited.
#
# AGENT_BUS_DIR, AGENT_BUS_FLUREE_PORT, AGENT_BUS_PORT, AGENT_BUS_LABEL (the label prefix) and
# AGENT_BUS_LAUNCHER (the managed `agent-bus` executable) override the defaults, so a
# disposable instance can run beside the real one. AGENT_BUS_REPO selects the source root.

set -eu

remote=""
prepare_station=false
allow_first_create=false
release=""
role=""
release_entry=cli.js
expect=""
runtime_only=false
bind_only=false
show_help=false
bun_bin=""
usage() {
  echo "usage: $0 [--remote SSH_HOST] [--bun /absolute/path/to/bun]"
  echo "       $0 --runtime-only --bun /absolute/path/to/bun"
  echo "       $0 --release /absolute/releases/<id> --expect <manifest sha256> [--bun /absolute/path/to/bun] [--role writer|station] [--bind-only]"
  echo "       $0 --release /absolute/releases/<id> --expect <manifest sha256> [--bun /absolute/path/to/bun] --role station --prepare-station"
  echo "After pairing, repeat without --prepare-station. Role changes require --role and --bind-only."
  echo "Use --remote only to recover an existing remote writer."
  echo "AGENT_BUS_REPO may select an absolute source root, including for explicit rollback."
}
fail() { echo "$*" >&2; exit 1; }
while [ "$#" -gt 0 ]; do
  case "$1" in
    --remote|--bun)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 requires a value"
      case "$2" in --*) fail "$1 requires a value" ;; esac
      if [ "$1" = --remote ]; then
        [ -z "$remote" ] || fail "--remote was supplied more than once"
        remote=$2
      else
        [ -z "$bun_bin" ] || fail "--bun was supplied more than once"
        case "$2" in /*) bun_bin=$2 ;; *) fail "--bun must name an absolute executable path" ;; esac
      fi
      shift 2
      ;;
    --role)
      [ -z "$role" ] || fail "--role was supplied more than once"
      case "${2:-}" in station) release_entry=station.js ;; writer) ;; *) fail "--role requires station or writer" ;; esac
      role=$2
      shift 2
      ;;
    --release|--expect)
      [ "$#" -ge 2 ] && [ -n "$2" ] || fail "$1 requires a value"
      case "$2" in --*) fail "$1 requires a value" ;; esac
      if [ "$1" = --release ]; then
        [ -z "$release" ] || fail "--release was supplied more than once"
        case "$2" in /*[!/]*) release=$2 ;; *) fail "--release must name an absolute directory" ;; esac
      else
        [ -z "$expect" ] || fail "--expect was supplied more than once"
        expect=$2
      fi
      shift 2
      ;;
    --runtime-only)
      [ "$runtime_only" = false ] || fail "--runtime-only was supplied more than once"
      runtime_only=true
      shift
      ;;
    --prepare-station)
      [ "$prepare_station" = false ] || fail "--prepare-station was supplied more than once"
      prepare_station=true
      shift
      ;;
    --bind-only)
      [ "$bind_only" = false ] || fail "--bind-only was supplied more than once"
      bind_only=true
      shift
      ;;
    --help|-h) show_help=true; shift ;;
    *) usage >&2; fail "unknown argument: $1" ;;
  esac
done
[ "$show_help" = false ] || { usage; exit 0; }
[ -z "$role" ] || [ -n "$release" ] || fail "--role requires --release"
if [ "$prepare_station" = true ]; then
  [ "$role" = station ] || fail "--prepare-station requires --role station"
  [ "$bind_only" = false ] || fail "--prepare-station cannot be combined with --bind-only"
fi
if [ "$runtime_only" = true ]; then
  [ -z "$remote" ] || fail "--runtime-only cannot be combined with --remote"
  [ -n "$bun_bin" ] || fail "--runtime-only requires an explicit --bun path"
fi
[ -n "$expect" ] && [ -z "$release" ] && fail "--expect requires --release"
[ "$bind_only" = false ] || [ -n "$release" ] || fail "--bind-only requires --release and --expect"
# One spelling of the release for every check and the binding: no trailing separator, which
# would make a test of the path follow a link standing in its place.
while :; do case "$release" in */) release=${release%/} ;; *) break ;; esac; done
case "/$release/" in
  //) ;;
  */./*|*/../*) fail "--release must name a release directory, not . or .." ;;
esac
if [ -n "$release" ]; then
  [ "$runtime_only" = false ] || fail "--release cannot be combined with --runtime-only"
  [ -z "$remote" ] || fail "--release cannot be combined with --remote"
  [ -n "$expect" ] || fail "--release requires --expect with the recorded manifest digest"
fi

# A release names everything it runs, so release mode reads no source checkout.
repo_dir=""
if [ -z "$release" ]; then
  source_root="${AGENT_BUS_REPO:-$(cd "$(dirname "$0")/.." && pwd -P)}"
  case "$source_root" in /*) ;; *) fail "AGENT_BUS_REPO must name an absolute source root" ;; esac
  repo_dir=$(cd "$source_root" && pwd -P) || fail "source root does not exist: $source_root"
  entry="$repo_dir/apps/agent-bus/src/bin.ts"
  legacy="$repo_dir/src/bin.ts"
  if [ -e "$legacy" ] || [ -L "$legacy" ]; then
    if [ -e "$entry" ] || [ -L "$entry" ]; then fail "ambiguous source entry"; fi
    entry="$legacy"
  fi
  [ -f "$entry" ] && [ ! -L "$entry" ] || fail "expected a regular source entry: $entry"
fi
if [ -z "$bun_bin" ]; then
  bun_bin=$(command -v bun) || fail "bun is not on PATH; supply --bun /absolute/path/to/bun"
  bun_bin="$(cd "$(dirname "$bun_bin")" && pwd -P)/$(basename "$bun_bin")"
fi
[ -f "$bun_bin" ] && [ -x "$bun_bin" ] || fail "Bun is not an executable file: $bun_bin"
bus_dir="${AGENT_BUS_DIR:-$HOME/.agent-bus}"
fluree_dir="$bus_dir/fluree"
port="${AGENT_BUS_FLUREE_PORT:-8095}"
url="http://127.0.0.1:$port"
bus_port="${AGENT_BUS_PORT:-8096}"
token_file="$bus_dir/fluree-token"
ledger="agent-bus:main"
agents="$HOME/Library/LaunchAgents"
domain="gui/$(id -u)"
prefix="${AGENT_BUS_LABEL:-ai.rawr.agent-bus}"
launcher="${AGENT_BUS_LAUNCHER:-$HOME/.local/bin/agent-bus}"
releases="${AGENT_BUS_RELEASES:-$HOME/.local/share/agent-bus/releases}"
case "$releases" in /*) ;; *) fail "AGENT_BUS_RELEASES must be an absolute path" ;; esac
# Compare real paths: a release is recognised only directly inside this directory.
if [ -d "$releases" ]; then releases=$(cd "$releases" && pwd -P); fi
case "$launcher" in /*) ;; *) fail "AGENT_BUS_LAUNCHER must be an absolute path" ;; esac
case "$prefix" in ""|*/*) fail "AGENT_BUS_LABEL must be a nonempty label without slashes" ;; esac

if [ -n "$release" ]; then
  # The release must sit directly in the releases directory, by its real path.
  release_parent=$(cd "$release/.." 2>/dev/null && pwd -P) || fail "release directory does not exist: $release"
  [ "$release_parent" = "$releases" ] || fail "release is not directly inside $releases: $release"
  case "$(basename "$release")" in .*) fail "release name must not start with a dot" ;; esac
  [ -d "$release" ] && [ ! -L "$release" ] || fail "release is not a real directory: $release"
  release="$release_parent/$(basename "$release")"
  # Anchor with system tools before running anything the release holds: its manifest must
  # be the recorded one, and every file run here (host Bun, verifier and Bun config) a
  # regular file, not a link, with the bytes that manifest lists.
  for part in manifest.json app; do
    [ -e "$release/$part" ] && [ ! -L "$release/$part" ] || fail "Release did not verify: $part is missing or a link: $release"
  done
  [ -f "$release/manifest.json" ] && [ -d "$release/app" ] \
    || fail "Release did not verify: its manifest or app has the wrong type: $release"
  # Types before any hash: shasum would wait forever on a FIFO.
  for listed in app/release.js app/bunfig.toml; do
    [ -f "$release/$listed" ] && [ ! -L "$release/$listed" ] \
      || fail "Release did not verify: $listed is not a regular file: $release"
  done
  digest=$(/usr/bin/shasum -a 256 "$release/manifest.json" 2>/dev/null) || digest=""
  [ "${digest%% *}" = "$expect" ] || fail "Release did not verify against the expected manifest digest: $release"
  want=$(/usr/bin/plutil -extract bun.sha256 raw -o - "$release/manifest.json" 2>/dev/null) || want=""
  bun_bin=$(/bin/realpath "$bun_bin") || fail "Cannot resolve Bun"
  have=$(/usr/bin/shasum -a 256 "$bun_bin" 2>/dev/null) || have=""
  [ -n "$want" ] && [ "${have%% *}" = "$want" ] || fail "Release did not verify: selected Bun differs from its manifest: $bun_bin"
  checked=""
  i=0
  while listed=$(/usr/bin/plutil -extract "files.$i.path" raw -o - "$release/manifest.json" 2>/dev/null); do
    case "$listed" in
      app/release.js|app/bunfig.toml|app/cli.js|app/station.js)
        file="$release/$listed"
        [ -f "$file" ] && [ ! -L "$file" ] || fail "Release did not verify: $listed is not a regular file: $release"
        want=$(/usr/bin/plutil -extract "files.$i.sha256" raw -o - "$release/manifest.json" 2>/dev/null) || want=""
        have=$(/usr/bin/shasum -a 256 "$file" 2>/dev/null) || have=""
        [ -n "$want" ] && [ "${have%% *}" = "$want" ] || fail "Release did not verify: $listed differs from its manifest: $release"
        checked="$checked $listed"
        ;;
    esac
    i=$((i + 1))
  done
  for listed in app/release.js app/bunfig.toml app/cli.js; do
    case "$checked " in *" $listed "*) ;; *) fail "Release did not verify: its manifest does not list $listed: $release" ;; esac
  done
  # A predecessor verifier can ignore new flags. Require the anchored station entry here too.
  if [ "$role" = station ]; then
    case "$checked " in *" app/station.js "*) ;; *) fail "Release does not contain app/station.js" ;; esac
  fi
  # The release's own verifier checks every file; it writes nothing, not even Bun's cache.
  (cd / && env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    "$bun_bin" --no-env-file --config="$release/app/bunfig.toml" "$release/app/release.js" verify "$release" --expect "$expect" --bun "$bun_bin" --role "${role:-writer}" >/dev/null) \
    || fail "Release did not verify against the expected manifest digest: $release"
fi

# Validate source, runtime and ownership before creating any directories or temporary files.
# Recognition is the exact generated shape, not merely the marker or an executable bit.
# An explicit empty config: Bun would otherwise apply a bunfig.toml (and its preload) from here.
if [ -n "$release" ]; then mode=release pins="$release/manifest.json" entry=""
else mode=source pins="$repo_dir/package.json"; fi
# The script is given with -e, never as stdin after "-": Bun reads the next argument as a
# possible subcommand, so an argument such as "a" would run `bun add`.
validation_js=$(cat <<'JS'
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, normalize, resolve } from "node:path";
const [mode, manifestPath, launcher, entry, runtimePath, releases, requireExisting, role] = process.argv.slice(1);
const fail = (message) => { console.error(message); process.exit(1); };
const accept = (previous = "writer") => {
  if (previous === "station" && !role) fail("An installed station requires explicit --role");
  if ((role || "writer") !== previous && requireExisting !== "true")
    fail("Changing the serving role requires --role and --bind-only");
  process.stdout.write(`agent-bus-runtime-binding-v1:${realpathSync(runtimePath)}`);
  process.exit(0);
};
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
if (mode === "release") {
  if (Bun.version !== manifest.bun?.version)
    fail(`Release Bun ${Bun.version} differs from the manifest Bun ${manifest.bun?.version}`);
} else {
  const pin = manifest.engines?.bun;
  if (!/^\d+\.\d+\.\d+$/.test(pin ?? "") || manifest.packageManager !== `bun@${pin}`)
    fail(`Source must pin the same exact Bun in engines.bun and packageManager: ${manifestPath}`);
  if (Bun.version !== pin) fail(`Selected Bun ${Bun.version} does not match source pin ${pin}`);
  if (manifest.bin?.["agent-bus"] !== `.${entry.slice(dirname(manifestPath).length)}`)
    fail("Source entry disagrees with the agent-bus package bin");
}
// An upgrade may have removed the old target. Recognize either exact spelling
// in this checkout. Release activation still replaces a binding from any checkout.
const ownsEntry = (path) =>
  mode === "release"
    ? isAbsolute(path) && normalize(path) === path && path.endsWith("/src/bin.ts")
    : path === resolve(dirname(manifestPath), "apps/agent-bus/src/bin.ts") ||
      path === resolve(dirname(manifestPath), "src/bin.ts");
let info;
try { info = lstatSync(launcher); }
catch (error) {
  if (error.code === "ENOENT") {
    if (requireExisting === "true") fail(`--bind-only requires an existing owned launcher at ${launcher}`);
    // A missing launcher has no previous role. First station use must
    // separately prove a fresh reservation and an unoccupied job.
    accept(role || "writer");
  }
  throw error;
}
if (info.isSymbolicLink() && ownsEntry(resolve(dirname(launcher), readlinkSync(launcher))))
  accept();
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
if (info.isFile()) {
  const content = readFileSync(launcher, "utf8");
  const header = "#!/bin/sh\n# agent-bus managed runtime launcher v1\nexec ";
  if (content.startsWith(header)) {
    const match = /^'((?:[^']|'\\'')*)' --no-env-file '((?:[^']|'\\'')*)' "\$@"\n$/.exec(
      content.slice(header.length)
    );
    const runtime = match?.[1]?.replaceAll("'\\''", "'");
    const source = match?.[2]?.replaceAll("'\\''", "'");
    if (
      runtime !== undefined && source !== undefined && runtime.startsWith("/") &&
      !runtime.includes("\n") && !source.includes("\n") && ownsEntry(source) &&
      `${header}${quote(runtime)} --no-env-file ${quote(source)} "$@"\n` === content
    )
      accept();
  }
  // Accept the old bundled runtime only in the exact v2 form we installed.
  const match = /^#!\/bin\/sh\n# agent-bus managed release launcher v([23])\nexec '((?:[^']|'\\'')*)' --no-env-file --config='((?:[^']|'\\'')*)\/app\/bunfig\.toml' '((?:[^']|'\\'')*)\/app\/(cli|station)\.js' "\$@"\n$/.exec(content);
  if (match) {
    const runtime = match[2].replaceAll("'\\''", "'");
    const release = match[3].replaceAll("'\\''", "'");
    if (
      match[3] === match[4] && runtime.startsWith("/") && normalize(runtime) === runtime &&
      !runtime.includes("\n") && (match[1] === "3" || (match[5] === "cli" && runtime === release + "/runtime/bun")) &&
      release.startsWith("/") && !release.includes("\n") && normalize(release) === release &&
      dirname(release) === releases && !release.split("/").at(-1).startsWith(".")
    )
      accept(match[5] === "station" ? "station" : "writer");
  }
}
fail(`Refusing foreign launcher at ${launcher}; move it aside explicitly before installing`);
JS
)
validate_launcher() {
  validation=$(BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "$bun_bin" --no-env-file --config=/dev/null -e "$validation_js" \
    "$mode" "$pins" "$launcher" "$entry" "$bun_bin" "$releases" "$bind_only" "$role") \
    || fail "Selected Bun could not validate the source and launcher"
  case "$validation" in
    # Resolve a selected symlink once, rather than borrowing a mutable global Bun shim.
    agent-bus-runtime-binding-v1:/*) bun_bin=${validation#agent-bus-runtime-binding-v1:} ;;
    *) fail "Selected executable did not validate as Bun: $bun_bin" ;;
  esac
}
validate_launcher
if [ -z "$release" ]; then
  (cd / && env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    "$bun_bin" --no-env-file "$entry" --help >/dev/null) || fail "Selected runtime cannot run $entry --help"
fi

# Activation changes only what the launcher runs, so an existing serve job is kept as it is:
# its own port and state directory are the ones waited on, and an override that disagrees is
# refused rather than applied. Only the owned job, running exactly the launcher's serve, is
# kept; anything else under the label is refused unchanged. A full install still writes it.
keep_plist=false
serve_plist="$agents/$prefix.plist"
check_owned_plist() {
  refuse_plist() { fail "Refusing to change the serve LaunchAgent at $serve_plist: $1"; }
  [ -f "$serve_plist" ] && [ ! -L "$serve_plist" ] || refuse_plist "it is not a regular file"
  plist_json=$(/usr/bin/plutil -convert json -o - "$serve_plist" 2>/dev/null) || refuse_plist "it is not a readable plist"
  # The plist reaches the check on stdin, never in an argument a process listing shows.
  kept=$(printf '%s' "$plist_json" | (cd / && "$bun_bin" --no-env-file --config=/dev/null -e '
const [label, launcher, home] = process.argv.slice(1);
const job = JSON.parse(await Bun.stdin.text());
const env = job.EnvironmentVariables ?? {};
const port = env.AGENT_BUS_PORT ?? "8096";
const dir = env.AGENT_BUS_DIR ?? `${env.HOME ?? home}/.agent-bus`;
if (
  job.Label !== label || job.Program !== undefined || typeof env !== "object" ||
  JSON.stringify(job.ProgramArguments) !== JSON.stringify([launcher, "serve"]) ||
  !/^[0-9]+$/.test(port) || !dir.startsWith("/") || dir.includes("\n")
)
  process.exit(1);
process.stdout.write(`${port}\n${dir}`);
' "$prefix" "$launcher" "$HOME")) || refuse_plist "it is not the owned job running $launcher serve"
  kept_port=$(printf '%s\n' "$kept" | sed -n 1p)
  kept_dir=$(printf '%s\n' "$kept" | sed -n 2p)
  if [ -n "${AGENT_BUS_PORT:-}" ] && [ "$AGENT_BUS_PORT" != "$kept_port" ]; then
    refuse_plist "AGENT_BUS_PORT=$AGENT_BUS_PORT differs from its port $kept_port"
  fi
  if [ -n "${AGENT_BUS_DIR:-}" ] && [ "$AGENT_BUS_DIR" != "$kept_dir" ]; then
    refuse_plist "AGENT_BUS_DIR differs from its state directory $kept_dir"
  fi
  bus_port=$kept_port
  bus_dir=$kept_dir
  keep_plist=true
}
if { [ "$runtime_only" = true ] || [ -n "$release" ]; } && { [ -e "$serve_plist" ] || [ -L "$serve_plist" ]; }; then
  check_owned_plist
fi
[ "$bind_only" = false ] || [ "$keep_plist" = true ] || fail "--bind-only requires the existing owned serve LaunchAgent at $serve_plist"

# valid_identity FILE accepts a regular file holding one lowercase UUIDv4 with
# ASCII whitespace around it. It refuses links and bytes outside that alphabet.
valid_identity() {
  [ -f "$1" ] && [ ! -L "$1" ] &&
    [ "$(LC_ALL=C /usr/bin/tr -d '0123456789abcdef \t\r\n\v\f-' <"$1" | /usr/bin/wc -c | /usr/bin/tr -d ' ')" = 0 ] &&
    LC_ALL=C /usr/bin/awk '
      /[^ \t\r\v\f]/ { lines++; id = $0 }
      END {
        sub(/^[ \t\r\v\f]+/, "", id); sub(/[ \t\r\v\f]+$/, "", id)
        h = "[0-9a-f]"; h4 = h h h h
        exit !(lines == 1 && id ~ ("^" h4 h4 "-" h4 "-4" h h h "-[89ab]" h h h "-" h4 h4 h4 "$"))
      }' "$1"
}

# A same-label job must be attributable to this exact root before a full install
# changes anything. A conflicting or unreadable job is not evidence of a fresh root.
if [ "$runtime_only" = false ] && [ -z "$release" ] &&
  { [ -e "$serve_plist" ] || [ -L "$serve_plist" ]; }; then
  target_bus_dir=$bus_dir
  if (
    AGENT_BUS_DIR="" AGENT_BUS_PORT=""
    export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
    check_owned_plist
    [ "$kept_dir" = "$target_bus_dir" ]
  ) >/dev/null 2>&1; then
    if [ ! -e "$bus_dir" ] && [ ! -L "$bus_dir" ]; then
      fail "The owned serve LaunchAgent refers to a missing installation root. Restore its original state before reinstalling."
    fi
    [ -d "$bus_dir" ] && [ ! -L "$bus_dir" ] ||
      fail "The owned serve LaunchAgent refers to an unsafe installation root. Restore its original state before reinstalling."
    valid_identity "$bus_dir/installation-id" ||
      fail "The owned serve LaunchAgent requires its original valid installation-id. Restore it before reinstalling."
  else
    fail "The existing serve LaunchAgent cannot be attributed to the exact requested state root. Preserve it and resolve the conflicting or unknown job before reinstalling."
  fi
fi

# A first station needs both paths vacant. Updates require both owned files.
first_station=false
if [ "$role" = station ] && [ "$keep_plist" = false ]; then
  [ ! -e "$launcher" ] && [ ! -L "$launcher" ] ||
    fail "Restore the missing serve LaunchAgent before updating this station."
  case "$bus_dir" in /*) ;; *) fail "A new station requires an absolute AGENT_BUS_DIR" ;; esac
  [ ! -e "$bus_dir/installation-id" ] && [ ! -L "$bus_dir/installation-id" ] ||
    fail "This installation already has an identity. Restore its launcher and serve LaunchAgent."
  first_station=true
elif [ "$prepare_station" = true ]; then
  fail "Station preparation requires an unused launcher and serve LaunchAgent."
elif [ ! -e "$launcher" ] && [ ! -L "$launcher" ] &&
  { [ -e "$serve_plist" ] || [ -L "$serve_plist" ] || [ -e "$bus_dir/station" ] || [ -L "$bus_dir/station" ]; }; then
  fail "Restore the missing managed launcher before changing the serving role."
fi

# The exact target must prove the binding itself. A help/capability probe alone is not
# authority to open an existing store. Older targets do not emit either exact result.
check_serve_binding() {
  case "$mode" in
    release) set -- "$bun_bin" --no-env-file --config="$release/app/bunfig.toml" "$release/app/$release_entry" "$@" ;;
    source) set -- "$bun_bin" --no-env-file --config=/dev/null "$entry" "$@" ;;
  esac
  result=$(cd / && env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" LC_ALL=C CLICOLOR=0 \
    AGENT_BUS_DIR="$bus_dir" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 "$@" 2>/dev/null && printf '.') ||
    fail "The selected target could not verify this installation's serving binding. Preserve the state and restore or establish the binding before activating."
  if [ "$role" = station ]; then
    [ "$result" = "." ] || fail "The station did not prove its private binding."
    return
  fi
  case "$result" in
    'serve-binding-v1
.' ) ;;
    'first-create-reservation-v1
.' )
      [ "$allow_first_create" = true ] ||
        fail "An unspent creation reservation cannot authorize an existing-store activation."
      ;;
    *) fail "The selected target did not prove a supported serving binding." ;;
  esac
}
check_target_admission() {
  if [ "$role" = station ]; then
    check_serve_binding verify-station-binding
  elif [ "$allow_first_create" = true ]; then
    check_serve_binding verify-serve-binding --allow-first-create
  else
    check_serve_binding verify-serve-binding
  fi
}

# Preparation returns the public pairing ID. Claim authenticates the manual
# authority before it spends the reservation and publishes installation-id.
station_setup() {
  result=$(cd / && umask 077 && env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" LC_ALL=C CLICOLOR=0 \
    AGENT_BUS_DIR="$bus_dir" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    "$bun_bin" --no-env-file --config="$release/app/bunfig.toml" "$release/app/cli.js" "$1" 2>/dev/null && printf '.') ||
    fail "Could not complete $1. Check the station state and private pairing before retrying."
  if [ "$1" = prepare-station ]; then
    # Remove the expected newline and sentinel, then verify both along with the UUID.
    id=${result%??}
    [ "${#id}" = 36 ] && [ "$result" = "$(printf '%s\n.' "$id")" ] &&
      printf '%s\n' "$id" | LC_ALL=C /usr/bin/grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' ||
      fail "The release did not return one station UUID."
    printf '%s\n' "$id"
  else
    [ "$result" = "." ] && valid_identity "$bus_dir/installation-id" ||
      fail "The release did not confirm a new station identity."
  fi
}

launcher_tmp=""
agent_tmp=""
backup_pending=""
bindings_created=""
claiming_station=false
cleanup() {
  # First launch has no previous files to restore. Spend can succeed
  # before the identity link, or before both launch files are published.
  if [ "$claiming_station" = true ] &&
    { [ -f "$bus_dir/.mailbox-bootstrap-spent-v1" ] || [ -f "$bus_dir/installation-id" ]; }; then
    printf 'First station setup was interrupted. Preserve the identity and verify the staged pair before recovery:\n%s\n%s\n' \
      "$launcher_tmp" "$agent_tmp" >&2
    return
  fi
  [ -z "$launcher_tmp" ] || rm -f "$launcher_tmp"
  [ -z "$agent_tmp" ] || rm -f "$agent_tmp"
  [ -z "$backup_pending" ] || rm -f "$backup_pending"
  [ -z "$bindings_created" ] || rmdir "$bindings_created" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

shell_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
xml_escape() { printf '%s' "$1" | sed 's/\&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g; s/"/\&quot;/g; s/'"'"'/\&apos;/g'; }

# render_agent LABEL LOG ARG... emits a KeepAlive LaunchAgent running ARGs.
render_agent() {
  label=$1 log=$2
  shift 2
  {
    cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$(xml_escape "$label")</string>
  <key>ProgramArguments</key>
  <array>
PLIST
    for arg in "$@"; do printf '    <string>%s</string>\n' "$(xml_escape "$arg")"; done
    cat <<PLIST
  </array>
  <key>WorkingDirectory</key><string>$(xml_escape "$bus_dir")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>$(xml_escape "$HOME")</string>
    <key>AGENT_BUS_DIR</key><string>$(xml_escape "$bus_dir")</string>
    <key>AGENT_BUS_PORT</key><string>$(xml_escape "$bus_port")</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$(xml_escape "$log")</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$log")</string>
</dict>
</plist>
PLIST
  }
}

load_agent() {
  label=$1 log=$2
  # bootout returns before the old job is gone, and bootstrapping over it fails (error 5).
  launchctl bootout "$domain/$label" 2>/dev/null || true
  attempt=0
  while :; do
    launchctl print "$domain/$label" >/dev/null 2>&1 || {
      print_status=$?
      # Only 113 (service not found) confirms the label is unloaded.
      [ "$print_status" -eq 113 ] && break
      fail "Cannot inspect $label with launchctl print (exit $print_status)"
    }
    [ "$attempt" -lt 50 ] || fail "launchd did not unload $label before the timeout"
    attempt=$((attempt + 1))
    sleep 0.2
  done
  launchctl bootstrap "$domain" "$agents/$label.plist"
  echo "loaded $label; log: $log"
}

write_agent() {
  agent_tmp=$(mktemp "$agents/$1.plist.tmp.XXXXXX")
  render_agent "$@" > "$agent_tmp"
  chmod 644 "$agent_tmp"
  mv -f "$agent_tmp" "$agents/$1.plist"
  agent_tmp=""
  load_agent "$1" "$2"
}

# Stage both files before replacing either; mv replaces an old symlink, never its target.
install_runtime() {
  if [ "$first_station" = false ]; then
    check_target_admission
    mkdir -p "$bus_dir"
  fi
  mkdir -p "$agents" "$(dirname "$launcher")"
  launcher_tmp=$(mktemp "$launcher.tmp.XXXXXX")
  if [ -n "$release" ]; then
    {
      printf '#!/bin/sh\n# agent-bus managed release launcher v3\nexec '
      shell_quote "$bun_bin"
      printf ' --no-env-file --config='
      shell_quote "$release/app/bunfig.toml"
      printf ' '
      shell_quote "$release/app/$release_entry"
      printf ' "$@"\n'
    } > "$launcher_tmp"
  else
    {
      printf '#!/bin/sh\n# agent-bus managed runtime launcher v1\nexec '
      shell_quote "$bun_bin"
      printf ' --no-env-file '
      shell_quote "$entry"
      printf ' "$@"\n'
    } > "$launcher_tmp"
  fi
  chmod 755 "$launcher_tmp"
  (cd / && env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    "$launcher_tmp" --help >/dev/null) || fail "The new launcher cannot run --help"
  if [ "$keep_plist" = false ]; then
    agent_tmp=$(mktemp "$agents/$prefix.plist.tmp.XXXXXX")
    render_agent "$prefix" "$bus_dir/agent-bus.log" "$launcher" serve > "$agent_tmp"
    chmod 644 "$agent_tmp"
  fi
  if [ "$first_station" = true ]; then
    first_station_recheck staging
    claiming_station=true
    station_setup claim-station
    first_station_recheck publication
    # link(2) refuses every existing destination, even a directory or
    # dangling link. Now a retry can use the owned launcher and job.
    /bin/link "$launcher_tmp" "$launcher"
    /bin/link "$agent_tmp" "$serve_plist"
    claiming_station=false
    launchctl bootstrap "$domain" "$serve_plist"
    echo "loaded $prefix; log: $bus_dir/agent-bus.log"
    return
  fi
  if [ "$bind_only" = true ]; then
    held_recheck staging
    # An identical held rerun leaves both the rollback witness and launcher alone.
    if [ -f "$launcher" ] && [ ! -L "$launcher" ] && [ -x "$launcher" ]; then
      comparison=0
      /usr/bin/cmp -s "$launcher" "$launcher_tmp" || comparison=$?
      case "$comparison" in
        0) echo "release already bound; serve remains disabled and unloaded"; return ;;
        1) ;; # Different bytes require a replacement.
        *) fail "Cannot compare the staged launcher during held binding" ;;
      esac
    fi
  fi
  if [ -n "$release" ] && { [ -e "$launcher" ] || [ -L "$launcher" ]; }; then
    # Keep the binding this activation replaces, for rollback (a source one especially).
    bindings="$(dirname "$releases")/bindings"
    if [ "$bind_only" = true ]; then
      if [ ! -d "$bindings" ]; then
        [ ! -e "$bindings" ] && [ ! -L "$bindings" ] || fail "Bindings path is not a directory: $bindings"
        mkdir "$bindings"
        bindings_created="$bindings"
      fi
      [ ! -L "$bindings" ] || fail "Bindings directory is a link: $bindings"
      backup_path="$bindings/launcher.$(date -u +%Y%m%dT%H%M%SZ).$$.before-$(basename "$release")"
      [ ! -e "$backup_path" ] && [ ! -L "$backup_path" ] || fail "Rollback witness already exists: $backup_path"
      backup_pending="$backup_path"
      cp -P "$launcher" "$backup_pending"
    else
      mkdir -p "$bindings"
      cp -P "$launcher" "$bindings/launcher.$(date -u +%Y%m%dT%H%M%SZ).$$.before-$(basename "$release")"
    fi
  fi
  check_target_admission
  if [ "$bind_only" = true ]; then
    held_recheck replacement
    # Once binding starts, retain the witness even if replacement fails.
    backup_pending=""
  fi
  mv -f "$launcher_tmp" "$launcher"
  launcher_tmp=""
  if [ "$keep_plist" = false ]; then
    mv -f "$agent_tmp" "$agents/$prefix.plist"
    agent_tmp=""
  fi
  if [ "$bind_only" = true ]; then
    echo "release bound; serve remains disabled and unloaded"
  else
    load_agent "$prefix" "$bus_dir/agent-bus.log"
  fi
}

# valid_token FILE succeeds when FILE holds a JWS (three base64url parts).
valid_token() {
  [ -s "$1" ] && grep -Eq '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' "$1"
}

# require_auth checks that the Fluree server answering on $url enforces the token. A
# server being replaced can still answer briefly, so it is given half a minute; anything
# still open after that (another server holding the port) must not be used.
require_auth() {
  # Drop any inherited export attribute before reading the token once for all attempts.
  unset probe_token
  probe_token=$(cat "$token_file") || fail "Cannot read the Fluree token."
  probe="$url/v1/fluree/exists/agent-bus%3Amain"
  attempt=0
  while :; do
    open=$(curl -s -o /dev/null -w '%{http_code}' "$probe")
    allowed=$(printf 'Authorization: Bearer %s\n' "$probe_token" |
      curl -s -o /dev/null -w '%{http_code}' -H @- "$probe")
    [ "$open" = 401 ] && [ "$allowed" = 200 ] && break
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 75 ]; then
      echo "The Fluree server at $url does not enforce the bus token (without: $open, with: $allowed)." >&2
      echo "Stop whatever else holds port $port, then rerun." >&2
      exit 1
    fi
    sleep 0.4
  done
  unset probe_token
}

# wait_for URL LOG waits for a server's health endpoint.
wait_for() {
  attempt=0
  until curl -fsS "$1/health" >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    [ "$attempt" -lt 100 ] || { echo "Nothing answers at $1; see $2" >&2; exit 1; }
    sleep 0.2
  done
}

# Stations expose MCP on loopback. Only accept a completed read of the enrolled
# incarnation from the selected build. Status checks the actual process separately.
wait_for_station() {
  (cd / && env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin" BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    "$bun_bin" --no-env-file --config="$release/app/bunfig.toml" -e '
const [port, root, version] = process.argv.slice(1);
const { incarnation, codex } = await Bun.file(root + "/station/target.json").json();
if (!incarnation || (codex !== undefined && codex !== "ordinary")) process.exit(1);
const protocol = "2026-07-28";
const signal = AbortSignal.timeout(20_000);
async function request(id, method, params) {
  while (!signal.aborted) {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST", redirect: "manual", signal,
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": protocol, "mcp-method": method,
        ...(params.name ? { "mcp-name": params.name } : {})
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": protocol,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": {name: "agent-bus-installer", version: "1.0.0"}
      } } })
    }).catch(() => null);
    if (!response) { await Bun.sleep(200); continue; }
    if (!response.ok) break;
    const reply = await response.json();
    const result = reply.result;
    const info = result?._meta?.["io.modelcontextprotocol/serverInfo"];
    if (reply.jsonrpc === "2.0" && reply.id === id && !reply.error && !result?.isError &&
        result?.resultType === "complete" && info?.name === "agent-bus" &&
        info.version === version) return result;
    break;
  }
  process.exit(1);
}

const queries = await request(1, "tools/call", { name: "bus_queries", arguments: {} });
if (queries.structuredContent?.ledger !== incarnation) process.exit(1);
// A private preflight can pass even when opening the local home fails.
// Check the invitation actually offered to clients without joining an address.
const { tools, nextCursor } = await request(2, "tools/list", {});
if (!Array.isArray(tools) || nextCursor !== undefined ||
    tools.some(tool => tool.name === "bus_query")) process.exit(1);
const ordinary = codex === "ordinary";
for (const name of ["bus_join", "bus_takeover"]) {
  const matches = tools.filter(tool => tool.name === name);
  if (matches.length !== 1) process.exit(1);
  const schema = matches[0].inputSchema;
  const runtime = schema?.properties?.runtime;
  const thread = schema?.properties?.codexThreadId;
  if (runtime?.type !== "string" || !Array.isArray(runtime.enum) || !runtime.enum.includes("other") ||
      runtime.enum.includes("codex") !== ordinary ||
      (ordinary ? thread?.type !== "string" : thread !== undefined) ||
      (schema.required !== undefined && (!Array.isArray(schema.required) ||
        schema.required.includes("codexThreadId")))) process.exit(1);
}
' "$bus_port" "$bus_dir" "$(basename "$release")" 2>/dev/null) ||
    fail "Station did not confirm its release, enrolled ledger and requested capabilities through MCP."
}

# Only first station setup may claim an identity. Restore a lost one before updating.
if [ "$first_station" = false ] && { [ "$runtime_only" = true ] || [ -n "$release" ]; }; then
  valid_identity "$bus_dir/installation-id" ||
    fail "No valid installation-id in $bus_dir. Initialize it before a first activation, or restore this installation's own; activation creates none."
  check_target_admission
fi

# A held bind is an operator-controlled transition, not proof that a prior process exited.
# Keep the exact entry and plist observed before staging, then recheck them and launchd just
# before the replacement. The operator must exclude concurrent changes throughout.
launcher_mark() {
  if [ -L "$launcher" ]; then
    printf 'link:%s' "$(/usr/bin/readlink "$launcher")"
  elif [ -f "$launcher" ]; then
    /usr/bin/shasum -a 256 "$launcher"
  else
    return 1
  fi
}
# Read the kernel TCP table directly. lsof can report unrelated filesystem
# warnings even for a free port. Use numeric, long addresses and include all
# TCP states: the listen-queue view alone omits sockets with a zero queue limit.
held_port_state() {
  # Append a marker so a truncated final line cannot look complete after
  # command substitution strips trailing newlines. Keep the table private.
  table=$(LC_ALL=C /usr/sbin/netstat -anl -p tcp 2>&1 && printf '.') || return 1
  printf '%s\n' "$table" | LC_ALL=C /usr/bin/awk -v port="$bus_port" '
    function endpoint(s, host, p) {
      host = s
      if (!sub(/[.](\*|[1-9][0-9]*)$/, "", host)) return -1
      if (host != "*" && host !~ /^[0-9]+[.][0-9]+[.][0-9]+[.][0-9]+$/ &&
          host !~ /^[[:xdigit:]]*:[[:xdigit:].:]+(%[[:alnum:]_.-]+)?$/) return -1
      p = substr(s, length(host) + 2)
      return p == "*" ? 0 : (p + 0 <= 65535 ? p + 0 : -1)
    }
    NR == 1 && $0 == "Active Internet connections (including servers)" { next }
    NR == 2 && /^Proto +Recv-Q +Send-Q +Local Address +Foreign Address +\(state\) *$/ { next }
    NR > 3 && $0 == "." && !complete { complete = NR; next }
    NR < 3 || NF != 6 || $1 !~ /^tcp(4|6|46)$/ || $2 !~ /^[0-9]+$/ || $3 !~ /^[0-9]+$/ ||
      endpoint($4) < 0 || endpoint($5) < 0 ||
      $6 !~ /^(CLOSED|LISTEN|SYN_SENT|SYN_RCVD|ESTABLISHED|CLOSE_WAIT|FIN_WAIT_1|CLOSING|LAST_ACK|FIN_WAIT_2|TIME_WAIT)$/ {
      bad = 1; exit
    }
    $6 == "LISTEN" {
      if (!endpoint($4) || $5 != "*.*") { bad = 1; exit }
      if (endpoint($4) == port) busy = 1
    }
    END {
      if (bad || !complete || complete != NR) exit 1
      print busy ? "busy" : "clear"
    }
  '
}
held_recheck() {
  validate_launcher
  check_owned_plist
  [ "$(launcher_mark)" = "$held_launcher" ] || fail "The launcher changed during the held bind"
  [ "$(/usr/bin/shasum -a 256 "$serve_plist")" = "$held_plist" ] || fail "The serve LaunchAgent changed during the held bind"
  valid_identity "$bus_dir/installation-id" || fail "The installation identity is no longer valid"
  [ "$(/usr/bin/shasum -a 256 "$bus_dir/installation-id")" = "$held_identity" ] || fail "The installation identity changed during the held bind"

  disabled=$(LC_ALL=C /bin/launchctl print-disabled "$domain" 2>/dev/null) || fail "Cannot inspect launchd's disabled state"
  printf '%s\n' "$disabled" | /usr/bin/awk -v label="\"$prefix\"" '
    $1 == label { count++; if (NF != 3 || $2 != "=>" || $3 != "disabled") bad = 1 }
    END { exit !(count == 1 && !bad) }
  ' || fail "The exact serve job is not positively disabled"
  check_unloaded "held binding ($1)"
}
check_unloaded() {
  if printed=$(LC_ALL=C /bin/launchctl print "$domain/$prefix" 2>&1); then
    print_status=0
  else
    print_status=$?
  fi
  absent=$(printf 'Bad request.\nCould not find service "%s" in domain for user gui: %s' "$prefix" "$(id -u)")
  [ "$print_status" -eq 113 ] && [ "$printed" = "$absent" ] || fail "The exact serve job is not confirmed unloaded"

  listener_status=$(held_port_state) || listener_status=unknown
  case "$listener_status" in
    clear) ;;
    busy) fail "The serve port has a listener during $1" ;;
    *) fail "Cannot verify the TCP listener table during $1" ;;
  esac
}
first_station_recheck() {
  check_unloaded "station setup ($1)"
  # A disabled override can survive an unloaded job and a missing plist.
  disabled=$(LC_ALL=C /bin/launchctl print-disabled "$domain" 2>/dev/null) || fail "Cannot inspect launchd's disabled state"
  printf '%s\n' "$disabled" | /usr/bin/awk -v label="\"$prefix\"" '
    $1 == "disabled" && $2 == "services" && $3 == "=" && $4 == "{" { header = NR }
    $1 == "}" { finish = NR }
    $1 == label { count++; if (NF != 3 || $2 != "=>" || $3 != "enabled") bad = 1 }
    END { exit !(header && header < finish && count <= 1 && !bad) }
  ' || fail "The station label is disabled or its override is unclear. Preserve the existing hold."
  for path in "$launcher" "$serve_plist"; do
    [ ! -e "$path" ] && [ ! -L "$path" ] || fail "Station setup requires an unused path at $path"
  done
}
if [ "$bind_only" = true ] || [ "$role" = station ]; then
  case "$bus_port" in ""|0*|*[!0-9]*) fail "--bind-only or station requires a canonical TCP port" ;; esac
  [ "${#bus_port}" -le 5 ] && [ "$bus_port" -le 65535 ] || fail "--bind-only or station requires a canonical TCP port"
fi
if [ "$bind_only" = true ] || [ "$first_station" = true ]; then
  case "$prefix" in *[!A-Za-z0-9._-]*) fail "Use a label containing only letters, digits, dot, underscore or hyphen" ;; esac
fi
if [ "$first_station" = true ]; then
  first_station_recheck preflight
  if [ "$prepare_station" = true ]; then
    station_setup prepare-station
    exit 0
  fi
elif [ "$bind_only" = true ]; then
  held_launcher=$(launcher_mark) || fail "--bind-only requires an existing owned launcher"
  held_plist=$(/usr/bin/shasum -a 256 "$serve_plist") || fail "Cannot inspect the serve LaunchAgent"
  held_identity=$(/usr/bin/shasum -a 256 "$bus_dir/installation-id") || fail "Cannot inspect the installation identity"
  held_recheck preflight
fi

if [ "$runtime_only" = true ] || [ -n "$release" ]; then
  install_runtime
  if [ "$bind_only" = false ]; then
    if [ "$role" = station ]; then
      wait_for_station
    else
      wait_for "http://127.0.0.1:$bus_port" "$bus_dir/agent-bus.log"
    fi
  fi
  exit 0
fi

# Only full local installation may start the explicitly reserved first create.
[ -n "$remote" ] || allow_first_create=true
if [ -e "$bus_dir/config.json" ] || [ -L "$bus_dir/config.json" ]; then
  [ -f "$bus_dir/config.json" ] && [ ! -L "$bus_dir/config.json" ] ||
    fail "The existing config is not a real file; restore this installation before reinstalling."
  valid_identity "$bus_dir/installation-id" ||
    fail "Existing config but no valid installation-id. Restore the original identity before reinstalling."
  check_target_admission
else
  for retained in "$serve_plist" "$bus_dir/.serve-binding-v1"; do
    [ ! -e "$retained" ] && [ ! -L "$retained" ] ||
      fail "An established installation is missing its configuration. Restore it before reinstalling."
  done
  [ -z "$remote" ] || fail "--remote requires an existing remote writer. For a new station use --role station --prepare-station with a verified release."
  AGENT_BUS_DIR="$bus_dir" "$bun_bin" --no-env-file "$entry" initialize-installation \
    --fluree-url "$url" --fluree-ledger "$ledger"
fi

mkdir -p "$bus_dir" "$agents"

if [ -z "$remote" ]; then
  fluree_bin=$(command -v fluree) || {
    echo "fluree is not on PATH; install the Fluree CLI (docs/runbooks/install.md), then rerun" >&2
    exit 1
  }
  mkdir -p "$fluree_dir"
  # Durable mode needs a Fluree project for its configuration; storage lives beside it.
  [ -d "$fluree_dir/.fluree" ] || (cd "$fluree_dir" && "$fluree_bin" init >/dev/null)
  # The server trusts tokens signed by this key. The token has no subject: one naming an
  # identity would be held to identity policies, which deny writes. Each file is written
  # privately beside its final path and moved into place only once it is valid, so an
  # interrupted run is repaired by the next one, and an existing key is kept.
  key_file="$bus_dir/fluree-key.json"
  key_field() {
    "$bun_bin" -e 'const k = await Bun.file(process.argv[1]).json(); process.stdout.write(process.argv[2] === "did" ? k.did : k.privateKey.hex)' \
      "$1" "$2" 2>/dev/null
  }
  if ! key_field "$key_file" did | grep -q '^did:key:'; then
    (umask 077 && "$fluree_bin" token keygen --format json > "$key_file.tmp")
    key_field "$key_file.tmp" did | grep -q '^did:key:' || { echo "fluree token keygen failed" >&2; exit 1; }
    mv "$key_file.tmp" "$key_file"
    rm -f "$token_file"
    echo "created the Fluree signing key in $key_file"
  fi
  if ! valid_token "$token_file"; then
    key_field "$key_file" private | (umask 077 && "$fluree_bin" token create --private-key @- \
      --expires-in 520w --all --read-all --write-all > "$token_file.tmp" 2>/dev/null)
    valid_token "$token_file.tmp" || { echo "fluree token create failed" >&2; exit 1; }
    mv "$token_file.tmp" "$token_file"
    echo "created the Fluree token in $token_file"
  fi
  issuer=$(key_field "$key_file" did)
  write_agent "$prefix.fluree" "$bus_dir/fluree.log" \
    "$fluree_bin" server run \
    --config "$fluree_dir/.fluree/config.toml" \
    --storage-path "$fluree_dir/storage" \
    --listen-addr "127.0.0.1:$port" \
    --log-level warn \
    -- --cache-max-mb 512 --cors-enabled=false \
    --data-auth-mode required --data-auth-trusted-issuer "$issuer" \
    --admin-auth-mode required --admin-auth-trusted-issuer "$issuer"
  log="$bus_dir/fluree.log"
else
  (umask 077 && scp -q -o BatchMode=yes "$remote:.agent-bus/fluree-token" "$token_file.tmp")
  valid_token "$token_file.tmp" || { echo "could not copy the token from $remote" >&2; exit 1; }
  mv "$token_file.tmp" "$token_file"
  # The server listens on loopback only, so other machines reach it through SSH.
  write_agent "$prefix.tunnel" "$bus_dir/tunnel.log" \
    /usr/bin/ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
    -L "127.0.0.1:$port:127.0.0.1:$port" "$remote"
  log="$bus_dir/tunnel.log"
fi

wait_for "$url" "$log"
require_auth

if [ ! -f "$bus_dir/config.json" ]; then
  (umask 077; set -C; printf '{ "fluree": { "url": "%s", "ledger": "%s" } }\n' "$url" "$ledger" > "$bus_dir/config.json")
  echo "bus store: $ledger at $url"
fi

install_runtime
wait_for "http://127.0.0.1:$bus_port" "$bus_dir/agent-bus.log"

echo "Local MCP endpoint: http://127.0.0.1:$bus_port/mcp"
echo "Habitat-managed clients use rawr-hq for MCP registration and plugins. Do not add a second marketplace."
echo "For standalone setup or to verify a managed client, see docs/runbooks/install.md#register-the-mcp-server"
