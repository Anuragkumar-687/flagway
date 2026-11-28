#!/usr/bin/env node
// Flagway pilot: drives a schema migration's read path from experiment to
// done, using the Flagsmith CLI for every Flagsmith call.
//
//   pilot start                  create the metrics and a 10% experiment (asks)
//   pilot status                 one-line JSON: phase, rollout, results
//   pilot decide                 evaluate the policy; roll back on its own if a
//                                guardrail is breached, otherwise propose a step
//   pilot approve <step>         ramp | graduate | contract. Needs a human at a
//                                terminal: it asks for the step name to be typed.
//
// What the pilot does alone and what it asks for:
//   alone   rollback (rollout to 0%: everyone back on the legacy path; instant
//           and reversible), refreshing results, writing the decision trail
//   asks    ramp (more traffic), graduate (end the experiment, new path for
//           everyone), contract (drop what only the legacy path used)

import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TRAIL = join(ROOT, '.flagway', 'decisions.md');
const PLAN = JSON.parse(readFileSync(join(ROOT, 'flagway.plan.json'), 'utf8'));
const ENV = process.env.FLAGSMITH_ENVIRONMENT;
const RAMP = [10, 25, 50, 100];

// ---- Flagsmith, through the CLI ---------------------------------------------

function fs(args, { input } = {}) {
  const out = execFileSync('flagsmith', [...args, '--no-input'], {
    encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const text = out.trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch { return text; } // --jq can print a bare string
}
const envPath = (p) => `api/v1/environments/${ENV}/${p}`;

// IDs are looked up by name each run, so the plan file works on any instance.
const ids = {};
function variantOptionId() {
  ids.variant ??= fs(['feature', 'get', PLAN.flag, '--jq', `.variants[] | select(.key == "${PLAN.variant_key}") | .id`]);
  if (!ids.variant) throw new Error(`flag ${PLAN.flag} has no variant keyed "${PLAN.variant_key}"`);
  return ids.variant;
}
function metricIds() {
  if (!ids.metrics) {
    const list = fs(['api', envPath('experiment-metrics/'), '--jq', '[.results[] | {id, event: .definition.event}]']);
    ids.metrics = Object.fromEntries(list.map((m) => [m.event, m.id]));
  }
  return ids.metrics;
}
function currentExperimentId() {
  if (ids.experiment === undefined) {
    const list = fs(['api', `${envPath('experiments/')}?q=${PLAN.flag}`, '--jq',
      '[.results[] | select(.status != "completed") | .id]']);
    ids.experiment = list[0] ?? null;
  }
  if (!ids.experiment) throw new Error(`no active experiment on ${PLAN.flag}; run: pilot start`);
  return ids.experiment;
}
const exp = (suffix = '') => envPath(`experiments/${currentExperimentId()}/${suffix}`);

function experiment() {
  return fs(['api', exp(), '--jq',
    '{status, rollout: .experiment_rollout.rollout_percentage, variants: .experiment_rollout.multivariate_feature_state_values}']);
}

// Results trimmed to what a decision needs: per metric, n and sum per arm and
// the variant's lift, interval and chance to win.
function results() {
  return fs(['api', exp('results/'), '--jq', `.results | if . == null then null else {
    as_of, fresh: (.refresh_requested_at == null or .as_of > .refresh_requested_at), srm: .payload.srm_p_value,
    metrics: [.payload.metrics[] | {id: .metric_id,
      control: {n: .variants.control.n, sum: .variants.control.sum},
      variant: {n: .variants["${PLAN.variant_key}"].n, sum: .variants["${PLAN.variant_key}"].sum},
      inference: .inference["${PLAN.variant_key}"]}]} end`]);
}

// Ask Flagsmith to recompute, then wait for the computation to land: results
// are computed in the background, and deciding on the previous ones would mean
// ramping on stale data.
async function refreshResults() {
  for (const what of ['exposures/refresh/', 'results/refresh/']) {
    try { fs(['api', exp(what), '-X', 'POST']); } catch { /* throttled: at most every 5 minutes */ }
  }
  for (let i = 0; i < 30; i++) {
    const r = results();
    if (r?.fresh) return true;
    await new Promise((done) => setTimeout(done, 2000));
  }
  return false;
}

function setRollout(percentage) {
  const { variants } = experiment();
  const body = {
    enabled: true,
    rollout_percentage: percentage,
    feature_state_value: { type: 'string', value: PLAN.control_value },
    multivariate_feature_state_values: variants.map((v) => ({
      multivariate_feature_option: v.multivariate_feature_option,
      percentage_allocation: v.percentage_allocation,
    })),
  };
  return fs(['api', exp('rollout/'), '-X', 'PATCH', '--input', '-', '--jq', '.status'], { input: JSON.stringify(body) });
}

// ---- Policy -------------------------------------------------------------------

function assess(r) {
  const primary = r?.metrics.find((m) => m.id === metricIds()[PLAN.primary_event]);
  const guard = r?.metrics.find((m) => m.id === metricIds()[PLAN.guardrail_event]);
  const rate = (arm) => (arm?.n ? arm.sum / arm.n : 0);
  const enough = Boolean(primary && primary.control.n >= 50 && primary.variant.n >= 50);
  const guardBreached = Boolean(guard && rate(guard.variant) > rate(guard.control) + PLAN.guardrail_tolerance);
  const inf = primary?.inference;
  const wins = Boolean(inf && inf.chance_to_win >= 0.95 && inf.ci_high < 0);
  const srmBad = r?.srm != null && r.srm < 0.001;
  return {
    enough, guardBreached, wins, srmBad,
    lift: inf ? +(inf.lift * 100).toFixed(1) : null,
    ci: inf ? [+(inf.ci_low * 100).toFixed(1), +(inf.ci_high * 100).toFixed(1)] : null,
    p_win: inf ? +inf.chance_to_win.toFixed(3) : null,
    mismatch: guard ? { control: +rate(guard.control).toFixed(3), variant: +rate(guard.variant).toFixed(3), n: guard.variant.n } : null,
  };
}

function trail(line) {
  appendFileSync(TRAIL, `- ${new Date().toISOString()} ${line}\n`);
}

function nextRamp(current) {
  return RAMP.find((p) => p > current) ?? null;
}

// ---- Commands -----------------------------------------------------------------

function status() {
  const e = experiment();
  const r = results();
  return { experiment: currentExperimentId(), status: e.status, rollout: e.rollout, as_of: r?.as_of ?? null, ...assess(r) };
}

async function decide() {
  const fresh = await refreshResults();
  const s = status();
  if (s.status !== 'running') return { ...s, decision: 'none', why: `experiment is ${s.status}` };

  if (s.guardBreached && s.rollout > 0) {
    setRollout(0);
    trail(`ROLLBACK (automatic): rollout ${s.rollout}% -> 0%. Guardrail "${PLAN.guardrail_name}" breached: `
      + `${(s.mismatch.variant * 100).toFixed(1)}% of ${s.mismatch.n} new-path identities vs `
      + `${(s.mismatch.control * 100).toFixed(1)}% on legacy. Every request is back on the legacy read path. `
      + 'Follow-up: find why the read model drifts, fix it in a new migration, then `pilot approve ramp`.');
    return { ...s, decision: 'rolled_back', rollout: 0 };
  }
  if (!fresh) return { ...s, decision: 'hold', why: 'results are still computing (or a refresh was requested under 5 minutes ago); decide again shortly' };
  if (s.srmBad) return { ...s, decision: 'hold', why: 'sample ratio mismatch: traffic is not splitting as configured' };
  if (!s.enough) return { ...s, decision: 'hold', why: 'collecting data: fewer than 50 identities per arm' };
  if (s.guardBreached) return { ...s, decision: 'hold', why: 'guardrail breached; fix the migration before ramping' };
  if (!s.wins) return { ...s, decision: 'hold', why: 'no confident win on the primary metric yet' };
  if (s.rollout < 100) return { ...s, decision: 'propose', step: 'ramp', to: nextRamp(s.rollout) };
  return { ...s, decision: 'propose', step: 'graduate' };
}

async function humanConfirms(step, detail) {
  if (process.env.FLAGWAY_APPROVER && !process.stdin.isTTY) {
    return process.env.FLAGWAY_APPROVER; // CI: an approval recorded elsewhere
  }
  if (!process.stdin.isTTY) {
    throw new Error(`"${step}" needs a human at a terminal. Ask them to run: node agent/pilot.mjs approve ${step}`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  process.stderr.write(`\n${detail}\n`);
  const typed = await rl.question(`Type "${step}" to approve: `);
  rl.close();
  if (typed.trim() !== step) throw new Error('not approved');
  return process.env.USER ?? 'a human';
}

async function start() {
  const metrics = metricIds();
  const wanted = [
    { event: PLAN.primary_event, name: PLAN.primary_metric_name, aggregation: 'mean', direction: 'down' },
    { event: PLAN.guardrail_event, name: PLAN.guardrail_name, aggregation: 'occurrence', direction: 'down' },
  ];
  for (const m of wanted.filter((w) => !metrics[w.event])) {
    metrics[m.event] = fs(['api', envPath('experiment-metrics/'), '-X', 'POST', '--input', '-', '--jq', '.id'], {
      input: JSON.stringify({ name: m.name, aggregation: m.aggregation, direction: m.direction,
        definition: { version: 1, event: m.event } }),
    });
  }
  try { return { step: 'start', experiment: currentExperimentId(), note: 'already active' }; } catch { /* none yet */ }
  const who = await humanConfirms('start', `Start "${PLAN.experiment_name}": ${PLAN.start_rollout}% of identities enter, `
    + `split 50/50 between ${PLAN.control_value} and ${PLAN.variant_key}.`);
  const feature = fs(['feature', 'get', PLAN.flag, '--jq', '.id']);
  const id = fs(['api', envPath('experiments/'), '-X', 'POST', '--input', '-', '--jq', '.id'], {
    input: JSON.stringify({
      feature, name: PLAN.experiment_name, hypothesis: PLAN.hypothesis,
      metrics: [
        { metric: metrics[PLAN.primary_event], expected_direction: 'decrease' },
        { metric: metrics[PLAN.guardrail_event], expected_direction: 'not_increase' },
      ],
      experiment_rollout: {
        enabled: true, rollout_percentage: PLAN.start_rollout,
        feature_state_value: { type: 'string', value: PLAN.control_value },
        multivariate_feature_state_values: [{ multivariate_feature_option: variantOptionId(), percentage_allocation: 50 }],
      },
    }),
  });
  ids.experiment = id;
  fs(['api', exp('start/'), '-X', 'POST', '--jq', '.status']);
  trail(`START approved by ${who}: experiment ${id} running at ${PLAN.start_rollout}% rollout.`);
  return { step: 'start', experiment: id, rollout: PLAN.start_rollout };
}

async function approve(step) {
  // The contract runs after graduation, when no experiment is active any more.
  const s = step === 'contract' ? null : status();
  if (step === 'ramp') {
    const to = nextRamp(s.rollout);
    if (s.guardBreached && s.rollout > 0) throw new Error('guardrail breached: refusing to ramp');
    if (to == null) throw new Error('already at 100%; next is graduate');
    if (!results()?.fresh) throw new Error('results are stale; run `pilot decide` first');
    const who = await humanConfirms(step, `Ramp ${PLAN.flag}: rollout ${s.rollout}% -> ${to}%. Primary lift ${s.lift}% `
      + `(95% CI ${s.ci?.join(' to ')}%), mismatch rate ${s.mismatch?.variant ?? 'n/a'}.`);
    setRollout(to);
    trail(`RAMP approved by ${who}: rollout ${s.rollout}% -> ${to}%.`);
    return { step, rollout: to };
  }
  if (step === 'graduate') {
    if (!s.wins || s.guardBreached) throw new Error('refusing to graduate without a clean win');
    const who = await humanConfirms(step, `End the experiment and serve "${PLAN.variant_key}" to everyone. `
      + 'Results freeze; the flag default becomes the new read path.');
    fs(['api', exp('complete/'), '-X', 'POST', '-F', 'rollout_decision=variant', '-F', `rollout_variant=${variantOptionId()}`]);
    trail(`GRADUATE approved by ${who}: experiment ${currentExperimentId()} completed, "${PLAN.variant_key}" is the default. Lift ${s.lift}%.`);
    return { step, status: 'completed' };
  }
  if (step === 'contract') {
    // Gate on what Flagsmith actually serves, not on what we think it serves.
    const sample = ['c_1', 'c_500', 'c_1999'].map((id) => fs(['eval', PLAN.flag, '--identity', id, '--jq', '.value']));
    if (sample.some((v) => v !== PLAN.variant_key)) throw new Error(`flag still serves ${JSON.stringify(sample)}; graduate first`);
    const who = await humanConfirms(step, `Apply ${PLAN.contract_sql}. ${PLAN.contract_summary} This is the only irreversible step.`);
    execFileSync('docker', ['compose', '-f', join(ROOT, 'docker-compose.yml'), 'exec', '-T', 'orders-db',
      'psql', '-Uorders', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { input: readFileSync(join(ROOT, PLAN.contract_sql)), stdio: ['pipe', 'ignore', 'inherit'] });
    trail(`CONTRACT approved by ${who}: applied ${PLAN.contract_sql}. Next: delete the legacy code path, then archive ${PLAN.flag}.`);
    return { step, applied: PLAN.contract_sql };
  }
  throw new Error(`unknown step "${step}" (ramp | graduate | contract)`);
}

const [cmd, arg] = process.argv.slice(2);
try {
  const out = cmd === 'start' ? await start()
    : cmd === 'status' ? status()
    : cmd === 'decide' ? await decide()
    : cmd === 'approve' ? await approve(arg)
    : null;
  if (!out) throw new Error('usage: pilot start | status | decide | approve <ramp|graduate|contract>');
  console.log(JSON.stringify(out));
} catch (err) {
  console.error(`pilot: ${err.stderr?.toString().trim() || err.message}`);
  process.exit(1);
}
