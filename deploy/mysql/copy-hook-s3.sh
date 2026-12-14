#!/usr/bin/env bash
# Example BACKUP_COPY_HOOK for mysql/backup-run.sh (S-273): puts one encrypted dump into an S3-compatible bucket with curl 8 or later
# (--aws-sigv4; tried with 8.5, 8.18 and 8.23 against MinIO, 7.76 signs uploads wrongly) in one request, and reads the object's size back. Nothing is installed or set up by it. Choosing a destination is the owner's decision
# (cost, data residency: India). The dump is already encrypted; mysql/secrets/backup.key is never sent: keep its copy somewhere else.
#   S3_COPY_ENDPOINT    https://host[:port]; plain http is accepted for this machine only (a rehearsal)
#   S3_COPY_BUCKET      an existing bucket
#   S3_COPY_PREFIX      optional, e.g. people-pulse/
#   S3_COPY_REGION      default ap-south-1
#   S3_COPY_ACCESS_KEY, S3_COPY_SECRET_KEY    or S3_COPY_ACCESS_KEY_FILE, S3_COPY_SECRET_KEY_FILE (a mode 600 file)
# Retention, versioning and object lock belong to the destination: this copies, and never lists or deletes. Give the key only PutObject and
# GetObject on this bucket, so a taken-over server cannot remove the copies.
set -euo pipefail
die() { echo "s3 copy: $*" >&2; exit 1; }
[ $# -eq 1 ] && [ -f "$1" ] || die "usage: copy-hook-s3.sh <file>"
version=$(curl --version | sed -n '/^curl /{s/^curl \([0-9]*\)\..*/\1/p;}' | head -n 1)
[ "${version:-0}" -ge 8 ] || die "curl 8 or later is needed"
FILE=$1
secret() { # secret NAME: the variable, or the content of the file NAME_FILE names
  local name=$1 file_name="${1}_FILE"
  local value="${!name:-}" file="${!file_name:-}"
  [ -z "$value" ] || [ -z "$file" ] || die "$name and ${name}_FILE are both set: set one of them"
  if [ -n "$file" ]; then [ -r "$file" ] || die "${name}_FILE names a file that cannot be read"; value=$(tr -d '\r\n' <"$file"); fi
  [ -n "$value" ] || die "$name is not set"
  case $value in *'"'* | *'\'*) die "$name has a character that cannot be passed on" ;; esac
  printf '%s' "$value"
}
: "${S3_COPY_ENDPOINT:?s3 copy: S3_COPY_ENDPOINT is not set}" "${S3_COPY_BUCKET:?s3 copy: S3_COPY_BUCKET is not set}"
case $S3_COPY_ENDPOINT in
  https://* | http://127.0.0.1:* | http://localhost:*) ;;
  *) die "S3_COPY_ENDPOINT must use https" ;;
esac
ACCESS=$(secret S3_COPY_ACCESS_KEY)
SECRET=$(secret S3_COPY_SECRET_KEY)
URL="${S3_COPY_ENDPOINT%/}/$S3_COPY_BUCKET/${S3_COPY_PREFIX:-}$(basename "$FILE")"
# the credentials reach curl on its standard input, never on a command line that other users of the server can read
s3() { printf 'user = "%s:%s"\n' "$ACCESS" "$SECRET" | curl --config - --fail --silent --show-error --aws-sigv4 "aws:amz:${S3_COPY_REGION:-ap-south-1}:s3" --connect-timeout 20 --max-time 1800 "$@"; }

# with the hash of the file in the signed headers, the server refuses an upload that arrives damaged
HASH=$(openssl dgst -sha256 -r "$FILE" | cut -d' ' -f1)
s3 -H "x-amz-content-sha256: $HASH" --upload-file "$FILE" "$URL" >/dev/null || die "the upload failed"
EMPTY=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
want=$(wc -c <"$FILE" | tr -d ' ')
got=$(s3 --head -H "x-amz-content-sha256: $EMPTY" "$URL" | tr -d '\r' | sed -n 's/^[Cc]ontent-[Ll]ength: *//p') || die "the object cannot be read back"
[ "$got" = "$want" ] || die "the object holds ${got:-no} bytes, the file $want"
echo "s3 copy: $(basename "$FILE") ($want bytes) is in bucket $S3_COPY_BUCKET"
