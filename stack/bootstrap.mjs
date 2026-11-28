#!/usr/bin/env node
// Headless first-run setup for a self-hosted Flagsmith with Experimentation.
//
// The upstream stack needs a few clicks before you can run an experiment:
// the Welcome screen, an organisation, a project, an environment, and
// Environment Settings > Warehouse > Flagsmith database > Enable. This script
// does all of it through the API, idempotently, and writes the keys the app,
// the Flagsmith CLI and the agent skill need into .flagway/env.
//
// Usage: node stack/bootstrap.mjs   (run from the repo root, stack already up)

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (process.env.FLAGSMITH_URL ?? 'http://localhost:8000').replace(/\/$/, '');
const API = `${BASE}/api/v1`;
const COMPOSE = ['compose', '-f', join(ROOT, 'docker-compose.yml')];
const ORG = 'Flagway Demo';
const PROJECT = 'orders-service';
const ENVIRONMENT = 'Production';

const log = (msg) => process.stdout.write(`  ${msg}\n`);

function loadDotEnv() {
  const path = join(ROOT, '.env');
  if (!existsSync(path)) {
    const password = randomBytes(18).toString('base64url');
    writeFileSync(path, `FLAGSMITH_ADMIN_EMAIL=admin@flagway.localhost\nFLAGSMITH_ADMIN_PASSWORD=${password}\n`);
    log('generated a local admin password in .env');
  }
  return Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

async function call(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Token ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function waitForApi() {
  for (let i = 0; i < 90; i++) {
    try {
      const res = await fetch(`${BASE}/health/liveness/`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Flagsmith did not come up at ${API}`);
}

async function login(email, password) {
  try {
    return (await call('POST', '/auth/login/', { body: { email, password } })).key;
  } catch {
    log('creating the first admin (superuser)');
    execFileSync(
      'docker',
      [...COMPOSE, 'exec', '-T', '-e', `DJANGO_SUPERUSER_PASSWORD=${password}`, 'flagsmith',
        'flagsmith', 'createsuperuser', '--noinput', '--email', email,
        '--first_name', 'Flagway', '--last_name', 'Admin', '--sign_up_type', 'NO_INVITE'],
      { stdio: 'ignore' },
    );
    for (let i = 0; ; i++) {
      try {
        return (await call('POST', '/auth/login/', { body: { email, password } })).key;
      } catch (err) {
        if (i >= 10) throw err;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
}

const rows = (page) => (Array.isArray(page) ? page : page.results);

async function findOrCreate(listPath, match, createPath, body, token) {
  const existing = rows(await call('GET', listPath, { token })).find(match);
  return existing ?? call('POST', createPath, { token, body });
}

async function main() {
  console.log('Flagway bootstrap');
  const env = loadDotEnv();
  await waitForApi();
  const token = await login(env.FLAGSMITH_ADMIN_EMAIL, env.FLAGSMITH_ADMIN_PASSWORD);
  log('logged in');

  const org = await findOrCreate('/organisations/', (o) => o.name === ORG, '/organisations/', { name: ORG }, token);
  const project = await findOrCreate(
    `/projects/?organisation=${org.id}`, (p) => p.name === PROJECT,
    '/projects/', { name: PROJECT, organisation: org.id }, token,
  );
  const environment = await findOrCreate(
    `/environments/?project=${project.id}`, (e) => e.name === ENVIRONMENT,
    '/environments/', { name: ENVIRONMENT, project: project.id }, token,
  );
  log(`org "${org.name}" / project "${project.name}" / environment "${environment.name}"`);

  // Experimentation: store events in Flagsmith's own Postgres. Fine for a
  // demo; production should use ClickHouse, Databricks or a dedicated Postgres.
  // In the API this is a Postgres connection whose source is Flagsmith's own
  // database; events then go to <api>/api/v1/events.
  const whPath = `/environments/${environment.api_key}/warehouse-connections/`;
  const flagsmithDb = { warehouse_type: 'postgres', name: 'Flagsmith database', config: { source: 'flagsmith_database' } };
  const existingWh = rows(await call('GET', whPath, { token }))[0];
  if (existingWh && existingWh.config?.source !== 'flagsmith_database') {
    await call('DELETE', `${whPath}${existingWh.id}/`, { token });
  }
  if (!existingWh || existingWh.config?.source !== 'flagsmith_database') {
    const wh = await call('POST', whPath, { token, body: flagsmithDb });
    await call('POST', `${whPath}${wh.id}/test-warehouse-connection/`, { token });
  }
  log('experimentation warehouse: Flagsmith database');

  // Server-side SDK key for the app (events accept server-side keys).
  const keyPath = `/environments/${environment.api_key}/api-keys/`;
  const serverKey = rows(await call('GET', keyPath, { token })).find((k) => k.name === 'orders-api')
    ?? await call('POST', keyPath, { token, body: { name: 'orders-api' } });

  // Organisation Admin API key for the Flagsmith CLI and the agent.
  const stateDir = join(ROOT, '.flagway');
  mkdirSync(stateDir, { recursive: true });
  const envFile = join(stateDir, 'env');
  let adminKey = existsSync(envFile)
    ? readFileSync(envFile, 'utf8').match(/^FLAGSMITH_API_KEY_localhost_8000=(.+)$/m)?.[1]
    : undefined;
  if (!adminKey) {
    adminKey = (await call('POST', `/organisations/${org.id}/master-api-keys/`, {
      token, body: { name: 'flagway-agent', is_admin: true },
    })).key;
  }

  writeFileSync(envFile, [
    '# Written by stack/bootstrap.mjs. Local demo credentials only; never commit.',
    `FLAGSMITH_API_URL=${BASE}`,
    `FLAGSMITH_API_KEY_localhost_8000=${adminKey}`,
    `FLAGSMITH_SERVER_KEY=${serverKey.key}`,
    `FLAGSMITH_ENVIRONMENT=${environment.api_key}`,
    `FLAGSMITH_PROJECT_ID=${project.id}`,
    `FLAGSMITH_ORG_ID=${org.id}`,
    '',
  ].join('\n'));

  writeFileSync(join(ROOT, 'flagsmith.json'), JSON.stringify({
    $schema: 'https://raw.githubusercontent.com/Flagsmith/flagsmith-cli/main/schema/flagsmith.json',
    project: project.id, organisation: org.id, environment: environment.api_key,
  }, null, 2) + '\n');

  log('wrote .flagway/env and flagsmith.json');
  console.log(`\nDashboard: ${BASE}  (login in .env)`);
}

main().catch((err) => {
  console.error(`bootstrap failed: ${err.message}`);
  process.exit(1);
});
