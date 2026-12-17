#!/usr/bin/env bash
# Writes backup/bucket.env (mode 600) for copy-sets-to-bucket.sh. Run by the OWNER on the server; the two keys are typed here, hidden, and
# are never printed, put in a command line or sent anywhere. Nothing else is changed.
#   bash backup/set-bucket-key.sh <bucket-name>        (Google Cloud Storage: endpoint https://storage.googleapis.com, region auto)
set -euo pipefail
umask 077
[ $# -eq 1 ] || { echo "usage: set-bucket-key.sh <bucket-name>" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
[ -t 0 ] || { echo "run this in a terminal: the keys are typed, not piped" >&2; exit 1; }
read -r -s -p "Access key (starts with GOOG): " access; echo
read -r -s -p "Secret: " secret; echo
case "$access$secret" in *"'"* | *'"'* | *'\'* | *' '*) echo "a key has a space, quote or backslash: it was copied wrong" >&2; exit 1 ;; esac
[ -n "$access" ] && [ -n "$secret" ] || { echo "both are needed" >&2; exit 1; }
tmp=$(mktemp "$here/.bucket.env.XXXXXX")
printf "S3_COPY_ENDPOINT='https://storage.googleapis.com'\nS3_COPY_BUCKET='%s'\nS3_COPY_REGION='auto'\nS3_COPY_ACCESS_KEY='%s'\nS3_COPY_SECRET_KEY='%s'\n" "$1" "$access" "$secret" >"$tmp"
chmod 600 "$tmp"; mv "$tmp" "$here/bucket.env"
echo "saved $here/bucket.env (mode 600)"
