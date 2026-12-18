import { requestJson } from '../lib/http';
import type { ScheduledJobsList } from '../primitives/schedule';

/** Project workflows and any unmatched timer bindings. */
export async function listScheduledJobs(): Promise<ScheduledJobsList> {
  return await requestJson('/api/workflow-index', 'get');
}
