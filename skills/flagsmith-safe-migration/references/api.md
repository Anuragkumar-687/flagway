# Experimentation API payloads

All paths are relative to the Flagsmith API and go through `flagsmith api`, which
applies the CLI's credentials. `$ENV` is the environment's client-side key.
Experimentation endpoints are in beta.

## Warehouse (self-hosted, events in Flagsmith's own Postgres)

```json
POST api/v1/environments/$ENV/warehouse-connections/
{"warehouse_type": "postgres", "name": "Flagsmith database", "config": {"source": "flagsmith_database"}}
```

Then `POST .../warehouse-connections/<id>/test-warehouse-connection/` and check
`status` is `connected`. Point each SDK's events URL at `<api>/api/`.

## Metrics

`aggregation`: `occurrence` | `count` | `sum` | `mean`.
`direction`: `up` | `down` | `informational`.

```json
POST api/v1/environments/$ENV/experiment-metrics/
{"name": "Dashboard read time (ms)", "aggregation": "mean", "direction": "down",
 "definition": {"version": 1, "event": "dashboard_read_ms"}}
```

```json
{"name": "Read mismatch", "aggregation": "occurrence", "direction": "down",
 "definition": {"version": 1, "event": "read_mismatch"}}
```

## Experiment

`expected_direction`: `increase` | `decrease` | `not_increase` | `not_decrease`.
`feature_state_value.type`: `string` | `integer` | `boolean`.
`multivariate_feature_option` is the variant's id (`flagsmith feature get <flag> --jq '.variants'`).

```json
POST api/v1/environments/$ENV/experiments/
{"feature": 5, "name": "Migration 002: customer_stats read model",
 "hypothesis": "customer_stats cuts dashboard read time by at least 30% with no increase in read mismatches.",
 "metrics": [{"metric": 1, "expected_direction": "decrease"},
             {"metric": 2, "expected_direction": "not_increase"}],
 "experiment_rollout": {"enabled": true, "rollout_percentage": 10,
   "feature_state_value": {"type": "string", "value": "legacy"},
   "multivariate_feature_state_values": [{"multivariate_feature_option": 3, "percentage_allocation": 50}]}}
```

Lifecycle: `POST .../experiments/<id>/start/`, `.../pause/`, and
`.../complete/` with `{"rollout_decision": "control" | "variant" | "disable", "rollout_variant": <option id>}`.

## Rollout (ramp or roll back)

Same shape as `experiment_rollout` above; change `rollout_percentage`.
Rolling back means `0`. Identities outside the rollout get the flag's normal
value (the legacy path).

```bash
flagsmith api "api/v1/environments/$ENV/experiments/$EXP/rollout/" -X PATCH --input rollout.json --jq '.status'
```

## Results

`POST .../results/refresh/` (and `.../exposures/refresh/`) at most every 5
minutes; then `GET .../results/`. Per metric: `variants.<key>.{n,sum}` and
`inference.<variant key>.{lift, ci_low, ci_high, chance_to_win}`. Inference is
`null` while a variant has fewer than 50 identities (or fewer than 5
conversions, for occurrence metrics), so compute the guardrail rate yourself
from `sum / n`. `payload.srm_p_value` below 0.001 means the split is broken.
