---
name: flagsmith-safe-migration
description: Ship a database schema migration without downtime by putting the new read path behind a Flagsmith flag, measuring it with Flagsmith Experimentation, ramping it, and only then dropping the old schema. Uses the Flagsmith CLI. Use when a change adds a table, column, index or read model that replaces an old query, or when the user says "migrate", "denormalize", "expand/contract", "zero-downtime migration" or "ship this schema change safely".
license: MIT
compatibility: Needs the Flagsmith CLI v2 (`flagsmith`), a Flagsmith project with Experimentation and a connected warehouse, and access to the application's database. git and gh are optional (for the cleanup PR).
metadata:
  version: "1.0"
---

# Safe schema migration with Flagsmith

A schema change is the riskiest deploy most teams make, because the old and new
shapes of the data have to agree while both are live. This skill runs the
**expand → measure → ramp → contract** job end to end. A flag decides which read
path serves each request, an experiment proves the new path is faster *and*
still correct, and nothing irreversible happens without a person saying yes.

## Safety rules (never skip)

1. **Expand before contract.** Only additive changes (new table, column, index,
   trigger) ship first. Anything that drops, renames or rewrites in place waits
   for step 8.
2. **The flag's default is the old path.** If Flagsmith is unreachable, requests
   must fall back to the legacy read.
3. **Roll back alone; never ramp alone.** You may set the experiment rollout to
   0% the moment a guardrail is breached, without asking. Ramping, ending the
   experiment and contracting each need explicit approval from the user in this
   session, for that step.
4. **Name the environment before every write.** If `flagsmith config` shows an
   environment you did not expect, stop.
5. Keep CLI output small: always pass `--jq` and select only the fields you need.

## 0. Preflight

```bash
flagsmith config --jq '{project: .project.value, environment: .environment.name, key: .environment.value, api: .apiUrl.value}'
flagsmith api "api/v1/environments/$ENV/warehouse-connections/" --jq '[.[] | {warehouse_type, status}]'
```

Set `ENV` to the environment's client-side key. The warehouse must be
`connected`; without one, Flagsmith drops every event and the experiment shows
nothing. Self-hosted Flagsmith can store events in its own database; see
`references/api.md`.

## 1. Split the migration

Read the migration and sort every statement:

| Expand (ship now)                                   | Contract (ship last, with approval)   |
| --------------------------------------------------- | ------------------------------------- |
| CREATE TABLE, ADD COLUMN (nullable), CREATE INDEX   | DROP TABLE, DROP COLUMN, DROP INDEX   |
| triggers or app code that dual-write                | RENAME, SET NOT NULL, type changes    |
| backfill                                            | deleting the legacy code path         |

Write the expand part as its own migration and the contract part to a separate
file that your normal migration runner does **not** pick up. Tell the user the
split in two lines.

## 2. Expand, backfill, check parity

Apply the expand migration. Then run a parity query that compares the new read
model against the legacy query for every row and returns only the number of
rows that differ. It must be 0 before you continue. If it is not, fix the
backfill; do not create the flag yet.

## 3. Create the flag

One multivariate flag: control = legacy, one keyed variant = the new path, at 0%
weight. The experiment, not the flag, decides the split.

```bash
flagsmith feature create <flag> --value legacy --enabled \
  --description "Read path for <thing>: legacy or <new> (migration <id>)" \
  --variants '[{"key":"<new>","value":"<new>","weight":0}]' --jq '{type, variants}'
```

Check the output: the variant must have a `key`. Exposures are attributed by
key, so an unkeyed variant records nothing. CLI v2.0.0 drops the key from
`--variants`; if it is missing, run
`flagsmith feature variant add <flag> --value <new> --key <new> --weight 0`
and delete the unkeyed variant.

## 4. Instrument the read path

Edit the code that serves the read:

- choose the path with the SDK's `getExperimentFlag('<flag>', identity)` (it also
  records the exposure); anything but `<new>` means legacy
- time the database work only and send it as an event with a numeric value,
  for example `trackEvent('<thing>_read_ms', {identifier, value: ms})`
- on a sample of new-path reads (25–50%), also run the legacy query and send
  `trackEvent('read_mismatch', {identifier})` when the results differ. This
  guardrail makes the experiment about correctness, not only speed.
- flush events on shutdown

Show the diff and get the user's OK before committing it.

## 5. Metrics and experiment

Create two metrics and a running experiment at 10% rollout, 50/50 split. The
payloads are in `references/api.md`; fill them in, then:

```bash
flagsmith api "api/v1/environments/$ENV/experiment-metrics/" -X POST --input primary.json --jq .id
flagsmith api "api/v1/environments/$ENV/experiment-metrics/" -X POST --input guardrail.json --jq .id
flagsmith api "api/v1/environments/$ENV/experiments/" -X POST --input experiment.json --jq .id
flagsmith api "api/v1/environments/$ENV/experiments/$EXP/start/" -X POST --jq .status
flagsmith eval <flag> --identity <some-id> --jq '{value, reason}'   # spot-check bucketing
```

The hypothesis names the change, the metric and the size of the effect, e.g.
"customer_stats cuts dashboard read time by at least 30% with no increase in
read mismatches".

## 6. Watch and decide

Results are computed on request, at most every 5 minutes:

```bash
flagsmith api "api/v1/environments/$ENV/experiments/$EXP/results/refresh/" -X POST
flagsmith api "api/v1/environments/$ENV/experiments/$EXP/results/" --jq '.results.payload.metrics[]
  | {id: .metric_id, n: (.variants | map_values(.n)), sum: (.variants | map_values(.sum)),
     inf: (.inference | map_values(if . then {lift, ci_low, ci_high, chance_to_win} else null end))}'
```

Decide with these rules, in order:

1. Guardrail mismatch rate (sum / n) on the variant above control: **roll back
   now**. PATCH the rollout to 0% (`references/api.md`), say so, and write a
   short trail: what breached, the numbers, what to fix. Then find the bug, fix
   it in a new migration, re-run step 2's parity check, complete this experiment
   as `control`, and start a new one.
2. Fewer than 50 identities per arm, or a sample-ratio-mismatch warning: hold.
3. Primary metric `chance_to_win` ≥ 0.95 and the interval entirely on the good
   side of 0: propose the next ramp step, 10 → 25 → 50 → 100%. Ask; PATCH the
   rollout only after a yes.
4. Otherwise hold and report the numbers in one line.

## 7. Graduate (needs approval)

At 100% rollout with a clean guardrail, ask the user to end the experiment on
the new path. Then:

```bash
flagsmith api "api/v1/environments/$ENV/experiments/$EXP/complete/" -X POST \
  -F rollout_decision=variant -F rollout_variant=<variant option id> --jq .status
```

## 8. Contract (needs approval; the only irreversible step)

First prove the flag serves the new path, using what Flagsmith returns rather
than what you expect:

```bash
for id in <three real identities>; do flagsmith eval <flag> --identity "$id" --jq .value; done
```

All three must print the new path. Then show the user the contract SQL and wait
for an explicit yes. Apply it, remove the legacy read code and the shadow
comparison, and open a PR (`gh pr create`). After that PR is merged and
deployed, archive the flag:

```bash
flagsmith feature update <flag> --archive
```

## Report

End with five lines at most: migration, experiment result (lift, interval,
guardrail), current rollout, what is left, and where the trail is.
