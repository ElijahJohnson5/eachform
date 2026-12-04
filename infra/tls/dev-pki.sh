#!/bin/sh
# Local development PKI for Postgres TLS (ADR-0010). Runs in the one-shot `tls-init` compose
# service, which uses the postgres:18.7-trixie image for its OpenSSL 3.5 CLI, before Postgres
# starts. Writes to /out (infra/data/tls/postgres, gitignored, never committed):
#
#   ca.crt      the dev CA certificate; clients trust it (`sslrootcert=`)
#   server.crt  leaf for localhost, 127.0.0.1, ::1 and the compose host name `postgres`
#   server.key  its private key: root-owned, group 70 (postgres in the alpine image), mode 0640
#   algorithm   the signature algorithm the files were issued with
#
# The CA's private key only exists in a temporary directory while the leaf is issued and is then
# discarded, so nothing on disk can mint further certificates. Everything is reissued when the
# algorithm changes or the leaf expires within 30 days.
#
# POSTGRES_TLS_CERT_ALG selects the signature algorithm for the CA and the leaf:
#   ecdsa-p256  (default) classical. Needed while the management app connects: Laravel Rust's
#               sqlx uses rustls with the ring provider, which cannot verify ML-DSA
#   mldsa65     ML-DSA-65 (FIPS 204). Postgres, Node (OpenSSL 3.5) and rustls with aws-lc-rs
#               accept it; see docs/phase1/pq-tls.md for the verification matrix
set -eu

alg="${POSTGRES_TLS_CERT_ALG:-ecdsa-p256}"
out=/out

case "$alg" in
  ecdsa-p256) newkey='-newkey ec -pkeyopt ec_paramgen_curve:P-256' ;;
  mldsa44 | mldsa65 | mldsa87) newkey="-newkey $alg" ;;
  *)
    echo "dev-pki: unsupported POSTGRES_TLS_CERT_ALG=$alg (ecdsa-p256, mldsa44, mldsa65, mldsa87)" >&2
    exit 1
    ;;
esac

if [ -f "$out/server.crt" ] && [ -f "$out/server.key" ] && [ -f "$out/ca.crt" ] &&
  [ "$(cat "$out/algorithm" 2>/dev/null)" = "$alg" ] &&
  openssl x509 -in "$out/server.crt" -noout -checkend 2592000 >/dev/null; then
  echo "dev-pki: reusing $alg certificates in infra/data/tls/postgres"
  exit 0
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"

# shellcheck disable=SC2086 # $newkey is a list of options
openssl req -x509 $newkey -noenc -days 365 -keyout ca.key -out ca.crt \
  -subj '/CN=Eachform local development CA' \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null

# shellcheck disable=SC2086
openssl req -new $newkey -noenc -keyout server.key -out server.csr -subj '/CN=localhost' 2>/dev/null

cat > server.ext <<'EXT'
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, DNS:postgres, IP:127.0.0.1, IP:::1
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
EXT
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 \
  -extfile server.ext -out server.crt 2>/dev/null
openssl verify -CAfile ca.crt server.crt >/dev/null

mkdir -p "$out"
install -m 0644 ca.crt "$out/ca.crt"
install -m 0644 server.crt "$out/server.crt"
install -o 0 -g 70 -m 0640 server.key "$out/server.key"
printf '%s\n' "$alg" > "$out/algorithm"
echo "dev-pki: issued $alg CA and server certificate in infra/data/tls/postgres"
