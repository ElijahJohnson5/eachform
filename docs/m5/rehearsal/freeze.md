# M5′ freeze manifest (rehearsal)

Recorded 2026-12-06T04:07:01.500Z by the M5′ rehearsal (`tests/e2e/src/m5-rehearsal.e2e.ts`), before the first prompt. Nothing below may change during the run (adaptive experience plan §14; self-service plan §8). `scripts/m5.sh report` re-measures it and flags any difference.

## Source

| What                                                                               | Value                                                                     |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| commit                                                                             | `fac860c8e6ffaed074fc649d65d4f82e2f118116`                                |
| branch                                                                             | `wp/m5-polish`                                                            |
| uncommitted changes in frozen paths                                                | none                                                                      |
| host (apps/reference-field-service)                                                | `sha256:b48dd6549c1d0b919c93259c8aa40c567267a169dcb93d95428a3886f0185738` |
| engine (packages/authoring)                                                        | `sha256:d5402c3d2d0b8c7e56ae3a4cd011c149f47ceffc08bede70a83f1ca076ab2ecf` |
| sdks (packages/studio, packages/server-sdk, packages/react-sdk, packages/protocol) | `sha256:0ce7d42df45d531ddda1e443c28c9ecdecce6983adca51602f1560e2b28481c8` |
| platform (protocol, crates, apps/management)                                       | `sha256:dc0e23952f945d1956f657c5c42deaddf94263ca683356a54227b1089cb92853` |
| model-facing prompts and tools (6 files)                                           | `sha256:2a27fb99531019c2bf1776331cd54339bb81c4273051da1ef8b50e5256e3b04d` |
| reference app build (next BUILD_ID)                                                | `1DlYJNv8j9HdNHdyiaPY-`                                                   |
| management binary                                                                  | `sha256:178645820f56b6c62d5a4302f8e91d6ddf5001d3a8414be8a9930dd1d5e0ccea` |
| runtime binary                                                                     | `sha256:96c39cc3e9fd8132c439a0dce7cb53f1502b63cd3080575d578363f1668e0463` |
| build-worker binary                                                                | `sha256:b3b28a9ae935abfdf4a4b9e2ac78f815017bb23d8f7d278532aa8a7db5c995f8` |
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
| reshape fixture                        | `job-workbench sha256:a54e2384e927d238e6558e7e49113b46ef47a4b53b3588e66254bf2244038d5a (installed: false)` |

## Stack

| What                 | Value                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| reference app        | `http://localhost:44675`                                                                            |
| Console (management) | `http://127.0.0.1:45485`                                                                            |
| runtime              | `http://127.0.0.1:45061`                                                                            |
| control database     | `eachform_control_e2e_m5`                                                                           |
| app database         | `fieldservice_m5p_test`                                                                             |
| environment id       | `01a24988-8098-78c7-8207-046c6f72bf17`                                                              |
| tenants              | Acme Solar Installations (`tenant-a`, Studio on), Birch Mechanical Services (`tenant-b`, Studio on) |

## Machine-readable

```json freeze
{
  "freeze": 1,
  "recordedAt": "2026-12-06T04:07:01.500Z",
  "purpose": "rehearsal",
  "git": {
    "commit": "fac860c8e6ffaed074fc649d65d4f82e2f118116",
    "branch": "wp/m5-polish",
    "dirty": []
  },
  "parts": {
    "host": "sha256:b48dd6549c1d0b919c93259c8aa40c567267a169dcb93d95428a3886f0185738",
    "engine": "sha256:d5402c3d2d0b8c7e56ae3a4cd011c149f47ceffc08bede70a83f1ca076ab2ecf",
    "sdks": "sha256:0ce7d42df45d531ddda1e443c28c9ecdecce6983adca51602f1560e2b28481c8",
    "platform": "sha256:dc0e23952f945d1956f657c5c42deaddf94263ca683356a54227b1089cb92853"
  },
  "modelFacing": "sha256:2a27fb99531019c2bf1776331cd54339bb81c4273051da1ef8b50e5256e3b04d",
  "built": {
    "reference app build (next BUILD_ID)": "1DlYJNv8j9HdNHdyiaPY-",
    "management binary": "sha256:178645820f56b6c62d5a4302f8e91d6ddf5001d3a8414be8a9930dd1d5e0ccea",
    "runtime binary": "sha256:96c39cc3e9fd8132c439a0dce7cb53f1502b63cd3080575d578363f1668e0463",
    "build-worker binary": "sha256:b3b28a9ae935abfdf4a4b9e2ac78f815017bb23d8f7d278532aa8a7db5c995f8",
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
    "app": "http://localhost:44675",
    "management": "http://127.0.0.1:45485",
    "runtime": "http://127.0.0.1:45061",
    "controlDatabase": "eachform_control_e2e_m5",
    "appDatabase": "fieldservice_m5p_test",
    "environmentId": "01a24988-8098-78c7-8207-046c6f72bf17"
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
    "artifact": "sha256:a54e2384e927d238e6558e7e49113b46ef47a4b53b3588e66254bf2244038d5a",
    "installed": false
  }
}
```
