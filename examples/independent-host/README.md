# Acme Jobs: an app with an Eachform extension

A small Node app (plain `node:http`, three dev users, two jobs) with one Eachform extension point:
a sidebar slot on the job page, which shows a read-only panel. The app's own access rule
(`findJobForUser` in `src/app.ts`) decides who may see the data. The Eachform runtime runs next to
the app in Docker. This is Level 1: there is no storage, no actions and no guards.

## Run it

You need:

- Node 26.14 or newer (`node --version`).
- Docker Desktop or Docker Engine, running (`docker version` shows a `Server` section).
- The Eachform dev kit from your Eachform provider: a directory named `eachform-devkit`.
- Free ports 3310 (the app) and 7310 (the runtime) on 127.0.0.1.

You do not need Rust, a database or an Eachform account.

1. Put the kit in this directory:

   ```sh
   cp -R /path/to/eachform-devkit ./eachform-devkit
   ```

   In the Eachform repository, `mise run devkit:pack` builds the kit in `target/eachform-devkit`.

2. Install the dependencies. The Eachform packages come from the kit's tarballs. `.npmrc`
   stops npm from fetching `@eachform` packages from a registry.

   ```sh
   npm install
   ```

3. Trust the kit. Do this the first time, and again whenever you get a new kit:

   ```sh
   npm run eachform:trust
   ```

   This checks the kit and writes its checksums (`pins`) into `eachform.dev.json`. Review that
   change and commit it. From then on, `eachform:up` refuses any kit that does not match the pins.

4. Start the runtime:

   ```sh
   npm run eachform:up
   ```

   This exports the app's contract and checks the kit against the pins. The first time, it loads
   the runtime image into Docker. It starts the runtime on 127.0.0.1:7310 and writes the app's
   settings to `.eachform/dev.env`, including a runtime key made for this checkout. You can run it
   again at any time.

5. Start the app:

   ```sh
   npm start
   ```

6. Open <http://127.0.0.1:3310/login?as=alice>, then <http://127.0.0.1:3310/jobs/job-1>. The
   sidebar shows the "Installation compliance" panel, with an "Over $5,000" alert and the status
   `scheduled`.

   The other users see no panel:

   - `bob` (`/login?as=bob`, then `/jobs/job-2`) is in another organization, which does not have
     the feature.
   - `carol` (`/login?as=carol`, then `/jobs/job-1`) is in alice's organization but is a guest, so
     she lacks `jobs.read`.
   - `alice` cannot see `job-2` either, because it belongs to another organization.

7. Stop the app with Ctrl+C. Then stop the runtime:

   ```sh
   npm run eachform:down
   ```

   To also delete `.eachform/`, run `npm run eachform:down -- --purge`.

If `eachform:up` fails, its error message says what to change. Common causes are that Docker is
not running, a port is taken, or the kit does not match the pins. `npx eachform dev status` shows
the runtime's container and health.

## Files

| Path                           | What                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `src/eachform.ts`              | The integration: the server SDK, one read resource (`jobs.get`) and one slot               |
| `src/server.ts`                | The app's web server, with the slot route `POST /api/eachform/slots`                       |
| `src/client.tsx`               | The job page's `<EachformSlot>`                                                            |
| `src/app.ts`                   | The app's own users, sessions, jobs and access rule. It does not know about Eachform       |
| `scripts/export-contract.ts`   | Writes `eachform/contract.json`, which lists what features may use                         |
| `eachform/eachform.local.json` | Which organization (tenant) has which feature, with which permissions                      |
| `eachform.dev.json`            | Settings for `eachform dev`: the kit, fixtures, ports and the kit pins. It holds no secret |
| `.eachform/`                   | Created by `eachform:up` and ignored by git: the runtime key, runtime config and `dev.env` |
| `smoke/smoke.ts`               | Browser checks that `mise run onboarding:smoke` runs in the Eachform repository            |
