#!/bin/sh
# Runs the app as PUID:PGID (Unraid default 99:100 = nobody:users) so files in appdata have sane ownership.
set -e
PUID="${PUID:-99}"
PGID="${PGID:-100}"
mkdir -p "${DATA_DIR:-/data}/uploads"
[ -z "$BACKUP_DIR" ] || mkdir -p "$BACKUP_DIR" || echo "warning: could not create $BACKUP_DIR"

if [ "$(id -u)" = "0" ] && [ "$PUID" != "0" ]; then
  chown -R "$PUID:$PGID" "${DATA_DIR:-/data}" 2>/dev/null || echo "warning: could not chown ${DATA_DIR:-/data}"
  [ -z "$BACKUP_DIR" ] || chown "$PUID:$PGID" "$BACKUP_DIR" 2>/dev/null || echo "warning: could not chown $BACKUP_DIR"
  exec su-exec "$PUID:$PGID" "$@"
fi
exec "$@"
