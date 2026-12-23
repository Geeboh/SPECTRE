#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MODE=plugin; PROJECT=""; DIAG_PROJECT=""; FORCE=0; LEGACY_PATH=""; STANDALONE=0; CHANNEL=""
while (($#)); do
 case "$1" in
   --plugin) MODE=plugin; STANDALONE=0; shift;;
   --standalone) MODE=plugin; STANDALONE=1; shift;;
   --diagnose) MODE=diagnose; shift;;
   --channel) CHANNEL="${2:?missing update channel}"; shift 2;;
   --project) DIAG_PROJECT="${2:?missing project directory}"; shift 2;;
   --global-skill) MODE=global; shift;;
   --project-skill) MODE=project; PROJECT="${2:?missing project directory}"; shift 2;;
   --force) FORCE=1; shift;;
   --authorize-legacy-path) LEGACY_PATH="${2:?missing legacy installation path}"; shift 2;;
   -h|--help) echo 'Usage: ./install.sh [--plugin|--standalone] [--channel stable|prerelease] [--authorize-legacy-path PATH] | --diagnose [--project DIR] | --global-skill | --project-skill DIR [--force]'; exit 0;;
   *) echo "Unknown argument: $1" >&2; exit 2;;
 esac
done
if [[ -n "$CHANNEL" && "$MODE" != plugin ]]; then
 echo '--channel is only valid with --plugin or --standalone' >&2
 exit 2
fi
if [[ -n "$CHANNEL" && "$CHANNEL" != stable && "$CHANNEL" != prerelease ]]; then
 echo '--channel must be stable or prerelease' >&2
 exit 2
fi
if (( STANDALONE )) && [[ -n "$LEGACY_PATH" ]]; then
 echo '--authorize-legacy-path is unavailable in standalone mode' >&2
 exit 2
fi
if (( STANDALONE )) && [[ "$MODE" != plugin ]]; then
 echo '--standalone is only valid with the plugin installer' >&2
 exit 2
fi
if [[ -n "$LEGACY_PATH" && "$MODE" != plugin ]]; then
 echo '--authorize-legacy-path is only valid with --plugin' >&2
 exit 2
fi
if [[ "$MODE" == diagnose ]]; then
 if [[ -n "$DIAG_PROJECT" ]]; then node "$HERE/scripts/diagnose-install.mjs" --project "$DIAG_PROJECT"; else node "$HERE/scripts/diagnose-install.mjs"; fi
 exit $?
fi
if [[ "$MODE" == plugin ]]; then
 NODE_BIN="$("$HERE/scripts/spectre-node-bootstrap.sh")"
 export PATH="$(dirname "$NODE_BIN"):$PATH"
 install_args=(install --source "$HERE")
 if [[ -n "$CHANNEL" ]]; then install_args+=(--channel "$CHANNEL"); fi
 if [[ -n "$LEGACY_PATH" ]]; then install_args+=(--authorize-legacy-path "$LEGACY_PATH"); fi
 if (( STANDALONE )); then
  SPECTRE_STANDALONE_INSTALL=1 "$NODE_BIN" "$HERE/bin/spectre.mjs" "${install_args[@]}"
 else
  "$NODE_BIN" "$HERE/bin/spectre.mjs" "${install_args[@]}"
 fi
 echo "--- Installation inventory (read-only) ---"
 "$NODE_BIN" "$HERE/scripts/diagnose-install.mjs" || true
 if (( STANDALONE )); then
  echo 'SPECTRE is installed in standalone mode. OMP plugin commands and tools are unavailable.'
 elif command -v omp >/dev/null; then
  echo 'IMPORTANT: Quit running OMP instances and START A NEW OMP PROCESS to load the new extension.'
  echo 'In new OMP: /spectre version (must say SPECTRE v3.0.0-rc.4); then /spectre doctor.'
 else
  echo 'SPECTRE is installed in standalone mode. OMP plugin commands and tools are unavailable.'
 fi
 exit 0
fi
if [[ "$MODE" == global ]]; then dest="$HOME/.omp/agent/skills/spectre"; else
 [[ -d "$PROJECT" ]] || { echo 'Project directory missing' >&2; exit 2; }
 dest="$(cd "$PROJECT" && pwd)/.omp/skills/spectre"
fi
if [[ -e "$dest" ]]; then
 if (( ! FORCE )); then echo "Already exists: $dest (use --force)" >&2; exit 1; fi
 mv "$dest" "${dest}.bak.$(date +%s)"
fi
mkdir -p "$(dirname "$dest")"
cp -a "$HERE/skills/spectre" "$dest"
echo "Installed standalone skill: $dest (plugin commands/tools unavailable in standalone mode)"
