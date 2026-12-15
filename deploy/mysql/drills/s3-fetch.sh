#!/usr/bin/env bash
# Fetches every object of the bucket (below S3_COPY_PREFIX) that copy-hook-s3.sh put there, into an empty folder: the "restore from the copy"
# half of a drill (S-273). Read-only on the bucket: it lists and downloads, never deletes. Same settings as copy-hook-s3.sh:
#   S3_COPY_ENDPOINT, S3_COPY_BUCKET, S3_COPY_PREFIX (optional), S3_COPY_REGION, S3_COPY_ACCESS_KEY[_FILE], S3_COPY_SECRET_KEY[_FILE]
#   bash mysql/drills/s3-fetch.sh <empty folder>
# Needs curl 8 or later. Plain http is accepted for this machine only. A listing longer than 1000 objects is refused (not paged here).
set -euo pipefail
die() { echo "s3 fetch: $*" >&2; exit 1; }
[ $# -eq 1 ] || die "usage: s3-fetch.sh <empty folder>"
DEST=$1
mkdir -p "$DEST"
[ -z "$(ls -A "$DEST")" ] || die "$DEST is not empty"
version=$(curl --version | sed -n '/^curl /{s/^curl \([0-9]*\)\..*/\1/p;}' | head -n 1)
[ "${version:-0}" -ge 8 ] || die "curl 8 or later is needed"
secret() {
  local name=$1 file_name="${1}_FILE"
  local value="${!name:-}" file="${!file_name:-}"
  if [ -n "$file" ]; then [ -r "$file" ] || die "${name}_FILE names a file that cannot be read"; value=$(tr -d '\r\n' <"$file"); fi
  [ -n "$value" ] || die "$name is not set"
  printf '%s' "$value"
}
: "${S3_COPY_ENDPOINT:?s3 fetch: S3_COPY_ENDPOINT is not set}" "${S3_COPY_BUCKET:?s3 fetch: S3_COPY_BUCKET is not set}"
case $S3_COPY_ENDPOINT in
  https://* | http://127.0.0.1:* | http://localhost:*) ;;
  *) die "S3_COPY_ENDPOINT must use https" ;;
esac
ACCESS=$(secret S3_COPY_ACCESS_KEY)
SECRET=$(secret S3_COPY_SECRET_KEY)
PREFIX=${S3_COPY_PREFIX:-}
BASE="${S3_COPY_ENDPOINT%/}/$S3_COPY_BUCKET"
EMPTY=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
s3() { printf 'user = "%s:%s"\n' "$ACCESS" "$SECRET" | curl --config - --fail --silent --show-error --aws-sigv4 "aws:amz:${S3_COPY_REGION:-ap-south-1}:s3" --connect-timeout 20 --max-time 1800 -H "x-amz-content-sha256: $EMPTY" "$@"; }
listing=$(s3 --get --data-urlencode "list-type=2" --data-urlencode "prefix=$PREFIX" "$BASE") || die "the bucket cannot be listed"
keys=$(printf '%s' "$listing" | grep -o '<Key>[^<]*</Key>' | sed 's#<Key>##; s#</Key>##' || true)
[ -n "$keys" ] || die "the bucket holds nothing below '$PREFIX'"
[ "$(printf '%s\n' "$keys" | wc -l)" -lt 1000 ] || die "more than 999 objects: not paged by this script"
n=0
while IFS= read -r key; do
  name=${key#"$PREFIX"}
  [[ $name =~ ^[A-Za-z0-9._-]+$ ]] || die "unexpected object name $key"
  s3 --output "$DEST/$name" "$BASE/$key"
  n=$((n + 1))
done <<<"$keys"
echo "s3 fetch: $n files from bucket $S3_COPY_BUCKET into $DEST"
