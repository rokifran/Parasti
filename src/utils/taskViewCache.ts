// Dedupe fetch for embedded task_view blocks (T19 D4): in-flight promise
// sharing + a short TTL, so several blocks on one page share one GET /api/tasks.
// Module-level on purpose — single user, no React context/state.
import { api } from '../api/client';
import type { Task } from '../types';

let inflight: Promise<{ tasks: Task[]; today: string }> | null = null;
let fetchedAt = 0;
const TTL_MS = 5000;

export function getTasksCached(): Promise<{ tasks: Task[]; today: string }> {
  if (inflight && Date.now() - fetchedAt < TTL_MS) return inflight;
  fetchedAt = Date.now();
  inflight = api.tasks.list({ due: 'all' }).then(res => ({ tasks: res.tasks, today: res.today }));
  // Failures must not be cached: the next call retries.
  inflight.catch(() => { inflight = null; });
  return inflight;
}

export function invalidateTasks(): void {
  inflight = null;
  fetchedAt = 0;
}
