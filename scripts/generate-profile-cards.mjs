import { mkdir, writeFile } from 'node:fs/promises';

const username = process.env.GITHUB_USERNAME || 'harith2255';
const outputDir = process.env.OUTPUT_DIR || 'dist';
const apiBase = 'https://api.github.com';
const token = process.env.GITHUB_TOKEN;
const headers = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'harith-github-profile-graphics',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
};

async function githubGet(url) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(25000) });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub API ${response.status} for ${url}: ${detail.slice(0, 300)}`);
  }
  return response.json();
}

async function getPublicRepositories() {
  const repositories = [];
  for (let page = 1; page <= 10; page += 1) {
    const batch = await githubGet(
      `${apiBase}/users/${encodeURIComponent(username)}/repos?type=owner&per_page=100&page=${page}&sort=updated`,
    );
    if (!Array.isArray(batch)) throw new Error('Unexpected GitHub repositories response.');
    repositories.push(...batch.filter((repo) => repo && repo.private === false && repo.fork === false));
    if (batch.length < 100) return repositories;
  }
  throw new Error('Repository listing exceeded 1,000 entries; refusing to publish partial language data.');
}

async function collectLanguages(repositories) {
  const totals = new Map();
  let nextIndex = 0;
  const workerCount = Math.min(4, Math.max(1, repositories.length));

  async function worker() {
    while (nextIndex < repositories.length) {
      const repo = repositories[nextIndex];
      nextIndex += 1;
      const languageUrl = repo.languages_url;
      if (!languageUrl) continue;
      const languages = await githubGet(languageUrl);
      for (const [language, bytes] of Object.entries(languages)) {
        if (Number.isFinite(bytes) && bytes > 0) {
          totals.set(language, (totals.get(language) || 0) + bytes);
        }
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return [...totals.entries()].sort((a, b) => b[1] - a[1]);
}

function escapeXml(value) {
  return String(value).replace(/[<>&"']/g, (character) => ({
    '<': '&lt;',
    '>': '&gt;',
    '&': '&amp;',
    '"': '&quot;',
    "'": '&apos;',
  })[character]);
}

const themes = {
  dark: {
    background: '#081426',
    card: '#0d1d33',
    border: '#203b58',
    text: '#eef6ff',
    muted: '#9bb2ca',
    accent: '#38bdf8',
    track: '#1b334d',
    secondary: '#8b5cf6',
  },
  light: {
    background: '#f7fbff',
    card: '#ffffff',
    border: '#d8e5f1',
    text: '#13283f',
    muted: '#526b84',
    accent: '#0284c7',
    track: '#e7eef5',
    secondary: '#7c3aed',
  },
};

function cardShell(title, subtitle, theme, height = 260) {
  return `
  <svg xmlns="http://www.w3.org/2000/svg" width="840" height="${height}" viewBox="0 0 840 ${height}" role="img" aria-label="${escapeXml(title)}">
    <rect x="1" y="1" width="838" height="${height - 2}" rx="20" fill="${theme.background}" stroke="${theme.border}" stroke-width="2"/>
    <rect x="1" y="1" width="838" height="${height - 2}" rx="20" fill="${theme.card}" opacity=".28"/>
    <rect x="34" y="30" width="5" height="34" rx="2.5" fill="${theme.accent}"/>
    <text x="56" y="49" fill="${theme.text}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="24" font-weight="700">${escapeXml(title)}</text>
    <text x="56" y="76" fill="${theme.muted}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="13">${escapeXml(subtitle)}</text>
  `;
}

function makeStatsSvg(repositories, languages, theme) {
  const stars = repositories.reduce((sum, repo) => sum + (repo.stargazers_count || 0), 0);
  const forks = repositories.reduce((sum, repo) => sum + (repo.forks_count || 0), 0);
  const metrics = [
    { label: 'PUBLIC REPOSITORIES', value: repositories.length, color: theme.accent },
    { label: 'STARS EARNED', value: stars, color: theme.secondary },
    { label: 'FORKS', value: forks, color: theme.accent },
    { label: 'LANGUAGES USED', value: languages.length, color: theme.secondary },
  ];
  let body = '';
  metrics.forEach((metric, index) => {
    const x = 38 + (index % 2) * 390;
    const y = 112 + Math.floor(index / 2) * 78;
    body += `
      <rect x="${x}" y="${y}" width="360" height="62" rx="12" fill="${theme.track}" opacity=".62"/>
      <rect x="${x}" y="${y}" width="4" height="62" rx="2" fill="${metric.color}"/>
      <text x="${x + 20}" y="${y + 24}" fill="${theme.muted}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="11" letter-spacing="1">${metric.label}</text>
      <text x="${x + 20}" y="${y + 49}" fill="${theme.text}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="23" font-weight="700">${metric.value.toLocaleString('en-US')}</text>
    `;
  });
  const date = new Date().toISOString().slice(0, 10);
  return `${cardShell('GitHub Overview', 'Public repository metrics · refreshed by GitHub Actions', theme, 300)}${body}
    <text x="802" y="282" text-anchor="end" fill="${theme.muted}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="10">Updated ${date}</text>
  </svg>`;
}

function makeLanguagesSvg(languageEntries, theme) {
  const totalBytes = languageEntries.reduce((sum, [, bytes]) => sum + bytes, 0);
  const top = languageEntries.slice(0, 6);
  const colors = {
    TypeScript: '#3178c6', JavaScript: '#d4b830', HTML: '#e34c26', CSS: '#563d7c',
    Python: '#3572a5', Java: '#b07219', Go: '#00add8', PHP: '#4f5d95', Ruby: '#701516',
    Shell: '#89e051', Vue: '#41b883', 'C#': '#178600', SCSS: '#c6538c', Rust: '#dea584',
  };
  let body = '';
  if (!top.length || totalBytes === 0) {
    body = `<text x="56" y="142" fill="${theme.muted}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="16">No public repository language data was returned.</text>`;
  } else {
    top.forEach(([name, bytes], index) => {
      const percentage = (bytes / totalBytes) * 100;
      const y = 115 + index * 31;
      const barWidth = Math.max(2, (percentage / 100) * 540);
      body += `
        <text x="56" y="${y + 13}" fill="${theme.text}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="13" font-weight="600">${escapeXml(name)}</text>
        <rect x="190" y="${y}" width="540" height="12" rx="6" fill="${theme.track}"/>
        <rect x="190" y="${y}" width="${barWidth.toFixed(2)}" height="12" rx="6" fill="${colors[name] || theme.accent}"/>
        <text x="778" y="${y + 11}" text-anchor="end" fill="${theme.muted}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="12">${percentage.toFixed(1)}%</text>
      `;
    });
  }
  const date = new Date().toISOString().slice(0, 10);
  return `${cardShell('Most Used Languages', 'Based on GitHub-reported language bytes across owned public, non-fork repositories', theme, 340)}${body}
    <text x="802" y="321" text-anchor="end" fill="${theme.muted}" font-family="Inter,Segoe UI,Arial,sans-serif" font-size="10">Updated ${date}</text>
  </svg>`;
}

await mkdir(outputDir, { recursive: true });
const repositories = await getPublicRepositories();
const languages = await collectLanguages(repositories);

for (const [name, theme] of Object.entries(themes)) {
  await writeFile(`${outputDir}/stats-${name}.svg`, makeStatsSvg(repositories, languages, theme), 'utf8');
  await writeFile(`${outputDir}/languages-${name}.svg`, makeLanguagesSvg(languages, theme), 'utf8');
}

console.log(`Generated profile cards for ${username}: ${repositories.length} public non-fork repositories, ${languages.length} languages.`);
