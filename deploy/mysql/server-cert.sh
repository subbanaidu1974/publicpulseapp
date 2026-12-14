#!/usr/bin/env bash
# Signs a server certificate for one or more host names with the database authority that mysql/setup.sh made (S-272): for a second database
# server (audit or identity on its own instance, a replica) or before the certificate expires. Run from anywhere:
#   bash mysql/server-cert.sh <output-folder> <host> [<host> ...]
# The folder gets server.pem, server.key and a copy of ca.pem, readable by the MySQL container. Nothing is installed or restarted.
# CA_PEM and CA_KEY name another authority (mysql/rotate-ca.sh).
set -euo pipefail
here=$(dirname "$0") # left relative: the Windows openssl of Git Bash does not know every absolute Unix path
[ $# -ge 2 ] || { echo "usage: server-cert.sh <output-folder> <host> [<host> ...]" >&2; exit 1; }
out=$1; shift
san=""
for h in "$@"; do
  [[ $h =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || { echo "not a host name: $h" >&2; exit 1; }
  san="$san${san:+,}DNS:$h"
done
ca_pem=${CA_PEM:-$here/secrets/certs/ca.pem}
ca_key=${CA_KEY:-$here/secrets/ca/ca.key}
[ -r "$ca_pem" ] && [ -r "$ca_key" ] || { echo "the authority ($ca_pem, $ca_key) cannot be read: run mysql/setup.sh first" >&2; exit 1; }
export MSYS2_ARG_CONV_EXCL='/CN=' # Git Bash on Windows would turn the subject into a path
umask 077
mkdir -p "$out"
chmod 755 "$out" # the MySQL container's user (999) must get into the folder; the umask above is for the files made on the way
work=$(mktemp -d "$out/.cert.XXXXXX")
trap 'rm -rf "$work"' EXIT
openssl req -newkey rsa:2048 -nodes -keyout "$work/server.key" -out "$work/server.csr" -subj "/CN=$1" 2>/dev/null
printf 'subjectAltName=%s\n' "$san" >"$work/san.ext"
openssl x509 -req -in "$work/server.csr" -CA "$ca_pem" -CAkey "$ca_key" -set_serial "0x$(openssl rand -hex 16)" -out "$work/server.pem" -days 825 -extfile "$work/san.ext" 2>/dev/null
openssl verify -CAfile "$ca_pem" "$work/server.pem" >/dev/null
# written into an existing file, its owner and mode stay (the container's user must be able to read the key)
for f in server.pem server.key; do
  [ -e "$out/$f" ] || { : >"$out/$f"; chmod 644 "$out/$f"; }
  cat "$work/$f" >"$out/$f"
done
[ "$ca_pem" -ef "$out/ca.pem" ] || { cat "$ca_pem" >"$out/ca.pem"; chmod 644 "$out/ca.pem"; }
[ "$(id -u)" != 0 ] || { chown 999:999 "$out/server.key"; chmod 600 "$out/server.key"; }
echo "certificate for $san in $out"
