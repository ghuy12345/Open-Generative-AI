import { archiveNext, archiveWindow } from './archive.mjs';
import { ProviderError, taskStatus } from './provider.mjs';
import { readKey, store } from './store.mjs';

export function ownedJob(userId, id) {
  return store().prepare('SELECT * FROM jobs WHERE user_id = ? AND id = ?').get(userId, id);
}

export async function pollJob(userId, id, providerId, key) {
  const now = Date.now();
  const db = store();
  const claimed = db.prepare(`
    UPDATE jobs SET next_poll = ? WHERE user_id = ? AND id = ?
    AND next_poll <= ? AND state IN ('queued', 'generating')
  `).run(now + 30_000, userId, id, now);
  if (!claimed.changes) return;
  try {
    const status = await taskStatus(key, providerId);
    db.prepare('UPDATE jobs SET state = ?, outputs = ?, message = ?, next_poll = ? WHERE user_id = ? AND id = ?')
      .run(status.state, JSON.stringify(status.outputs), status.message, Date.now() + 8000, userId, id);
  } catch (error) {
    const message = error instanceof ProviderError ? error.message : 'Status temporarily unavailable.';
    db.prepare('UPDATE jobs SET message = ? WHERE user_id = ? AND id = ?').run(message, userId, id);
  }
}

async function pollDueJobs() {
  const now = Date.now();
  const due = store().prepare(`
    SELECT u.id, u.api_key, j.id AS job_id, j.provider_id FROM jobs j JOIN users u ON u.id = j.user_id
    WHERE j.state IN ('queued', 'generating') AND j.next_poll <= ? AND j.created > ?
    AND j.key_id = u.key_id AND u.api_key IS NOT NULL
    ORDER BY j.next_poll, j.created LIMIT 4
  `).all(now, now - archiveWindow);
  await Promise.all(due.map((job) => pollJob(job.id, job.job_id, job.provider_id, readKey(job))));
}

let started = false;

export function startArchiveWorkers() {
  if (started) return;
  started = true;
  function run(operation, delay) {
    async function cycle() {
      try {
        await operation();
      } catch (error) {
        console.warn('Team Studio background task failed', error?.code || error?.name || 'Error');
      } finally {
        setTimeout(cycle, delay).unref();
      }
    }
    setTimeout(cycle, delay).unref();
  }
  run(pollDueJobs, 8000);
  run(archiveNext, 5000);
}
