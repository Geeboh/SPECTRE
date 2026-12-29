#!/usr/bin/env bash
set -euo pipefail

NODE_VERSION=v26.15.0
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) NODE_ARCH=x64; NODE_SHA256=8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6 ;;
  Linux:aarch64|Linux:arm64) NODE_ARCH=arm64; NODE_SHA256=9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af ;;
  *) printf 'SPECTRE requires Linux x64 or arm64 for its managed Node runtime.\n' >&2; exit 2 ;;
esac

node_is_usable() {
  local node_path version major
  node_path=$(command -v node 2>/dev/null || true)
  [[ -n "$node_path" && -x "$node_path" ]] || return 1
  version=$("$node_path" --version 2>/dev/null) || return 1
  [[ "$version" =~ ^v([0-9]+)\. ]] || return 1
  major=${BASH_REMATCH[1]}
  (( major >= 24 )) || return 1
  command -v npm >/dev/null 2>&1 || return 1
  npm --version >/dev/null 2>&1 || return 1
  printf '%s\n' "$node_path"
}

if node_path=$(node_is_usable); then
  printf '%s\n' "$node_path"
  exit 0
fi

for tool in curl sha256sum tar; do
  command -v "$tool" >/dev/null 2>&1 || { printf 'SPECTRE cannot provision Node because %s is unavailable.\n' "$tool" >&2; exit 2; }
done

if [[ -n "${XDG_DATA_HOME:-}" ]]; then
  [[ "$XDG_DATA_HOME" = /* ]] || { printf 'XDG_DATA_HOME must be absolute.\n' >&2; exit 2; }
  data_home=$XDG_DATA_HOME
else
  data_home=${HOME:?HOME is required}/.local/share
fi
spectre_root=$data_home/spectre
runtime_parent=$spectre_root/runtimes
runtime_root=$runtime_parent/node-${NODE_VERSION}-${NODE_ARCH}
for path in "$spectre_root" "$runtime_parent"; do
  [[ ! -L "$path" ]] || { printf 'Refusing symlinked SPECTRE runtime path: %s\n' "$path" >&2; exit 2; }
done
mkdir -p "$runtime_parent"
lock=$runtime_parent/.node-bootstrap-lock
if ! mkdir "$lock" 2>/dev/null; then
  printf 'Another SPECTRE Node runtime installation is active, or its lock needs recovery: %s\n' "$lock" >&2
  exit 2
fi
stage=$(mktemp -d "$runtime_parent/.node-stage.XXXXXX")
cache_tmp=""
cleanup() { [[ -z "$cache_tmp" ]] || rm -f -- "$cache_tmp"; rm -rf "$stage"; rmdir "$lock" 2>/dev/null || true; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' HUP TERM

check_runtime() {
  local root=$1 node_version
  node_version=$("$root/bin/node" --version 2>/dev/null) || return 1
  [[ "$node_version" == "$NODE_VERSION" && -x "$root/bin/npm" ]] || return 1
  PATH="$root/bin:$PATH" "$root/bin/npm" --version >/dev/null 2>&1
}

if [[ -e "$runtime_root" || -L "$runtime_root" ]]; then
  [[ -d "$runtime_root" && ! -L "$runtime_root" && -f "$runtime_root/.spectre-node-runtime" ]] || { printf 'Refusing unowned or invalid runtime path: %s\n' "$runtime_root" >&2; exit 2; }
  grep -Fxq "name=omp-spectre" "$runtime_root/.spectre-node-runtime" && grep -Fxq "version=$NODE_VERSION" "$runtime_root/.spectre-node-runtime" && grep -Fxq "architecture=$NODE_ARCH" "$runtime_root/.spectre-node-runtime" && grep -Fxq "sha256=$NODE_SHA256" "$runtime_root/.spectre-node-runtime" || { printf 'Refusing runtime with a mismatched ownership marker: %s\n' "$runtime_root" >&2; exit 2; }
  check_runtime "$runtime_root" || { printf 'Managed Node runtime failed its health check: %s\n' "$runtime_root" >&2; exit 2; }
  printf '%s\n' "$runtime_root/bin/node"
  exit 0
fi

# STD-REUSE-01: the pinned archive is immutable, not tied to the runtime
# installation generation. Share Embercache's existing CAS layout; use no extra
# service or Python dependency. Invalid retained content is never overwritten.
archive=node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz
store=${EMBERCACHE_RESOURCE_ROOT:-${XDG_CACHE_HOME:-$HOME/.cache}/embercache/resources}
bucket=$store/objects/${NODE_SHA256:0:2}
cached=$bucket/$NODE_SHA256
archive_path=$stage/$archive
cache_ok=0
if [[ "$store" = /* ]] && command -v stat >/dev/null && command -v ln >/dev/null && command -v chmod >/dev/null; then
  if (umask 077; mkdir -p "$bucket") &&
     [[ "$(cd -P -- "$bucket" && pwd -P)" == "$bucket" ]] &&
     [[ -O "$store" && -O "$store/objects" && -O "$bucket" && ! -L "$store" && ! -L "$store/objects" && ! -L "$bucket" ]] &&
     [[ "$(stat -c '%a' "$store")" == 700 && "$(stat -c '%a' "$store/objects")" == 700 && "$(stat -c '%a' "$bucket")" == 700 ]]; then
    cache_ok=1
  fi
fi
verified_archive() {
  [[ -f "$1" && ! -L "$1" ]] && printf '%s  %s\n' "$NODE_SHA256" "$1" | sha256sum --check --status
}
if (( cache_ok )) && verified_archive "$cached"; then
  archive_path=$cached
  printf 'STD-REUSE-01: verified retained Node archive; no download.\n' >&2
else
  if (( cache_ok )) && [[ ! -e "$cached" && ! -L "$cached" ]]; then
    cache_tmp=$(mktemp "$bucket/.incoming.XXXXXX")
    archive_path=$cache_tmp
  fi
  curl --fail --location --silent --show-error --max-time 180 --proto '=https' --tlsv1.2 "https://nodejs.org/dist/${NODE_VERSION}/${archive}" -o "$archive_path"
  verified_archive "$archive_path" || { printf 'Node runtime checksum mismatch for %s.\n' "$archive" >&2; exit 2; }
  if [[ -n "$cache_tmp" ]]; then
    chmod 400 "$cache_tmp"
    # Atomic no-clobber publishing. A concurrent producer may win; each can
    # still use its independently verified bytes without changing the winner.
    if ln "$cache_tmp" "$cached" 2>/dev/null; then
      archive_path=$cached
      printf 'STD-REUSE-01: retained pinned Node archive.\n' >&2
    elif verified_archive "$cached"; then
      archive_path=$cached
    else
      printf 'Retained cache entry was not replaced; using private verified archive.\n' >&2
    fi
  fi
fi
mkdir "$stage/extracted"
tar -xJf "$archive_path" -C "$stage/extracted" --strip-components=1 --no-same-owner --no-same-permissions
check_runtime "$stage/extracted" || { printf 'Downloaded Node runtime failed its health check.\n' >&2; exit 2; }
printf 'name=omp-spectre\nversion=%s\narchitecture=%s\nsha256=%s\n' "$NODE_VERSION" "$NODE_ARCH" "$NODE_SHA256" > "$stage/extracted/.spectre-node-runtime"
mv "$stage/extracted" "$runtime_root"
printf '%s\n' "$runtime_root/bin/node"

