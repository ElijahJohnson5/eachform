#!/usr/bin/env bash
# Dev signing keys for managed mode (`mise run keys:dev`): a root, an online key certified by it
# for artifacts, snapshots and indexes, and the trust root, in target/dev-keys/ (gitignored).
# Idempotent: existing keys are kept; the certificate is renewed when it no longer verifies
# (expired, or the root changed). Never prints a private key. Dev only: production roots are
# generated offline and online keys belong in a KMS or HSM.
set -euo pipefail

dir="${EACHFORM_DEV_KEYS_DIR:-target/dev-keys}"
mkdir -p "$dir"
chmod 700 "$dir"
cargo build -q -p eachform-keytool --locked
keytool="${CARGO_TARGET_DIR:-target}/debug/eachform-keytool"

if [[ ! -f "$dir/root.key.json" ]]; then
  rm -f "$dir/root.pub.json" "$dir/trust-root.json" "$dir/online.cert.json"
  "$keytool" gen-root --key-id dev-root --out "$dir/root.key.json" --public "$dir/root.pub.json"
fi
if [[ ! -f "$dir/online.key.json" ]]; then
  rm -f "$dir/online.pub.json" "$dir/online.cert.json"
  "$keytool" gen-key --key-id dev-online --out "$dir/online.key.json" --public "$dir/online.pub.json"
fi
if [[ ! -f "$dir/trust-root.json" ]]; then
  "$keytool" trust-root --root "$dir/root.pub.json" --out "$dir/trust-root.json"
fi
if [[ -f "$dir/online.cert.json" ]] &&
  ! "$keytool" verify --trust "$dir/trust-root.json" --type key-certificate "$dir/online.cert.json" >/dev/null 2>&1; then
  echo "dev-keys: renewing $dir/online.cert.json (it no longer verifies)"
  rm -f "$dir/online.cert.json"
fi
if [[ ! -f "$dir/online.cert.json" ]]; then
  "$keytool" certify --root "$dir/root.key.json" --key "$dir/online.pub.json" \
    --purposes artifact,snapshot,index --days 90 --out "$dir/online.cert.json"
fi
echo "dev-keys: $dir/{root,online}.key.json (0600), online.cert.json, trust-root.json"
