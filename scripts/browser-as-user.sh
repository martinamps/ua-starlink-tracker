#!/bin/sh
# Playwright starts this in place of the browser when the server runs as root
# (src/utils/checking-browser.ts names it as the executable). It gives the
# browser's own profile folder to the unprivileged user, becomes that user for
# good, and execs the browser with the arguments it was given, untouched.
#
# The flags repeat dropFlags() in checking-browser.ts; a test keeps them equal.
# Neither command it runs as root is looked up through the PATH it was handed.
set -eu

bin=${CHECKING_BROWSER_BIN:?}
setpriv=${CHECKING_BROWSER_SETPRIV:?}
uid=${CHECKING_BROWSER_UID:?}
gid=${CHECKING_BROWSER_GID:?}
unset CHECKING_BROWSER_BIN CHECKING_BROWSER_SETPRIV CHECKING_BROWSER_UID CHECKING_BROWSER_GID

for arg in "$@"; do
  case "$arg" in
    --user-data-dir=*)
      dir=${arg#--user-data-dir=}
      # Made by Playwright a moment ago, as root, mode 0700.
      if [ -d "$dir" ] && [ ! -L "$dir" ]; then command -p chown -hR "$uid:$gid" "$dir"; fi
      ;;
  esac
done

exec "$setpriv" --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- "$bin" "$@"
