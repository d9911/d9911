// Public GitHub GET requests only. No Git operations, no repository writes.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const api = 'https://api.github.com';
const DAYS = 30;
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const isoDay = value => new Date(value).toISOString().slice(0, 10);

// Clearly humorous status lines. They are decoration, not measurements.
export const STATUS_LINES = [
  'All systems nominal. Coffee reserves: classified.',
  'Rubber duck online and listening.',
  'Shipping small, shipping often.',
  'Tabs vs spaces treaty still holding.',
  'Naming things: still the hardest problem.',
  'Works on my machine. Investigating yours.',
  'Refactoring the universe, one commit at a time.'
];

export async function collectMetrics(login, { request = fetch, now = new Date(), token = '' } = {}) {
  if (!/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(login)) throw new Error('Invalid GitHub login');
  const end = new Date(now);
  if (!Number.isFinite(end.getTime())) throw new Error('Invalid observation time');
  const start = new Date(end); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - (DAYS - 1));
  const sources = [];
  async function get(endpoint) {
    const url = api + endpoint;
    sources.push(url.split('&page=')[0]);
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'd9911-daily-snapshot', 'Cache-Control': 'no-cache' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await request(url, { method: 'GET', headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`GitHub GET failed (${response.status}) for ${endpoint.split('?')[0]}`);
    return response.json();
  }

  // 1. Owned public repositories (one request per 100 repositories).
  const repositories = [];
  for (let page = 1; ; page++) {
    if (page > 20) throw new Error('Repository pagination safety limit reached');
    const values = await get(`/users/${login}/repos?type=owner&sort=full_name&per_page=100&page=${page}`);
    if (!Array.isArray(values)) throw new Error('GitHub returned an unexpected repository list');
    repositories.push(...values.filter(repo => !repo.private && repo.owner?.login?.toLowerCase() === login.toLowerCase()));
    if (values.length < 100) break;
  }

  // 2. Commits authored by this account in the window (GitHub commit search, all public repos).
  const commits = new Map();
  const q = encodeURIComponent(`author:${login} author-date:>=${isoDay(start)}`);
  let totalCount = 0;
  for (let page = 1; page <= 10; page++) {
    const result = await get(`/search/commits?q=${q}&sort=author-date&order=desc&per_page=100&page=${page}`);
    if (!result || !Array.isArray(result.items)) throw new Error('GitHub returned an unexpected search result');
    if (result.incomplete_results) throw new Error('GitHub commit search returned incomplete results; keeping the previous snapshot');
    totalCount = result.total_count;
    for (const item of result.items) {
      const date = item.commit?.author?.date;
      if (!date || new Date(date) < start || new Date(date) > end) continue;
      commits.set(item.sha, { sha: item.sha, day: isoDay(date), repository: item.repository?.full_name ?? '', date: new Date(date).toISOString() });
    }
    if (result.items.length < 100) break;
  }

  const daily = Array.from({ length: DAYS }, (_, index) => {
    const date = new Date(start); date.setUTCDate(date.getUTCDate() + index);
    const day = isoDay(date);
    return { day, commits: [...commits.values()].filter(commit => commit.day === day).length };
  });
  // Streak: consecutive days with at least one commit, ending today
  // (or yesterday, if today has no commit yet).
  let index = daily.length - 1;
  if (daily[index].commits === 0) index--;
  let streak = 0;
  while (index >= 0 && daily[index].commits > 0) { streak++; index--; }
  const latest = [...commits.values()].sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;

  const languages = {};
  for (const repo of repositories) {
    if (repo.fork || !repo.language) continue;
    languages[repo.language] = (languages[repo.language] ?? 0) + 1;
  }

  return {
    schemaVersion: 1, login, observedAt: end.toISOString(),
    window: { since: start.toISOString(), until: end.toISOString(), timezone: 'UTC', days: DAYS },
    scope: 'Commits authored by this account in public repositories found by GitHub commit search (default branches; includes automated daily snapshots). Languages: primary language of owned public non-fork repositories, counted per repository.',
    totals: {
      repositories: repositories.length,
      forks: repositories.filter(repo => repo.fork).length,
      stars: repositories.reduce((n, repo) => n + (repo.stargazers_count ?? 0), 0),
      commits30d: commits.size,
      searchTotalCount: totalCount,
      activeDays30d: daily.filter(day => day.commits > 0).length,
      streakDays: streak
    },
    latestCommit: latest ? { day: latest.day, repository: latest.repository } : null,
    languages, daily, sources: [...new Set(sources)]
  };
}

export function renderPanels(config, metrics) {
  const { background, ink, accent, dim, paper } = config.palette;
  const day = metrics.observedAt.slice(0, 10);
  const dayNumber = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400000);
  const status = STATUS_LINES[dayNumber % STATUS_LINES.length];
  const frame = (title, subtitle, body, height = 380) => `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}" role="img" aria-label="${esc(title)}"><title>${esc(title)}</title><rect width="1200" height="${height}" rx="18" fill="${background}"/><rect x="1.5" y="1.5" width="1197" height="${height - 3}" rx="17" fill="none" stroke="${accent}" stroke-opacity=".35"/><g font-family="'Segoe UI', system-ui, -apple-system, sans-serif" fill="${ink}"><text x="42" y="56" font-size="28" font-weight="700">${esc(title)}</text><text x="42" y="86" font-size="15" fill="${dim}">${esc(subtitle)}</text>${body}<text x="42" y="${height - 22}" font-size="13" fill="${dim}">snapshot ${esc(metrics.observedAt.replace('T', ' ').slice(0, 16))} UTC · public GitHub data · ${esc(metrics.login)}</text></g></svg>`;

  const t = metrics.totals;
  const tiles = [['DAY STREAK', t.streakDays], ['COMMITS / 30D', t.commits30d], ['ACTIVE DAYS / 30D', `${t.activeDays30d}/30`], ['PUBLIC REPOS', t.repositories]];
  const latest = metrics.latestCommit ? `last commit ${metrics.latestCommit.day} · ${metrics.latestCommit.repository}` : 'no commits in the last 30 days';
  const today = frame(`${metrics.login} · mission log`, `> ${status}`,
    tiles.map(([label, value], i) => `<g transform="translate(${42 + i * 283} 112)"><rect width="265" height="170" rx="12" fill="${paper}"/><text x="20" y="40" font-size="15" fill="${dim}" letter-spacing="1">${label}</text><text x="20" y="122" font-size="64" font-weight="700" fill="${accent}">${esc(value)}</text>${i === 0 && t.streakDays > 0 ? `<circle cx="232" cy="34" r="7" fill="${accent}"><animate attributeName="opacity" values="1;.25;1" dur="1.6s" repeatCount="indefinite"/></circle>` : ''}</g>`).join('') +
    `<text x="42" y="318" font-size="16">${esc(latest)}</text>`);

  const max = Math.max(1, ...metrics.daily.map(d => d.commits));
  const activity = frame('Thirty days in orbit', 'Commits authored by this account per UTC day · GitHub commit search · includes automated snapshots',
    metrics.daily.map((d, i) => {
      const h = d.commits ? Math.max(6, d.commits / max * 190) : 3;
      return `<g><rect x="${43 + i * 37}" y="${305 - h}" width="25" height="${h}" rx="4" fill="${d.commits ? accent : paper}"${d.commits ? '' : ` stroke="${dim}" stroke-opacity=".4"`}/><title>${esc(d.day)}: ${d.commits} commits</title>${i % 5 === 0 || i === metrics.daily.length - 1 ? `<text x="${43 + i * 37}" y="330" font-size="12" fill="${dim}">${d.day.slice(5)}</text>` : ''}</g>`;
    }).join('') + `<text x="1158" y="56" font-size="15" text-anchor="end" fill="${dim}">peak ${max} / day</text>`);

  const entries = Object.entries(metrics.languages).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const top = entries.slice(0, 7);
  if (entries.length > 7) top.push(['Other', entries.slice(7).reduce((s, [, n]) => s + n, 0)]);
  const totalRepos = entries.reduce((s, [, n]) => s + n, 0);
  const languages = frame('Language constellation', 'Primary language of owned public non-fork repositories · repository count, not skill level',
    top.length ? top.map(([name, count], i) => {
      const x = 42 + (i % 2) * 560, y = 118 + Math.floor(i / 2) * 58, w = count / Math.max(1, top[0][1]) * 330;
      return `<text x="${x}" y="${y}" font-size="16">${esc(name)}</text><rect x="${x}" y="${y + 10}" width="${Math.max(4, w)}" height="16" rx="5" fill="${accent}" fill-opacity="${1 - i * 0.08}"/><text x="${x + Math.max(4, w) + 12}" y="${y + 24}" font-size="15" fill="${dim}">${count} · ${(count / totalRepos * 100).toFixed(0)}%</text>`;
    }).join('') : '<text x="42" y="180" font-size="20">No primary languages reported yet.</text>');

  return { today, activity, languages };
}

export function renderReadmeBlock(config, metrics) {
  const v = encodeURIComponent(metrics.observedAt);
  return [
    config.readme.start,
    '<h2 align="center">Mission control</h2>',
    '<p align="center">',
    `  <img src="stats/today.svg?v=${v}" width="100%" alt="Mission log for ${esc(metrics.login)}: ${metrics.totals.streakDays}-day streak, ${metrics.totals.commits30d} commits in 30 days" />`,
    `  <img src="stats/activity.svg?v=${v}" width="100%" alt="Commits per day over the last 30 days" />`,
    `  <img src="stats/languages.svg?v=${v}" width="100%" alt="Primary languages of public repositories" />`,
    '</p>',
    `<p align="center"><sub>Refreshed by GitHub Actions from public GitHub data. Daily snapshot commits are labelled <code>[automated]</code>. Data: <a href="stats/metrics.json">stats/metrics.json</a></sub></p>`,
    config.readme.end
  ].join('\n');
}

export function updateReadme(markdown, config, metrics) {
  const { start, end } = config.readme;
  const block = renderReadmeBlock(config, metrics);
  const a = markdown.indexOf(start), b = markdown.indexOf(end);
  if (a === -1 || b === -1 || b < a) throw new Error(`README markers ${start} … ${end} not found`);
  return markdown.slice(0, a) + block + markdown.slice(b + end.length);
}

export async function saveMetrics(root, config, metrics) {
  const output = path.join(root, config.output);
  await mkdir(output, { recursive: true });
  for (const [name, svg] of Object.entries(renderPanels(config, metrics))) await writeFile(path.join(output, `${name}.svg`), svg + '\n');
  const readme = path.join(root, 'README.md');
  const previous = await readFile(readme, 'utf8');
  const next = updateReadme(previous, config, metrics);
  if (next !== previous) await writeFile(readme, next);
  await writeFile(path.join(output, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
}
