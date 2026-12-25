#!/bin/sh
# One verified database backup a day, for the `backup` service in
# docker-compose.backups.yml. `backup.sh once` makes one now and exits.
#
# It asks every few minutes whether today's backup exists rather than running
# at a set hour, so a computer that was off catches up when it starts.
# A backup counts only once the whole file has been read back; older ones are
# removed only after that, and the newest BACKUP_KEEP always stay.
set -u
umask 077

DIR=${BACKUP_DIR:-/backups}
STATUS_DIR=${BACKUP_STATUS_DIR:-/backup-status}
KEEP=${BACKUP_KEEP:-14}
CHECK_SECONDS=${BACKUP_CHECK_SECONDS:-300}
RETRY_SECONDS=${BACKUP_RETRY_SECONDS:-3600}
PREFIX=agentsdr_daily_

case $KEEP in ''|*[!0-9]*|0) echo "BACKUP_KEEP must be a whole number above 0" >&2; exit 2;; esac

log() { echo "[backup] $(date '+%Y-%m-%d %H:%M:%S') $*"; }

# What the app reads (src/lib/backups/status.ts). No paths and no error text:
# those stay in this container's log. A failure keeps the last success.
write_status() { # problem ("" when it worked)
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  success=null
  if [ -z "$1" ]; then
    success="\"$now\""
  else
    earlier=$(sed -n 's/.*"lastSuccessAt":"\([0-9TZ:-]*\)".*/\1/p' "$STATUS_DIR/status.json" 2>/dev/null)
    [ -n "$earlier" ] && success="\"$earlier\""
  fi
  problem=null
  [ -n "$1" ] && problem="\"$1\""
  if printf '{"version":1,"lastAttemptAt":"%s","lastSuccessAt":%s,"problem":%s}\n' "$now" "$success" "$problem" > "$STATUS_DIR/status.tmp" \
    && chmod 644 "$STATUS_DIR/status.tmp" && mv "$STATUS_DIR/status.tmp" "$STATUS_DIR/status.json"; then return 0; fi
  log "could not write the status file"
}

fail() { # problem, message
  rm -f "$DIR/$PREFIX"*.partial 2>/dev/null
  log "FAILED: $2"
  write_status "$1"
  return 1
}

have_today() {
  for file in "$DIR/$PREFIX$(date +%Y%m%d)"_*.dump; do [ -s "$file" ] && return 0; done
  return 1
}

remove_old() {
  # Names sort by date, so this keeps the newest whatever their age: a month
  # with the computer off must not empty the folder.
  ls -1 "$DIR" | grep -E "^${PREFIX}[0-9]{8}_[0-9]{6}\.dump$" | sort -r | tail -n +$((KEEP + 1)) | while read -r old; do
    rm -f "$DIR/$old" && log "removed old backup $old"
  done
}

backup() {
  rm -f "$DIR/$PREFIX"*.partial 2>/dev/null
  # The database may still be starting after a reboot.
  tries=0
  until pg_isready -q; do
    tries=$((tries + 1))
    [ "$tries" -ge "${BACKUP_WAIT_TRIES:-24}" ] && { fail database "the database does not answer"; return 1; }
    sleep 5
  done
  name="$PREFIX$(date +%Y%m%d_%H%M%S).dump"
  partial="$DIR/$name.partial"
  # Not `: >`: a failed redirection on a special builtin ends the whole script.
  touch "$partial" 2>/dev/null || { fail folder "cannot write to the backup folder"; return 1; }
  pg_dump --format=custom --no-password --file "$partial" || { fail dump "pg_dump stopped with an error"; return 1; }
  # Reads every row back; `--list` would only read the table of contents.
  pg_restore --file=/dev/null "$partial" || { fail check "the backup file could not be read back"; return 1; }
  mv "$partial" "$DIR/$name" || { fail folder "cannot write to the backup folder"; return 1; }
  log "saved $name ($(wc -c < "$DIR/$name" | tr -d ' ') bytes), read back in full"
  remove_old
  write_status ""
}

if [ "${1:-}" = once ]; then backup; exit $?; fi

log "one backup a day, the newest $KEEP kept, days in ${TZ:-UTC}"
while :; do
  if have_today; then
    [ -e "$STATUS_DIR/status.json" ] || write_status ""
    sleep "$CHECK_SECONDS"
  elif backup; then sleep "$CHECK_SECONDS"
  else log "trying again in $RETRY_SECONDS seconds"; sleep "$RETRY_SECONDS"; fi
done
