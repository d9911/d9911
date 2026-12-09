// Prepare the daily snapshot. This script never commits or pushes anything.
// Usage: node tools/stats/daily.mjs        (writes stats/*, README block, marker)
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectMetrics, saveMetrics } from './metrics.mjs';

export async function refreshDaily(root, { now = new Date(), request = fetch, token = '' } = {}) {
  const observedAt = new Date(now);
  if (!Number.isFinite(observedAt.getTime())) throw new Error('Invalid snapshot time');
  const day = observedAt.toISOString().slice(0, 10);
  const config = JSON.parse(await readFile(path.join(root, 'tools/stats/profile.json'), 'utf8'));
  const markerPath = path.join(root, config.output, 'refresh.json');
  let previous;
  try { previous = JSON.parse(await readFile(markerPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous) {
    if (previous.schemaVersion !== 1 || previous.login !== config.login || !/^\d{4}-\d{2}-\d{2}$/.test(previous.lastSnapshotDay)) {
      throw new Error('Invalid daily snapshot marker');
    }
    if (previous.lastSnapshotDay > day) throw new Error('Snapshot marker is newer than the current UTC day');
  }
  const updated = previous?.lastSnapshotDay !== day;
  // If any API request fails, nothing is written and the previous snapshot stays.
  const metrics = await collectMetrics(config.login, { request, now: observedAt, token });
  await saveMetrics(root, config, metrics);
  // Marker last: a failed save never marks the day as done.
  if (updated) await writeFile(markerPath, JSON.stringify({
    schemaVersion: 1, login: config.login, kind: 'daily-statistics-snapshot',
    lastSnapshotDay: day, observedAt: metrics.observedAt
  }, null, 2) + '\n');
  return { updated, day, metrics };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const { updated, day, metrics } = await refreshDaily(root, { token: process.env.GITHUB_TOKEN ?? '' });
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `updated=${updated}\nsnapshot_day=${day}\n`);
  const t = metrics.totals;
  console.log(`${metrics.login}: ${t.commits30d} commits / 30d, ${t.activeDays30d} active days, streak ${t.streakDays}, ${t.repositories} public repos.`);
  console.log(updated ? `Prepared the daily snapshot for ${day} UTC.` : `Charts refreshed; the snapshot commit for ${day} UTC was already made.`);
}
