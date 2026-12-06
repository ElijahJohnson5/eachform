# M5′ owner runbook

The breadth proof from the tenant's side (adaptive experience plan §14). You play Acme's
administrator and build five features in Studio, in your own words, from nothing. The system
records everything; `scripts/m5.sh report` turns the records into the report. No stopwatch, no
hand-written plans, no CLI for building features.

Allow about two hours. Read it once end to end before you start.

## 0. Before the day

1. Write the held-out request (or have someone else write it). Put it in
   `~/.eachform-m5/held-out.txt`, outside the repository. One business request, in the words a
   customer admin would use. Don't show it to anyone preparing the run, people or agents.
2. Seal it: `scripts/m5.sh seal`. This writes only a salted hash to
   `docs/m5/sealed/held-out.seal.json`. Commit that file. Leave the text where it is.
3. Have a model key ready in your shell: `export ANTHROPIC_API_KEY=…` (or `OPENAI_API_KEY=…`).
   Optional: `EACHFORM_AUTHORING_ANTHROPIC_MODEL=<id>` to pin a model other than the default.
   Keys only reach the reference app's process. They are never written to a file.
4. One-time setup, if you haven't: `mise install && mise run bootstrap`, `mise run infra:up`,
   `mise run e2e:browsers`, Docker running.
5. Optional, a few paid calls: check the key and the wiring with the real-model smoke (one
   feature from one sentence, preview within 60 s, published in policy). It uses its own
   databases and doesn't touch the run:
   `M5_REAL_MODEL=1 E2E_APP_DATABASE=fieldservice_m5_test mise run e2e:managed -- src/m5-real-model.e2e.ts`
   (create that app database once with `E2E_APP_DATABASE=fieldservice_m5_test mise run e2e:app-db`).
   Its sentence is fixed (equipment tracking) and the model keeps nothing between runs. Don't try
   the held-out request on it.

## 1. Start the frozen stack

```sh
scripts/m5.sh up
```

It builds what it runs, starts a fresh stack (its own databases: the run never touches your dev
data), does FieldOps's one-time setup and writes the freeze manifest to `docs/m5/freeze.md`.
When it prints the URLs, the freeze is in force. Keep the terminal open; Ctrl-C stops the stack
and keeps the run (`scripts/m5.sh up --resume` continues it).

No key set? It says so and stops. `scripts/m5.sh up --scripted` starts a dry run on the scripted
model instead: it only understands the rehearsal's own sentences (`tests/e2e/src/m5/script.ts`),
so use it to check the stack, not as the run.

| Where              | URL                           | Sign in                                  |
| ------------------ | ----------------------------- | ---------------------------------------- |
| FieldOps (the app) | <http://localhost:3005>       | `admin@acme.test` / `field-service-demo` |
| A member of Acme   | same, another browser profile | `supervisor@acme.test` (same password)   |
| Another tenant     | same, another browser profile | `supervisor@birch.test`                  |
| FieldOps Console   | <http://127.0.0.1:8005>       | `owner@acme.test` / `password`           |

Ports: `M5_APP_PORT`, `M5_MANAGEMENT_PORT`, `M5_RUNTIME_PORT` override 3005, 8005 and 7175.

## 2. Build the five features

For each feature: open Studio (**Customize** in the header for the drawer, or
**Customize** → the settings page), choose **Describe what you need** / the new-feature prompt,
write what you want **in your own words**, name it, and press **Start**. Refine it in the
conversation or by editing the preview directly until you'd give it to your team. Press
**Publish**. The dialog tells you whether FieldOps's rules let it go live right away. Check it as
a member (the supervisor profile) once it says "Live for your team".

Start each feature from a **new** conversation. Only the intent is given here, so the words are
yours:

1. **Installation compliance.** Commercial installs need an inspection: a checklist and three
   verified photos, supervisor approval above $5,000, and a place to see outstanding inspections.
2. **Equipment.** Track the equipment taken to each job and see what needs attention.
3. **Quality scoring.** Score finished jobs from a rubric (a formula you choose) and record the
   review outcome.
4. **Issue tracking.** Members log a customer issue from a job, follow it up in a queue, and the
   job gets an internal note.
5. **Team workspace.** A team's own workspace with its jobs and handoff flags on jobs.

If Studio can't do part of what you asked, it says so. Don't work around it with wording
tricks: note what was missing (the report has a place for it) and build what it can. The report
lists every turn where Studio refused, with your words and its answer.

Known before the run (from the rehearsal, `docs/m5/rehearsal/report.md`): Studio cannot build
completion rules (a job can't complete until …); it refuses them and keeps your last draft.
To change a feature that is already live, open it from Home: if the composer is greyed out
(the conversation it was published from is closed), press **Start a new conversation** first.

## 3. The four recorded cases

1. **Reviewed, approved in the Console.** Some change will need FieldOps (for example anything
   that records an inspection on the job: `jobs.recordInspection` is not on the no-review list;
   a board you drag records across also goes to review under Recommended).
   Studio shows "Waiting for FieldOps review". Switch to the Console, open **Reviews**, open the
   request and press **Approve and publish**. That is the one provider action the run expects.
2. **Denied breaking change.** On a published feature, ask for a change saved records can't
   follow (for example: a new required field on records you already have). Expect Studio itself
   to refuse it in the conversation, before any publish, with the reason (its storage rules
   check the draft against the published collections); the report records it under "Refused by
   Studio". If a draft ever does reach the publish dialog and FieldOps's rules deny it, the dialog
   says "This change can’t be published" with the reason and has no Publish button; that is
   recorded as the policy's denial. Either way, leave it there. Don't publish anything else to
   get around it.
3. **Rollback.** Publish a second version of one feature, then open **History** on Home and
   **Restore** the earlier version. Your data stays.
4. **Job-page reshape (provider fixture).** In a second terminal:
   `scripts/m5.sh reshape install`. As `supervisor@acme.test`, open a commercial job: the page is
   reshaped (inspection first, an "Equipment on site" panel beside it, photos below, no details
   card). As `supervisor@birch.test`, open a job: unchanged. Then `scripts/m5.sh reshape disable`
   and reload the Acme job: FieldOps's default page is back. (A Studio-authored reshape waits for
   E6 productization, so this one is a trusted fixture.)

## 4. The held-out request

After the five features: `scripts/m5.sh open`. It checks the text against the seal, records when
it was opened and prints it. Build it in Studio exactly like the others, from a new conversation.
Decide whether it was expressible. If not, name the primitive that was missing.

## 5. Make the report

With the stack still running or stopped (the databases stay until the next `up` or `reset`):

```sh
scripts/m5.sh report --held-out pass
scripts/m5.sh report --held-out fail --limiting "<the missing primitive>"
```

It writes `docs/m5/run-<date>.md`: the §14 table per feature, admin turns, provider actions,
policy outcomes, the frozen-host check and the held-out result, with Console links. Add your own
notes at the end (what felt clunky, what you expected Studio to understand).

## 6. Reset

`scripts/m5.sh reset` drops the run's control database and state. The next `scripts/m5.sh up`
starts fresh anyway (and resets the app database). The seal, the freeze manifest and reports stay.
A fresh run after any generic fix needs a new held-out request (self-service plan §8).

## What counts as a host, policy or engine change

The run's target is **zero** of each, per feature. Any of these during the run counts, even if
it's generic, and the report flags it:

- **Host**: anything under `apps/reference-field-service` (pages, server code, the contract or
  catalog source, provider plans, preview fixtures, authoring scripts), a rebuild of the app, a
  new contract or catalog registered or activated.
- **Policy**: any new publish policy revision (a preset change, a rule, an action switched on or
  off in the Console).
- **Engine**: anything under `packages/authoring` (system prompt, tools, checker, lowering,
  adapters), a different model id or model setting.
- **Platform**: `packages/studio`, `packages/server-sdk`, `packages/react-sdk`,
  `packages/protocol`, `protocol/`, `crates/`, `apps/management`, or a rebuilt binary.

What is **not** a change: your own Studio conversations, drafts, publications and restores; the
provider approving a review in the Console; the reshape install and disable (the provider's fixture,
recorded separately). Fixing something mid-run means stopping, fixing through normal tests, and
starting a new run with a new held-out request; the first run's report keeps its outcome.

## If something goes wrong

- The stack prints which process failed; logs are in `target/m5-run/logs/`.
- Studio says "Studio authoring is off": the app couldn't read the model configuration. Check
  the key in the shell you ran `up` from.
- A build takes minutes on a busy machine; Studio shows the build state while it runs.
