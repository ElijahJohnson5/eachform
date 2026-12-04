#!/bin/sh
# Local S3-compatible object store (SeaweedFS "mini"). MinIO no longer publishes images,
# so SeaweedFS stands in as the "MinIO or equivalent" from spec §3. Dev credentials only.
set -eu

cat > /tmp/s3.json <<JSON
{
  "identities": [
    {
      "name": "eachform",
      "credentials": [{ "accessKey": "${S3_ACCESS_KEY_ID}", "secretKey": "${S3_SECRET_ACCESS_KEY}" }],
      "actions": ["Admin", "Read", "Write", "List", "Tagging"]
    }
  ]
}
JSON

exec weed mini -dir=/data -s3.config=/tmp/s3.json -bucket="${S3_BUCKET}" -admin.ui=false
