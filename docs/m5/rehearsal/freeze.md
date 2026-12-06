# M5′ freeze manifest (rehearsal)

Recorded 2026-12-06T02:41:04.245Z by the M5′ rehearsal (`tests/e2e/src/m5-rehearsal.e2e.ts`), before the first prompt. Nothing below may change during the run (adaptive experience plan §14; self-service plan §8). `scripts/m5.sh report` re-measures it and flags any difference.

## Source

| What                                                                               | Value                                                                     |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| commit                                                                             | `6cf19f20c4f0abe48b814e758b3414709363a28e`                                |
| branch                                                                             | `wp/m5-breadth-proof`                                                     |
| uncommitted changes in frozen paths                                                | none                                                                      |
| host (apps/reference-field-service)                                                | `sha256:9a55955cba97ae3e58695df63d0e40c96319dbac817e6f3d1c9d133265b93099` |
| engine (packages/authoring)                                                        | `sha256:eaf2bfe4e35ac956dae7a1374abdb74ac034d1147175880efab43148f80c5629` |
| sdks (packages/studio, packages/server-sdk, packages/react-sdk, packages/protocol) | `sha256:74c8bea0386584a0c7a69b75f2866680f18887f70d66afdb1bd8642eb926a317` |
| platform (protocol, crates, apps/management)                                       | `sha256:b4aca0226e8b156e42691bd71d0f9fb3b239e5de507da9e7ae5b7c8e66e2a713` |
| model-facing prompts and tools (6 files)                                           | `sha256:a89726c1c2e26d6cb5dbed06518e099bbc6eec0876a0baa3f16084a645c7a5c3` |
| reference app build (next BUILD_ID)                                                | `dLjZLQpYdhxnE7J10RobG`                                                   |
| management binary                                                                  | `sha256:57c9883a2b1544b1d54e48be4c7020b0a9588272bca84ac681576ac9f1ca1c8f` |
| runtime binary                                                                     | `sha256:55b90ca097dbea64478ddfb4c4f64ae6cd049152aa1b0c7647e113431080f30b` |
| build-worker binary                                                                | `sha256:4aa799ca8892ecc6fa8195148998ed4698a98f2f4e25dd7a9b7b17ae8bd167eb` |
| build-worker image                                                                 | `sha256:ac2d9cb0b0f95de4cbdb37057769a993743fe86220fd6aed2c24336fece866c8` |
| node                                                                               | `v26.14.0`                                                                |
| rustc                                                                              | `rustc 1.100.1 (20ddd0171 2026-11-25)`                                    |
| @eachform/server                                                                   | `0.0.0`                                                                   |
| @eachform/react                                                                    | `0.0.0`                                                                   |
| @eachform/studio                                                                   | `0.0.0`                                                                   |
| @eachform/authoring                                                                | `0.0.0`                                                                   |

## Integration

| What                                   | Value                                                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| contract                               | `sha256:bda8dd94a26f0ba094bd0392a880357e025c74a0b374f5ea1b704e4ff3f2789c`                                  |
| capability catalog                     | `sha256:641d552c7876ef144b4dab84a4ce022a578fb8b54b4d62b633234ce8ab43ff6c`                                  |
| publish policy preset                  | `recommended`                                                                                              |
| publish policy revision                | `3`                                                                                                        |
| publish policy digest                  | `sha256:a551f5638e508fefb20832ca4b5b41afb0d0cbc0212d56214d70552d40a339fe`                                  |
| actions tenants may use without review | `jobs.addInternalNote`                                                                                     |
| model                                  | `scripted: scripted`                                                                                       |
| reshape fixture                        | `job-workbench sha256:94d10964b484282063afaae7d016e95d16d7312fd52561edc6386e866b10420f (installed: false)` |

## Stack

| What                 | Value                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| reference app        | `http://localhost:45237`                                                                            |
| Console (management) | `http://127.0.0.1:45349`                                                                            |
| runtime              | `http://127.0.0.1:46163`                                                                            |
| control database     | `eachform_control_e2e_m5`                                                                           |
| app database         | `fieldservice_m5_test`                                                                              |
| environment id       | `01a24939-cdba-78ba-add6-07caaaab6091`                                                              |
| tenants              | Acme Solar Installations (`tenant-a`, Studio on), Birch Mechanical Services (`tenant-b`, Studio on) |

## Machine-readable

```json freeze
{
  "freeze": 1,
  "recordedAt": "2026-12-06T02:41:04.245Z",
  "purpose": "rehearsal",
  "git": {
    "commit": "6cf19f20c4f0abe48b814e758b3414709363a28e",
    "branch": "wp/m5-breadth-proof",
    "dirty": []
  },
  "parts": {
    "host": "sha256:9a55955cba97ae3e58695df63d0e40c96319dbac817e6f3d1c9d133265b93099",
    "engine": "sha256:eaf2bfe4e35ac956dae7a1374abdb74ac034d1147175880efab43148f80c5629",
    "sdks": "sha256:74c8bea0386584a0c7a69b75f2866680f18887f70d66afdb1bd8642eb926a317",
    "platform": "sha256:b4aca0226e8b156e42691bd71d0f9fb3b239e5de507da9e7ae5b7c8e66e2a713"
  },
  "modelFacing": "sha256:a89726c1c2e26d6cb5dbed06518e099bbc6eec0876a0baa3f16084a645c7a5c3",
  "built": {
    "reference app build (next BUILD_ID)": "dLjZLQpYdhxnE7J10RobG",
    "management binary": "sha256:57c9883a2b1544b1d54e48be4c7020b0a9588272bca84ac681576ac9f1ca1c8f",
    "runtime binary": "sha256:55b90ca097dbea64478ddfb4c4f64ae6cd049152aa1b0c7647e113431080f30b",
    "build-worker binary": "sha256:4aa799ca8892ecc6fa8195148998ed4698a98f2f4e25dd7a9b7b17ae8bd167eb",
    "build-worker image": "sha256:ac2d9cb0b0f95de4cbdb37057769a993743fe86220fd6aed2c24336fece866c8"
  },
  "versions": {
    "node": "v26.14.0",
    "rustc": "rustc 1.100.1 (20ddd0171 2026-11-25)",
    "@eachform/server": "0.0.0",
    "@eachform/react": "0.0.0",
    "@eachform/studio": "0.0.0",
    "@eachform/authoring": "0.0.0"
  },
  "contract": {
    "digest": "sha256:bda8dd94a26f0ba094bd0392a880357e025c74a0b374f5ea1b704e4ff3f2789c",
    "catalog": "sha256:641d552c7876ef144b4dab84a4ce022a578fb8b54b4d62b633234ce8ab43ff6c"
  },
  "policy": {
    "preset": "recommended",
    "revision": 3,
    "digest": "sha256:a551f5638e508fefb20832ca4b5b41afb0d0cbc0212d56214d70552d40a339fe",
    "noReviewActions": ["jobs.addInternalNote"]
  },
  "model": {
    "kind": "scripted",
    "id": "scripted"
  },
  "stack": {
    "app": "http://localhost:45237",
    "management": "http://127.0.0.1:45349",
    "runtime": "http://127.0.0.1:46163",
    "controlDatabase": "eachform_control_e2e_m5",
    "appDatabase": "fieldservice_m5_test",
    "environmentId": "01a24939-cdba-78ba-add6-07caaaab6091"
  },
  "tenants": [
    {
      "id": "tenant-a",
      "name": "Acme Solar Installations",
      "studio": true
    },
    {
      "id": "tenant-b",
      "name": "Birch Mechanical Services",
      "studio": true
    }
  ],
  "reshape": {
    "feature": "job-workbench",
    "artifact": "sha256:94d10964b484282063afaae7d016e95d16d7312fd52561edc6386e866b10420f",
    "installed": false
  }
}
```
