#!/usr/bin/env bash
# Backup failure alert by e-mail (S-273). An executable for BACKUP_ALERT_HOOK: "$1" is one line that says what failed. Sends ONE plain-text
# message through Brevo (the account the app already uses) to the address in alert.env, and prints nothing that is secret.
#   alert-by-mail.sh "People Pulse bucket copy FAILED on host: ..."
# Settings: <deploy>/backup/alert.env (mode 600), one line:  ALERT_TO_EMAIL=person@example.org
# The Brevo key, sender address and sender name are read from <deploy>/staging.env (CIVIC_BREVO_API_KEY, CIVIC_BREVO_SENDER_EMAIL,
# CIVIC_BREVO_SENDER_NAME). Other: ALERT_BREVO_URL (default https://api.brevo.com/v3/smtp/email, for tests), STAGING_ENV_FILE, ALERT_ENV_FILE.
# Exit 0 only when Brevo accepted the message. It never sends more than one message per call and never retries.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
STAGING="${STAGING_ENV_FILE:-$here/../staging.env}"
CONF="${ALERT_ENV_FILE:-$here/alert.env}"
URL="${ALERT_BREVO_URL:-https://api.brevo.com/v3/smtp/email}"
msg="${1:-}"; [ -n "$msg" ] || { echo "usage: alert-by-mail.sh \"one line\"" >&2; exit 2; }
[ -f "$CONF" ] && [ -f "$STAGING" ] || { echo "alert: $CONF or $STAGING is missing" >&2; exit 1; }
val() { grep -m1 "^$2=" "$1" | cut -d= -f2- | tr -d '\r' | sed -e 's/^"//' -e 's/"$//'; }
to="$(val "$CONF" ALERT_TO_EMAIL)"; key="$(val "$STAGING" CIVIC_BREVO_API_KEY)"
from="$(val "$STAGING" CIVIC_BREVO_SENDER_EMAIL)"; name="$(val "$STAGING" CIVIC_BREVO_SENDER_NAME)"; name="${name:-People Pulse}"
[ -n "$to" ] && [ -n "$key" ] && [ -n "$from" ] || { echo "alert: ALERT_TO_EMAIL, CIVIC_BREVO_API_KEY or CIVIC_BREVO_SENDER_EMAIL is empty" >&2; exit 1; }
esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr '\n\r\t' '   '; }
body=$(printf '{"sender":{"name":"%s","email":"%s"},"to":[{"email":"%s"}],"subject":"%s","textContent":"%s"}' \
  "$(esc "$name")" "$(esc "$from")" "$(esc "$to")" "$(esc "ALERT: ${msg:0:90}")" "$(esc "$msg
Time (UTC): $(date -u +%Y-%m-%dT%H:%M:%SZ)
Look at /var/log/people-pulse-backup.log and the files in deploy/backup/out on the server.")")
# the key goes to curl on stdin (a config), so it never shows in the process list
code=$(printf 'header = "api-key: %s"\n' "$key" | curl -sS -m 30 -o /dev/null -w '%{http_code}' -K - -H 'content-type: application/json' -H 'accept: application/json' --data "$body" "$URL") \
  || { echo "alert: could not reach the mail service" >&2; exit 1; }
case "$code" in 2*) echo "alert: sent to the configured address (HTTP $code)";; *) echo "alert: the mail service answered HTTP $code" >&2; exit 1;; esac
