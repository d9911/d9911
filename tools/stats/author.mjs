// Resolve the owner's GitHub ID-based noreply identity for the commit author.
// Only a public GET request; no Git operations. The address is not saved to any file.
import { readFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolveAuthor(login, { request = fetch, token = '', repository = '' } = {}) {
  if (!/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(login)) throw new Error('Invalid profile login');
  if (repository && repository.toLowerCase() !== `${login}/${login}`.toLowerCase()) {
    throw new Error('Profile login does not match the running repository');
  }
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'd9911-commit-author' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await request(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw new Error(`GitHub author lookup failed (${response.status})`);
  const user = await response.json();
  if (typeof user.login !== 'string' || user.login.toLowerCase() !== login.toLowerCase() ||
      user.type !== 'User' || !Number.isSafeInteger(user.id) || user.id < 1) {
    throw new Error('GitHub returned an unexpected account identity');
  }
  // GitHub documents ID+USERNAME@users.noreply.github.com for accounts created after 2017-07-18.
  if (!(Date.parse(user.created_at) > Date.parse('2017-07-18T23:59:59Z'))) {
    throw new Error('Account predates ID-based noreply addresses; set the author manually');
  }
  return { name: user.login, email: `${user.id}+${user.login}@users.noreply.github.com` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const config = JSON.parse(await readFile(path.join(root, 'tools/stats/profile.json'), 'utf8'));
  const author = await resolveAuthor(config.login, {
    token: process.env.GITHUB_TOKEN ?? '', repository: process.env.GITHUB_REPOSITORY ?? ''
  });
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `name=${author.name}\nemail=${author.email}\n`);
  console.log(`Commit author verified: ${author.name}. Committer stays github-actions[bot].`);
}
