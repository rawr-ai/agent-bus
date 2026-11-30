#!/bin/sh
set -eu
umask 077

root=$(CDPATH='' cd -P -- "$(dirname -- "$0")/.." && pwd -P)
archive=mcp-openapi-2.1.0-a1ca308.tgz
parent="$root/dist/private-artifacts"
destination="$parent/$archive"
sha256=90ac182ec316eaff54b787573ca076aea5bd98e346d2f6290945f05a4c244cce

fail() {
  printf '%s\n' "$1" >&2
  exit 1
}

matches_pin() {
  digest=$(shasum -a 256 < "$1") && [ "${digest%% *}" = "$sha256" ]
}

reuse_existing() {
  [ -f "$destination" ] && matches_pin "$destination" || return 0
  printf 'Verified existing archive at dist/private-artifacts/%s\n' "$archive"
  exit 0
}

if [ "$#" -ne 0 ] && { [ "$#" -ne 2 ] || [ "$1" != --from ]; }; then
  fail 'Usage: bootstrap-private-artifact.sh [--from path]'
fi
if [ -L "$root/dist" ] || [ -L "$parent" ] || [ -L "$destination" ] ||
   { [ -e "$destination" ] && [ ! -f "$destination" ]; }; then
  fail 'Private archive requires real directories and a regular destination file.'
fi
if [ "$#" -eq 0 ]; then reuse_existing; fi

mkdir -p "$parent"
stage=$(mktemp -d "$parent/.bootstrap.XXXXXX")
trap 'rm -rf "$stage"' EXIT
staged="$stage/$archive"
if [ "$#" -eq 2 ]; then
  [ -f "$2" ] || fail 'Supply a readable regular archive with --from.'
  cat < "$2" > "$staged"
else
  unset GH_DEBUG
  GH_PROMPT_DISABLED=1 gh release download v2.1.0 --repo rawr-ai/mcp-openapi \
    --pattern mcp-openapi-2.1.0.tgz --output "$staged" >/dev/null 2>&1 ||
    fail 'Download failed. Sign in to gh with read access to rawr-ai/mcp-openapi or use --from.'
fi
matches_pin "$staged" || fail 'Archive does not match the pin; do not change the pin to fit a different archive.'
if [ "$#" -eq 2 ]; then reuse_existing; fi
chmod 0600 "$staged"
mv -f "$staged" "$parent/"
printf 'Staged verified archive at dist/private-artifacts/%s\n' "$archive"
