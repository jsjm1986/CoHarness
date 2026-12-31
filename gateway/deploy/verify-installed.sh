#!/bin/sh
# Install outside the release. Both systemd workers start with the Gateway as their working directory.
set -eu
root=$(cd .. && pwd -P)
case "${root##*/}" in
  coharness-v*) managed=yes ;;
  *) managed=no ;;
esac
for file in coharness-release.json coharness-compiler.json coharness-installation.json; do
  if [ -e "$root/$file" ] || [ -L "$root/$file" ]; then managed=yes; fi
done
if [ "$managed" = no ] && [ -z "${HGW_RELEASE_AUTHORITY+x}" ]; then exit 0; fi
: "${HGW_RELEASE_TOOLS:?missing trusted release tools}"
: "${HGW_RELEASE_AUTHORITY:?missing release authority}"
cd "$HGW_RELEASE_TOOLS"
tools=$(pwd -P)
case "$tools/" in
  "$(dirname "$root")/"*) echo 'release tools must be outside the release tree' >&2; exit 1 ;;
esac
unset NODE_OPTIONS NODE_PATH
exec /usr/local/bin/node --import tsx/esm scripts/coharness-release.ts guard "$root"
