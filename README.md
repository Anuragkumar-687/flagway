# Flagway

**Ship database migrations behind a Flagsmith flag, prove them with an experiment, and drop the old schema only when the numbers say so.**

▶ **[Watch the 3-minute demo](https://youtu.be/aU0WcjP6V3w)**

A schema change is the deploy teams fear most. The new table can be faster and *still wrong*, and you only find out after the old one is gone. Flagway turns a migration into something you can ramp, measure and roll back like any other feature:

```
expand ──▶ flag ──▶ experiment (speed + correctness) ──▶ ramp 10→25→50→100% ──▶ graduate ──▶ contract
  additive      legacy is        Flagsmith Experimentation      pilot ramps only        pilot drops the old
  migration     the default      measures both on real reads    after a human says yes  schema last, with approval
```

It is four things that work together:

| | What | Where |
|---|---|---|
| **Agent Skill** | `flagsmith-safe-migration`: takes a coding agent through the whole expand → measure → ramp → contract job with the Flagsmith CLI | [`skills/flagsmith-safe-migration`](skills/flagsmith-safe-migration/SKILL.md) |
| **Pilot agent** | Reads experiment results through the CLI, rolls back **on its own** when a guardrail breaks, and **asks a human** before ramping, graduating or contracting | [`agent/pilot.mjs`](agent/pilot.mjs) |
| **A real experiment** | An orders API whose dashboard query moves from an aggregate over every order line to a one-row read model. Read time and correctness are measured on every request | [`app/`](app), [`db/`](db) |
| **One-command self-hosted stack** | `./flagway up`: self-hosted Flagsmith with Experimentation, set up headlessly (no clicking through the Welcome screen or the Warehouse tab) | [`flagway`](flagway), [`stack/bootstrap.mjs`](stack/bootstrap.mjs) |

## What happened when we ran it

The migration under test, [`002_expand_customer_stats.sql`](db/002_expand_customer_stats.sql), adds a `customer_stats` read model kept up to date by triggers, so the customer dashboard becomes one primary-key lookup instead of a JOIN and aggregate over every order line. It looks like a clear win. It has a bug: the triggers ignore refunds.

**Experiment 1: faster, and wrong.** 2,000 simulated customers, 50% rollout, 50/50 split, results computed by Flagsmith:

| Metric | Legacy (control) | `stats_table` | Flagsmith says |
|---|---|---|---|
| Dashboard read time (mean, ms) | 515 identities | 508 identities | **−49.1%**, 95% interval −52.1% to −46.2%, chance to win 100% |
| Read mismatch (guardrail) | 0 of 515 | **197 of 508 (38.8%)** | breached |

A latency-only A/B test would have shipped this, and so would Flagsmith's own dashboard. In v2.295.2 the experiment page shows only the primary metric and recommends the winner:

![Flagsmith's experiment page for experiment 1: "> 99% Winner Probability Confirmed. Consider rolling out stats_table to all users."](docs/img/exp1-dashboard-says-ship.jpg)

The guardrail result exists only in the results API, and that's what the pilot reads. It saw the guardrail, set the rollout to 0% without asking (every request back on the legacy path at its next flag evaluation), and wrote the follow-up:

```
- 2026-11-28T15:06:44Z ROLLBACK (automatic): rollout 50% -> 0%. Guardrail "Read mismatch" breached:
  38.8% of 508 new-path identities vs 0.0% on legacy. Every request is back on the legacy read path.
  Follow-up: find why the read model drifts, fix it in a new migration, then `pilot approve ramp`.
```

**Experiment 2: the fix.** [`003_fix_refunds.sql`](db/003_fix_refunds.sql) handles refunds and repairs drifted rows (parity check: 0 rows differ). A new experiment started at 10% and the pilot ramped it one approved step at a time:

| Rollout | New-path customers | Read time vs legacy | Read mismatches | Decision |
|---|---|---|---|---|
| 10% | 112 | −33.5% (95% CI −44.7% to −22.3%) | 0 | ramp, approved |
| 25% | 256 | −43.6% (−51.2% to −35.9%) | 0 | ramp, approved |
| 50% | 514 | −43.7% (−48.2% to −39.3%) | 0 | ramp, approved |
| 100% | 977 | **−39.8%** (−44.3% to −35.2%) | **0** | graduate, approved by a person at a terminal |

Then `pilot approve contract` checked with `flagsmith eval` that real customers get `stats_table` and, after a typed approval, dropped `order_items_dashboard_idx`, the index only the legacy query needed. (In this run the ramp approvals were scripted, and the trail says so; graduate and contract were typed by a person.)

![Flagsmith's page for experiment 2 after graduation: stats_table won with a -39.8% lift and now serves everyone.](docs/img/exp2-graduated.jpg)

The full decision trail of the run is in [`docs/decisions.md`](docs/decisions.md).

> The traffic is simulated (2,000 scripted customers reading dashboards, placing orders and getting refunds). The measurements are not: every read time is a real query against a real Postgres with ~120k orders and ~480k order lines, and every mismatch is a real disagreement between the two read paths.

## Quickstart

Needs Docker, Node 20+ and the [Flagsmith CLI](https://docs.flagsmith.com/integrating-with-flagsmith/CLI) (`brew install Flagsmith/tap/flagsmith`).

```bash
git clone https://github.com/Anuragkumar-687/flagway && cd flagway
./flagway up
```

`up` starts self-hosted Flagsmith and the app's Postgres, creates the admin, organisation, project, environment and the Experimentation warehouse through the API, applies the **expand** migrations only, creates the `customer_stats_read` flag and starts the orders API. Then:

```bash
./flagway pilot start          # create the metrics and a 10% experiment (asks you to type "start")
./flagway traffic              # 2,000 simulated customers
./flagway pilot decide         # Flagsmith recomputes results at most every 5 minutes
./flagway pilot approve ramp   # 10 → 25 → 50 → 100%, one approved step at a time
./flagway pilot approve graduate
./flagway pilot approve contract
```

`./flagway up` stops at 002, so the first `traffic` + `decide` reproduces experiment 1's rollback. Then `cd app && npm run migrate` applies the 003 fix; complete the breached experiment as control and `pilot start` a new one.

With a coding agent instead, install the skill and ask it to ship the migration:

```bash
cp -r skills/flagsmith-safe-migration <your agent's skills folder>/
# then: "Ship migration 002 safely with Flagsmith"
```

## How it uses Flagsmith

| Flagsmith part | Used for |
|---|---|
| **Feature flags** (multivariate) | `customer_stats_read` picks the read path per customer: `legacy` (control, and the default if Flagsmith is unreachable) or `stats_table`. |
| **Experimentation** | Two metrics on one experiment: `dashboard_read_ms` (Mean, lower is better) is the primary; `read_mismatch` (Occurrence, should not increase) is the guardrail. The Node SDK's `getExperimentFlag` records exposures; `trackEvent` sends both events. Ramping is the experiment's rollout percentage. |
| **Flagsmith CLI** | Every Flagsmith call the pilot and the skill make: `feature create/get/variant add`, `eval --identity` (to prove what the flag serves before contracting), and `api` with `--jq` for the Experimentation endpoints, trimmed to the fields a decision needs. |
| **Flagsmith API** | `stack/bootstrap.mjs` does first-run setup and enables the "Flagsmith database" warehouse with no UI clicks. |
| **Self-hosted Flagsmith** | The upstream `docker-compose.yml` (v2.295.2, Experimentation on), events stored in Flagsmith's own Postgres. |

## The pilot: what it does alone, and where it stops

| Alone | Asks a human (who has to type the step name in a terminal) |
|---|---|
| Refresh results, compute the guardrail rate from raw counts | `start`: put the new path in front of real customers |
| **Roll back**: rollout to 0%, instant and reversible | `ramp`: 10 → 25 → 50 → 100% |
| Hold on too little data or a sample-ratio mismatch | `graduate`: end the experiment, new path for everyone |
| Write the decision trail | `contract`: the only irreversible step, and only after `flagsmith eval` shows the flag really serves the new path |

The approval reads from a terminal, so an agent running the pilot can't approve itself; it has to hand the command to a person. In CI, `FLAGWAY_APPROVER` records who approved elsewhere.

## The skill

[`SKILL.md`](skills/flagsmith-safe-migration/SKILL.md) follows the [Agent Skills spec](https://agentskills.io/specification) and doesn't need this repo: it works on any codebase with the Flagsmith CLI. It covers preflight (right environment, warehouse connected), splitting a migration into expand and contract, a parity check before the flag exists, instrumenting the read path with a shadow comparison, the experiment, decision rules, graduation, and the gated contract with a cleanup PR and an archived flag. API payloads live in [`references/api.md`](skills/flagsmith-safe-migration/references/api.md) and load only when needed.

**Token efficiency.** Every CLI call uses `--jq` to return only what the next decision needs:

| Call | With the skill's `--jq` | Raw JSON |
|---|---|---|
| Preflight (`flagsmith config`) | 26 tokens | 127 |
| Warehouse check | 13 | 76 |
| Flag + variants | 25 | 226 |
| Experiment results (one monitoring round) | 93 | 231 |
| What the flag serves (`eval --jq .value`) | 2 | n/a |

The skill itself is ~2.0k tokens; the API reference (~0.7k) loads only for steps 5–6. (Tokens ≈ characters ÷ 4.)

**Demo run:** a coding agent ran step 6 of the skill against the live experiment in 12 turns: 3,207 output tokens and 44,280 uncached input tokens (most of that is the agent's own system prompt; 514,537 more were cache reads). It computed the guardrail itself and stopped at "graduate: needs your approval".

## Found and fixed upstream

Building this turned up two bugs in the Flagsmith CLI that stop you from setting up an experiment with the CLI alone: `feature create --variants` drops each variant's `key` (and exposures are attributed by key), and `feature variant update --key` fails with a 500. Fixed in [Flagsmith/flagsmith-cli#127](https://github.com/Flagsmith/flagsmith-cli/pull/127), closing [Flagsmith/flagsmith-cli#126](https://github.com/Flagsmith/flagsmith-cli/issues/126) and [#125](https://github.com/Flagsmith/flagsmith-cli/issues/125). Until it's released, `./flagway up` and the skill use the `variant add --key` workaround.

## Repository layout

```
flagway                    one-command wrapper (up, traffic, pilot, down)
docker-compose.yml         upstream self-hosted Flagsmith + the app's Postgres
stack/bootstrap.mjs        headless first-run setup, Experimentation warehouse included
app/                       orders API (Express, pg, @flagsmith/nodejs)
db/001…003                 base schema, expand migration (with the refund bug), the fix
db/contract/               contract SQL: never run by the migration runner
agent/pilot.mjs            the pilot
flagway.plan.json          what the pilot is migrating (flag, metrics, contract)
traffic/simulate.mjs       simulated customers
skills/flagsmith-safe-migration/   the Agent Skill
```

## License

MIT
