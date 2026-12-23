#!/usr/bin/env bash
set -euo pipefail
umask 077

REPOSITORY=Geeboh/SPECTRE
RELEASE_TAG='@@SPECTRE_RELEASE_TAG@@'
MODE=plugin
CHANNEL_SET=0
CHANNEL=stable
usage() {
  cat <<'HELP'
Usage: ./bootstrap-spectre.sh [--plugin|--standalone] [--channel stable|prerelease]

This release-tag-bound bootstrap downloads and verifies its matching archive. No root access is used.
HELP
}
die() { printf 'SPECTRE bootstrap: %s\n' "$1" >&2; exit 2; }
while (($#)); do
  case "$1" in
    --plugin) MODE=plugin; shift;;
    --standalone) MODE=standalone; shift;;
    --channel) CHANNEL="${2:?missing channel}"; CHANNEL_SET=1; shift 2;;
    -h|--help) usage; exit 0;;
    *) die "unknown option: $1";;
  esac
done
[[ "$CHANNEL" == stable || "$CHANNEL" == prerelease ]] || die '--channel must be stable or prerelease'
[[ "$RELEASE_TAG" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$ ]] || die 'bootstrap release tag was not rendered from package version'
VERSION=${RELEASE_TAG#v}
if [[ "$VERSION" == *-* ]]; then DEFAULT_CHANNEL=prerelease; else DEFAULT_CHANNEL=stable; fi
if (( ! CHANNEL_SET )); then
  CHANNEL=$DEFAULT_CHANNEL
elif [[ "$CHANNEL" != "$DEFAULT_CHANNEL" ]]; then
  die 'bootstrap channel must match its release tag'
fi
for tool in curl sha256sum tar awk wc mktemp mkdir rm uname; do
  command -v "$tool" >/dev/null 2>&1 || die "required utility unavailable: $tool"
done
case "$(uname -s):$(uname -m)" in
  Linux:x86_64) ;;
  *) die 'SPECTRE bootstrap currently supports Linux x86-64 only';;
esac
fetch_github_asset() {
  local url="$1" destination="$2" timeout="$3" effective
  effective=$(curl --fail --location --max-redirs 5 --silent --show-error --max-time "$timeout" \
    --proto '=https' --proto-redir '=https' --write-out '%{url_effective}' "$url" -o "$destination") || return 1
  case "$effective" in
    https://github.com/*|https://release-assets.githubusercontent.com/*|https://objects.githubusercontent.com/*) ;;
    *) rm -f -- "$destination"; die 'GitHub asset redirected outside the trusted HTTPS host list';;
  esac
}
stage=$(mktemp -d "${TMPDIR:-/tmp}/spectre-bootstrap.XXXXXX") || die 'cannot create a private temporary directory'
cleanup() { rm -rf -- "$stage"; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
archive_name="spectre-${VERSION}-linux-x64.tar.gz"
release_base="https://github.com/$REPOSITORY/releases/download/$RELEASE_TAG"
archive_url="$release_base/$archive_name"
checksum_url="$archive_url.sha256"
archive="$stage/$archive_name"
checksum="$stage/$archive_name.sha256"
fetch_github_asset "$checksum_url" "$checksum" 20 || die 'release checksum sidecar download failed'
[[ $(wc -c < "$checksum") -le 4096 ]] || die 'release checksum sidecar exceeds its size limit'
sidecar_sha=$(awk -v expected="$archive_name" '
  { if (NR != 1 || NF != 2 || length($1) != 64 || $1 ~ /[^a-f0-9]/ || $2 != expected) invalid=1; digest=$1 }
  END { if (NR != 1 || invalid) exit 1; print digest }
' "$checksum") || die 'checksum sidecar must contain exactly one valid entry for the expected archive'
fetch_github_asset "$archive_url" "$archive" 180 || die 'release archive download failed'
archive_size=$(wc -c < "$archive")
[[ "$archive_size" =~ ^[[:space:]]*[0-9]+$ && "$archive_size" -le 134217728 ]] || die 'release archive exceeds its compressed-size limit'
(cd "$stage" && sha256sum --check --status "$archive_name.sha256") || die 'release archive checksum verification failed'
expected_root="spectre-$VERSION"
tar --list --verbose --gzip --file "$archive" --numeric-owner --quoting-style=escape | awk -v expected="$expected_root" '
  BEGIN { entries=0; expanded=0; root=0 }
  {
    if (substr($1,1,1) != "-" && substr($1,1,1) != "d") exit 1
    if (NF != 6 || $1 !~ /^[-d][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-][rwx-]$/) exit 1
    path=$6; sub(/\/$/, "", path)
    if (path ~ /^\// || path ~ /\\/ || path ~ /[^[:print:]]/) exit 1
    n=split(path, part, "/")
    if (part[1] != expected) exit 1
    for (i=1; i<=n; i++) if (part[i] == "" || part[i] == "." || part[i] == "..") exit 1
    if (substr($1,1,1) == "d" && n == 1) root=1
    expanded += $3; entries++
    if (entries > 10000 || expanded > 536870912) exit 1
  }
  END { if (!root || !entries) exit 1 }
' || die 'release archive paths, entry types, or expanded size are unsafe'
extract="$stage/extracted"
mkdir "$extract"
tar --extract --gzip --file "$archive" --directory "$extract" --no-same-owner --no-same-permissions || die 'release archive extraction failed'
source="$extract/$expected_root"
[[ -d "$source" && ! -L "$source" && -x "$source/install.sh" ]] || die 'verified release lacks an executable installer'
install_args=(--plugin --channel "$CHANNEL")
if [[ "$MODE" == standalone ]]; then install_args=(--standalone --channel "$CHANNEL"); fi
"$source/install.sh" "${install_args[@]}"
