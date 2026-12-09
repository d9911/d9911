// Public GitHub GET requests only. No Git operations, no repository writes.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const api = 'https://api.github.com';
const DAYS = 30;
const LANGUAGE_SLOTS = 12;
const FALLBACK_COLOR = '#8b949e';
const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const isoDay = value => new Date(value).toISOString().slice(0, 10);
const fmt = n => Number(n).toLocaleString('en-US');

// Official GitHub Linguist colours (source and commit are recorded inside the file).
const linguist = JSON.parse(await readFile(fileURLToPath(new URL('./language-colors.json', import.meta.url)), 'utf8'));
export const languageColor = name => linguist.colors[name] ?? FALLBACK_COLOR;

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

export async function collectMetrics(login, { request = fetch, now = new Date(), token = '', languageCache = {} } = {}) {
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
  async function search(query, page, perPage) {
    const result = await get(`/search/commits?q=${encodeURIComponent(query)}&sort=author-date&order=desc&per_page=${perPage}&page=${page}`);
    if (!result || !Array.isArray(result.items) || !Number.isSafeInteger(result.total_count)) throw new Error('GitHub returned an unexpected search result');
    if (result.incomplete_results) throw new Error('GitHub commit search returned incomplete results; keeping the previous snapshot');
    return result;
  }

  // 1. Owned public repositories.
  const repositories = [];
  for (let page = 1; ; page++) {
    if (page > 20) throw new Error('Repository pagination safety limit reached');
    const values = await get(`/users/${login}/repos?type=owner&sort=full_name&per_page=100&page=${page}`);
    if (!Array.isArray(values)) throw new Error('GitHub returned an unexpected repository list');
    repositories.push(...values.filter(repo => !repo.private && repo.owner?.login?.toLowerCase() === login.toLowerCase()));
    if (values.length < 100) break;
  }

  // 2. Commits authored by this account: last 30 days, and the all-time total.
  const commits = new Map();
  for (let page = 1; page <= 10; page++) {
    const result = await search(`author:${login} author-date:>=${isoDay(start)}`, page, 100);
    for (const item of result.items) {
      const date = item.commit?.author?.date;
      if (!date || new Date(date) < start || new Date(date) > end) continue;
      commits.set(item.sha, { sha: item.sha, day: isoDay(date), repository: item.repository?.full_name ?? '', date: new Date(date).toISOString() });
    }
    if (result.items.length < 100) break;
  }
  const commitsAllTime = (await search(`author:${login}`, 1, 1)).total_count;

  const daily = Array.from({ length: DAYS }, (_, index) => {
    const date = new Date(start); date.setUTCDate(date.getUTCDate() + index);
    const day = isoDay(date);
    return { day, commits: [...commits.values()].filter(commit => commit.day === day).length };
  });
  // Day streak: consecutive days with at least one commit, ending today
  // (or yesterday, if today has no commit yet).
  let index = daily.length - 1;
  if (daily[index].commits === 0) index--;
  let streak = 0;
  while (index >= 0 && daily[index].commits > 0) { streak++; index--; }
  const latest = [...commits.values()].sort((a, b) => b.date.localeCompare(a.date))[0] ?? null;

  // 3. Language bytes (GitHub Linguist) of owned public non-fork repositories.
  //    Cached per repository and refetched only when the repository was pushed again.
  const nextCache = {};
  const languages = {};
  for (const repo of repositories) {
    if (repo.fork || !repo.language) continue;
    const cached = languageCache[repo.name];
    let bytes = cached?.pushedAt === repo.pushed_at ? cached.bytes : null;
    if (!bytes) {
      bytes = await get(`/repos/${encodeURIComponent(login)}/${encodeURIComponent(repo.name)}/languages`);
      if (!bytes || typeof bytes !== 'object' || Array.isArray(bytes)) throw new Error('GitHub returned unexpected language data');
    }
    nextCache[repo.name] = { pushedAt: repo.pushed_at, bytes };
    for (const [language, n] of Object.entries(bytes)) {
      if (Number.isSafeInteger(n) && n > 0) languages[language] = (languages[language] ?? 0) + n;
    }
  }

  const metrics = {
    schemaVersion: 2, login, observedAt: end.toISOString(),
    window: { since: start.toISOString(), until: end.toISOString(), timezone: 'UTC', days: DAYS },
    scope: 'Commits authored by this account in public repositories found by GitHub commit search (default branches; includes automated daily snapshots). Languages: GitHub Linguist bytes of owned public non-fork repositories.',
    totals: {
      repositories: repositories.length,
      forks: repositories.filter(repo => repo.fork).length,
      stars: repositories.reduce((n, repo) => n + (repo.stargazers_count ?? 0), 0),
      commitsAllTime,
      commits30d: commits.size,
      activeDays30d: daily.filter(day => day.commits > 0).length,
      streakDays: streak
    },
    latestCommit: latest ? { day: latest.day, repository: latest.repository } : null,
    languages, daily, sources: [...new Set(sources.map(s => s.replace(/\/repos\/[^/]+\/[^/]+\/languages$/, '/repos/{owner}/{repo}/languages')))]
  };
  return { metrics, languageCache: nextCache };
}

export function topLanguages(languages, slots = LANGUAGE_SLOTS) {
  const total = Object.values(languages).reduce((s, n) => s + n, 0);
  return Object.entries(languages)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, slots)
    .map(([name, bytes]) => ({ name, bytes, share: total ? bytes / total : 0, color: languageColor(name) }));
}

export function renderPanels(config, metrics) {
  const { background, ink, accent, dim, paper } = config.palette;
  const day = metrics.observedAt.slice(0, 10);
  const dayNumber = Math.floor(Date.parse(`${day}T00:00:00Z`) / 86400000);
  const status = STATUS_LINES[dayNumber % STATUS_LINES.length];
  const frame = (title, subtitle, body, height = 380) => `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="${height}" viewBox="0 0 1200 ${height}" role="img" aria-label="${esc(title)}"><title>${esc(title)}</title><rect width="1200" height="${height}" rx="18" fill="${background}"/><rect x="1.5" y="1.5" width="1197" height="${height - 3}" rx="17" fill="none" stroke="${accent}" stroke-opacity=".35"/><g font-family="'Segoe UI', system-ui, -apple-system, sans-serif" fill="${ink}"><text x="42" y="56" font-size="28" font-weight="700">${esc(title)}</text><text x="42" y="86" font-size="15" fill="${dim}">${esc(subtitle)}</text>${body}<text x="42" y="${height - 22}" font-size="13" fill="${dim}">snapshot ${esc(metrics.observedAt.replace('T', ' ').slice(0, 16))} UTC · public GitHub data · ${esc(metrics.login)}</text></g></svg>`;

  const t = metrics.totals;
  const tiles = [
    ['DAY STREAK', t.streakDays], ['COMMITS / 30D', fmt(t.commits30d)], ['ACTIVE DAYS / 30D', `${t.activeDays30d}/30`],
    ['PUBLIC REPOS', fmt(t.repositories)], ['TOTAL COMMITS', fmt(t.commitsAllTime)]
  ];
  const tileWidth = 210, gap = 16;
  const latest = metrics.latestCommit ? `last commit ${metrics.latestCommit.day} · ${metrics.latestCommit.repository}` : 'no commits in the last 30 days';
  const today = frame(`${metrics.login} · mission log`, `> ${status}`,
    tiles.map(([label, value], i) => `<g transform="translate(${42 + i * (tileWidth + gap)} 112)"><rect width="${tileWidth}" height="170" rx="12" fill="${paper}"/><text x="18" y="40" font-size="14" fill="${dim}" letter-spacing="1">${label}</text><text x="18" y="120" font-size="${String(value).length > 5 ? 46 : 56}" font-weight="700" fill="${accent}">${esc(value)}</text>${i === 0 && t.streakDays > 0 ? `<circle cx="${tileWidth - 26}" cy="34" r="7" fill="${accent}"><animate attributeName="opacity" values="1;.25;1" dur="1.6s" repeatCount="indefinite"/></circle>` : ''}</g>`).join('') +
    `<text x="42" y="318" font-size="16">${esc(latest)}</text><text x="1158" y="318" font-size="13" text-anchor="end" fill="${dim}">total commits: all public repositories, GitHub commit search</text>`);

  const max = Math.max(1, ...metrics.daily.map(d => d.commits));
  const activity = frame('Thirty days in orbit', 'Commits authored by this account per UTC day · GitHub commit search · includes automated snapshots',
    metrics.daily.map((d, i) => {
      const h = d.commits ? Math.max(6, d.commits / max * 190) : 3;
      return `<g><rect x="${43 + i * 37}" y="${305 - h}" width="25" height="${h}" rx="4" fill="${d.commits ? accent : paper}"${d.commits ? '' : ` stroke="${dim}" stroke-opacity=".4"`}/><title>${esc(d.day)}: ${d.commits} commits</title>${i % 5 === 0 || i === metrics.daily.length - 1 ? `<text x="${43 + i * 37}" y="330" font-size="12" fill="${dim}">${d.day.slice(5)}</text>` : ''}</g>`;
    }).join('') + `<text x="1158" y="56" font-size="15" text-anchor="end" fill="${dim}">peak ${max} / day</text>`);

  // Language panel: one stacked strip plus 12 rows, every bar in its GitHub Linguist colour.
  const top = topLanguages(metrics.languages);
  const stripWidth = 1116;
  let offset = 0;
  const strip = top.map(l => { const w = l.share * stripWidth; const s = `<rect x="${42 + offset}" y="108" width="${Math.max(0, w)}" height="14" fill="${l.color}"><title>${esc(l.name)} ${(l.share * 100).toFixed(1)}%</title></rect>`; offset += w; return s; }).join('');
  const rows = top.map((l, i) => {
    const col = i % 3, row = Math.floor(i / 3);
    const x = 42 + col * 382, y = 166 + row * 58;
    const w = Math.max(4, l.share / top[0].share * 210);
    return `<circle cx="${x + 6}" cy="${y - 5}" r="6" fill="${l.color}"/><text x="${x + 20}" y="${y}" font-size="16">${esc(l.name)}</text><rect x="${x}" y="${y + 10}" width="${w}" height="14" rx="5" fill="${l.color}"/><text x="${x + w + 10}" y="${y + 23}" font-size="14" fill="${dim}">${(l.share * 100).toFixed(1)}%</text>`;
  }).join('');
  const languages = frame('Language constellation', `Top ${top.length} by code bytes in owned public non-fork repositories · GitHub Linguist colours · not skill level`,
    top.length ? `<rect x="42" y="108" width="${stripWidth}" height="14" rx="7" fill="${paper}"/>${strip}${rows}` : '<text x="42" y="180" font-size="20">No languages reported yet.</text>', 430);

  return { today, activity, languages };
}

export function renderReadmeBlock(config, metrics) {
  const v = encodeURIComponent(metrics.observedAt);
  return [
    config.readme.start,
    '<h2 align="center">Mission control</h2>',
    '<p align="center">',
    `  <img src="stats/today.svg?v=${v}" width="100%" alt="Mission log for ${esc(metrics.login)}: ${metrics.totals.streakDays}-day streak, ${metrics.totals.commits30d} commits in 30 days, ${metrics.totals.commitsAllTime} commits in total" />`,
    `  <img src="stats/activity.svg?v=${v}" width="100%" alt="Commits per day over the last 30 days" />`,
    `  <img src="stats/languages.svg?v=${v}" width="100%" alt="Top languages by code bytes in public repositories" />`,
    '</p>',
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

export async function saveMetrics(root, config, metrics, languageCache) {
  const output = path.join(root, config.output);
  await mkdir(output, { recursive: true });
  for (const [name, svg] of Object.entries(renderPanels(config, metrics))) await writeFile(path.join(output, `${name}.svg`), svg + '\n');
  const readme = path.join(root, 'README.md');
  const previous = await readFile(readme, 'utf8');
  const next = updateReadme(previous, config, metrics);
  if (next !== previous) await writeFile(readme, next);
  if (languageCache) await writeFile(path.join(output, 'language-cache.json'), JSON.stringify(languageCache, null, 1) + '\n');
  await writeFile(path.join(output, 'metrics.json'), JSON.stringify(metrics, null, 2) + '\n');
}
