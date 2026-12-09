// Offline tests with a fake GitHub API. Run: node --test tools/stats/stats.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, copyFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectMetrics, updateReadme } from './metrics.mjs';
import { refreshDaily } from './daily.mjs';
import { resolveAuthor } from './author.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const json = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });
const now = new Date('2026-12-09T13:23:00Z');

function fakeApi({ commits = [], incomplete = false, fail = false } = {}) {
  return async url => {
    if (fail) return json({}, 500);
    if (url.includes('/users/d9911/repos')) return json([
      { name: 'a', private: false, fork: false, language: 'JavaScript', stargazers_count: 2, owner: { login: 'd9911' } },
      { name: 'b', private: false, fork: false, language: 'TypeScript', stargazers_count: 1, owner: { login: 'd9911' } },
      { name: 'c', private: false, fork: true, language: 'Go', stargazers_count: 0, owner: { login: 'd9911' } }
    ]);
    if (url.includes('/search/commits')) return json({
      total_count: commits.length, incomplete_results: incomplete,
      items: commits.map((date, i) => ({ sha: `s${i}`, commit: { author: { date } }, repository: { full_name: 'd9911/a' } }))
    });
    if (url.endsWith('/users/d9911')) return json({ login: 'd9911', id: 63502910, type: 'User', created_at: '2020-04-11T12:59:52Z' });
    throw new Error(`unexpected ${url}`);
  };
}

test('counts commits, active days, streak and languages', async () => {
  const m = await collectMetrics('d9911', { now, request: fakeApi({ commits: [
    '2026-12-09T08:00:00Z', '2026-12-08T10:00:00Z', '2026-12-08T11:00:00Z', '2026-12-07T23:59:00Z',
    '2026-12-05T10:00:00Z', '2026-10-01T10:00:00Z'
  ] }) });
  assert.equal(m.totals.commits30d, 5);
  assert.equal(m.totals.activeDays30d, 4);
  assert.equal(m.totals.streakDays, 3);
  assert.equal(m.totals.repositories, 3);
  assert.deepEqual(m.languages, { JavaScript: 1, TypeScript: 1 });
  assert.equal(m.daily.length, 30);
  assert.equal(m.daily.at(-1).day, '2026-12-09');
  assert.deepEqual(m.latestCommit, { day: '2026-12-09', repository: 'd9911/a' });
});

test('streak survives a day that has no commit yet', async () => {
  const m = await collectMetrics('d9911', { now, request: fakeApi({ commits: ['2026-12-08T10:00:00Z', '2026-12-07T10:00:00Z'] }) });
  assert.equal(m.totals.streakDays, 2);
});

test('refuses incomplete search results', async () => {
  await assert.rejects(collectMetrics('d9911', { now, request: fakeApi({ incomplete: true }) }), /incomplete/);
});

test('README block is replaced only between markers', () => {
  const config = { readme: { start: '<!-- d9911-stats:start -->', end: '<!-- d9911-stats:end -->' } };
  const metrics = { login: 'd9911', observedAt: now.toISOString(), totals: { streakDays: 1, commits30d: 2 } };
  const out = updateReadme('top\n<!-- d9911-stats:start -->\nold\n<!-- d9911-stats:end -->\nbottom', config, metrics);
  assert.match(out, /^top\n<!-- d9911-stats:start -->/);
  assert.match(out, /stats\/today\.svg\?v=2026-12-09T13%3A23%3A00\.000Z/);
  assert.match(out, /<!-- d9911-stats:end -->\nbottom$/);
  assert.doesNotMatch(out, /old/);
  assert.throws(() => updateReadme('no markers', config, metrics), /markers/);
});

async function sandbox() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'd9911-'));
  await mkdir(path.join(root, 'tools/stats'), { recursive: true });
  await copyFile(path.join(here, 'profile.json'), path.join(root, 'tools/stats/profile.json'));
  await writeFile(path.join(root, 'README.md'), 'x\n<!-- d9911-stats:start -->\n<!-- d9911-stats:end -->\ny\n');
  return root;
}

test('one snapshot commit per UTC day; later runs only refresh', async () => {
  const root = await sandbox();
  const request = fakeApi({ commits: ['2026-12-09T08:00:00Z'] });
  assert.equal((await refreshDaily(root, { now, request })).updated, true);
  assert.equal((await refreshDaily(root, { now: new Date('2026-12-09T19:23:00Z'), request })).updated, false);
  assert.equal((await refreshDaily(root, { now: new Date('2026-12-10T01:23:00Z'), request })).updated, true);
  const marker = JSON.parse(await readFile(path.join(root, 'stats/refresh.json'), 'utf8'));
  assert.equal(marker.lastSnapshotDay, '2026-12-10');
  const svg = await readFile(path.join(root, 'stats/today.svg'), 'utf8');
  assert.match(svg, /^<svg xmlns/);
});

test('API failure leaves the previous snapshot untouched', async () => {
  const root = await sandbox();
  await assert.rejects(refreshDaily(root, { now, request: fakeApi({ fail: true }) }), /GitHub GET failed/);
  await assert.rejects(readFile(path.join(root, 'stats/refresh.json')), { code: 'ENOENT' });
});

test('author uses the ID-based noreply address', async () => {
  const a = await resolveAuthor('d9911', { request: fakeApi(), repository: 'd9911/d9911' });
  assert.deepEqual(a, { name: 'd9911', email: '63502910+d9911@users.noreply.github.com' });
  await assert.rejects(resolveAuthor('d9911', { request: fakeApi(), repository: 'someone/else' }), /does not match/);
});
