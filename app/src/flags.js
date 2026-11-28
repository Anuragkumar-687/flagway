import { Flagsmith } from '@flagsmith/nodejs';

const base = (process.env.FLAGSMITH_API_URL ?? 'http://localhost:8000').replace(/\/$/, '');

export const READ_FLAG = 'customer_stats_read';

export const flagsmith = new Flagsmith({
  environmentKey: process.env.FLAGSMITH_SERVER_KEY,
  apiUrl: `${base}/api/v1/`,
  enableEvents: true,
  // Self-hosted with the "Flagsmith database" warehouse: events go to the API.
  eventProcessorConfig: { eventsApiUrl: `${base}/api/` },
  // If Flagsmith is unreachable, every request stays on the legacy read path.
  defaultFlagHandler: () => ({ enabled: true, value: 'legacy', isDefault: true }),
});

// Which read path this customer gets. getExperimentFlag also records the
// exposure when the customer is enrolled in a running experiment.
export async function readPathFor(identifier) {
  const flag = await flagsmith.getExperimentFlag(READ_FLAG, identifier);
  if (!flag.enabled) return 'legacy';
  return flag.value === 'stats_table' ? 'stats_table' : 'legacy';
}
