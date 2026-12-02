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

const LEVEL_MAP = {
  NONE: 0,
  FIRST_QUARTILE: 1,
  SECOND_QUARTILE: 2,
  THIRD_QUARTILE: 3,
  FOURTH_QUARTILE: 4,
};

async function githubGraphQL(query, variables) {
  if (!token) throw new Error('GITHUB_TOKEN is not set for GraphQL.');
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub GraphQL ${response.status}: ${detail.slice(0, 300)}`);
  }
  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${payload.errors[0].message}`);
  }
  return payload.data;
}

async function getContributionCalendarFromHtml() {
  const response = await fetch(`https://github.com/users/${encodeURIComponent(username)}/contributions`, {
    headers: { 'User-Agent': 'harith-github-profile-graphics' },
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) {
    throw new Error(`GitHub contributions HTML ${response.status}`);
  }
  const html = await response.text();
  const countById = new Map();
  const tooltipRegex = /<tool-tip[^>]*for="([^"]+)"[^>]*>([^<]+)<\/tool-tip>/g;
  for (const match of html.matchAll(tooltipRegex)) {
    const [, id, text] = match;
    const numMatch = text.match(/(\d+)\s+contribution/);
    countById.set(id, numMatch ? Number(numMatch[1]) : 0);
  }

  const days = [];
  const dayRegex = /<td[^>]*data-date="(\d{4}-\d{2}-\d{2})"[^>]*>/g;
  for (const match of html.matchAll(dayRegex)) {
    const tag = match[0];
    const date = match[1];
    const levelMatch = tag.match(/data-level="(\d)"/);
    const idMatch = tag.match(/id="([^"]+)"/);
    const level = levelMatch ? Number(levelMatch[1]) : 0;
    const count = idMatch && countById.has(idMatch[1]) ? countById.get(idMatch[1]) : (level > 0 ? level : 0);
    days.push({ date, level, count });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));

  const weeks = [];
  let currentWeek = [];
  for (const day of days) {
    const dow = new Date(`${day.date}T00:00:00Z`).getUTCDay();
    if (dow === 0 && currentWeek.length > 0) {
      weeks.push(currentWeek);
      currentWeek = [];
    }
    currentWeek.push({ ...day, weekday: dow });
  }
  if (currentWeek.length > 0) weeks.push(currentWeek);

  const totalContributions = days.reduce((sum, d) => sum + d.count, 0);
  return { totalContributions, weeks, days };
}

async function getContributionCalendar() {
  if (token) {
    try {
      const data = await githubGraphQL(
        `query($login: String!) {
          user(login: $login) {
            contributionsCollection {
              contributionCalendar {
                totalContributions
                weeks {
                  contributionDays {
                    date
                    contributionCount
                    contributionLevel
                  }
                }
              }
            }
          }
        }`,
        { login: username },
      );
      const calendar = data?.user?.contributionsCollection?.contributionCalendar;
      if (calendar?.weeks?.length) {
        const weeks = calendar.weeks.map((week) =>
          week.contributionDays.map((day) => ({
            date: day.date,
            count: day.contributionCount,
            level: LEVEL_MAP[day.contributionLevel] ?? 0,
            weekday: new Date(`${day.date}T00:00:00Z`).getUTCDay(),
          })),
        );
        const days = weeks.flat();
        return {
          totalContributions: calendar.totalContributions,
          weeks,
          days,
        };
      }
    } catch (error) {
      console.warn(`GraphQL contribution fetch failed, falling back to public HTML: ${error.message}`);
    }
  }
  return getContributionCalendarFromHtml();
}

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

function computeContributionStats(calendar) {
  const { totalContributions, days } = calendar;
  let longestStreak = 0;
  let running = 0;
  for (const day of days) {
    if (day.count > 0) {
      running += 1;
      if (running > longestStreak) longestStreak = running;
    } else {
      running = 0;
    }
  }

  let currentStreak = 0;
  if (days.length > 0) {
    let idx = days.length - 1;
    // If today has 0 commits so far, check streak ending yesterday
    if (days[idx].count === 0 && idx > 0) {
      idx -= 1;
    }
    while (idx >= 0 && days[idx].count > 0) {
      currentStreak += 1;
      idx -= 1;
    }
  }

  const pace = (totalContributions / Math.max(1, days.length)).toFixed(1);
  const level = Math.max(1, Math.floor(Math.sqrt(totalContributions / 30)));
  return { totalContributions, currentStreak, longestStreak, pace, level };
}

function formatNextRunUtc(cronHour = 6, cronMinute = 23) {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), cronHour, cronMinute, 0));
  if (next <= now) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  const diffMinutes = Math.max(1, Math.round((next.getTime() - now.getTime()) / 60000));
  const hours = Math.floor(diffMinutes / 60);
  const mins = String(diffMinutes % 60).padStart(2, '0');
  return `${hours}h ${mins}m`;
}

const snakeThemes = {
  dark: {
    bg: '#0d1117',
    border: 'none',
    title: '#e6edf3',
    muted: '#7d8590',
    divider: '#21262d',
    footer: '#484f58',
    live: '#39d353',
    levelText: '#a78bfa',
    snakeBody: '#a78bfa',
    headStart: '#c4b5fd',
    headEnd: '#8b5cf6',
    eye: '#0d1117',
    levels: ['#161b22', '#0e4429', '#006d32', '#26a641', '#39d353'],
  },
  light: {
    bg: '#ffffff',
    border: '#d0d7de',
    title: '#1f2328',
    muted: '#656d76',
    divider: '#d8dee4',
    footer: '#6e7781',
    live: '#1a7f37',
    levelText: '#7c3aed',
    snakeBody: '#8b5cf6',
    headStart: '#a78bfa',
    headEnd: '#7c3aed',
    eye: '#ffffff',
    levels: ['#ebedf0', '#9be9a8', '#40c463', '#30a14e', '#216e39'],
  },
};

function makeSnakeEatGraphSvg(calendar, themeName) {
  const t = snakeThemes[themeName];
  const stats = computeContributionStats(calendar);
  const weeks = calendar.weeks.slice(-53);
  const colStep = 19.7;
  const rowStep = 19.7;
  const cellSize = 16.5;
  const startX = 72.0;
  const startY = 138.0;
  const gridWidth = weeks.length * colStep;
  const snakeY = (startY + 3 * rowStep).toFixed(1);
  const snakeEndX = (startX + gridWidth - 3.2).toFixed(1);

  const squares = [];
  weeks.forEach((week, colIndex) => {
    const x = (startX + colIndex * colStep).toFixed(1);
    week.forEach((day) => {
      const y = (startY + day.weekday * rowStep).toFixed(1);
      const fill = t.levels[Math.min(4, Math.max(0, day.level))];
      squares.push(`<rect x="${x}" y="${y}" width="${cellSize}" height="${cellSize}" rx="3" fill="${fill}"/>`);
    });
  });

  const tailSegments = Array.from({ length: 10 }, (_, index) => {
    const segX = (-19.7 * (index + 1)).toFixed(1);
    const opacity = (0.91 - index * 0.091).toFixed(2);
    return `<rect x="${segX}" y="0" width="${cellSize}" height="${cellSize}" rx="3.5" fill="${t.snakeBody}" opacity="${opacity}"/>`;
  }).join('');

  const borderRect = t.border !== 'none'
    ? `<rect x="0.5" y="0.5" width="1199" height="419" rx="12" fill="${t.bg}" stroke="${t.border}"/>`
    : `<rect width="1200" height="420" fill="${t.bg}"/>`;

  const nextRun = formatNextRunUtc(6, 23);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 420" width="1200" height="420" role="img" aria-label="Snake Eat Graph — ${escapeXml(username)}'s contribution graph">
<title>Snake Eat Graph — ${escapeXml(username)}</title>
<defs>
<clipPath id="sn-field-${themeName}"><rect x="${(startX - 2).toFixed(1)}" y="${(startY - 4).toFixed(1)}" width="${gridWidth.toFixed(1)}" height="142.7"/></clipPath>
<linearGradient id="sn-head-${themeName}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${t.headStart}"/><stop offset="1" stop-color="${t.headEnd}"/></linearGradient>
</defs>
${borderRect}
<text x="72" y="72" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif" font-size="26" font-weight="700" fill="${t.title}">contribution snake</text>
<text x="72" y="98" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="11" fill="${t.muted}" letter-spacing="3.5">EATING SQUARES · REBUILT DAILY AT 06:23 UTC</text>
<circle cx="1112" cy="64" r="4" fill="${t.live}"><animate attributeName="opacity" values="1;0.25;1" dur="2.4s" repeatCount="indefinite"/></circle>
<text x="1096" y="68" text-anchor="end" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="10" fill="${t.live}" letter-spacing="2.5">LIVE</text>
<g>${squares.join('')}</g>
<rect x="${(startX - 2).toFixed(1)}" y="${(startY - 2).toFixed(1)}" width="0" height="138.7" fill="${t.bg}">
<animate attributeName="width" values="0;${gridWidth.toFixed(1)}" dur="14s" repeatCount="indefinite"/>
</rect>
<g clip-path="url(#sn-field-${themeName})"><g>
<animateTransform attributeName="transform" type="translate" values="${startX},${snakeY};${snakeEndX},${snakeY}" dur="14s" repeatCount="indefinite"/>
${tailSegments}
<rect x="0" y="-1" width="18.5" height="18.5" rx="4.5" fill="url(#sn-head-${themeName})"/>
<circle cx="11" cy="5" r="1.6" fill="${t.eye}"/>
<circle cx="11" cy="12" r="1.6" fill="${t.eye}"/>
</g></g>
<line x1="72" y1="300" x2="1128" y2="300" stroke="${t.divider}" stroke-width="1"/>
<text x="72" y="328" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="9.5" fill="${t.muted}" letter-spacing="3">SCORE</text><text x="72" y="360" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="26" font-weight="700" fill="${t.title}">${stats.totalContributions.toLocaleString('en-US')}</text>
<text x="283" y="328" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="9.5" fill="${t.muted}" letter-spacing="3">STREAK</text><text x="283" y="360" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="26" font-weight="700" fill="${t.live}">${stats.currentStreak}d</text>
<text x="494" y="328" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="9.5" fill="${t.muted}" letter-spacing="3">LONGEST</text><text x="494" y="360" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="26" font-weight="700" fill="${t.title}">${stats.longestStreak}d</text>
<text x="705" y="328" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="9.5" fill="${t.muted}" letter-spacing="3">PACE</text><text x="705" y="360" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="26" font-weight="700" fill="${t.title}">${stats.pace}/day</text>
<text x="916" y="328" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="9.5" fill="${t.muted}" letter-spacing="3">LEVEL</text><text x="916" y="360" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="26" font-weight="700" fill="${t.levelText}">${stats.level}</text>
<g transform="translate(72,394)">
<text x="0" y="0" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="10" fill="${t.footer}" letter-spacing="2">LESS</text>
<rect x="44" y="-9" width="11" height="11" rx="2" fill="${t.levels[0]}"/><rect x="59" y="-9" width="11" height="11" rx="2" fill="${t.levels[1]}"/><rect x="74" y="-9" width="11" height="11" rx="2" fill="${t.levels[2]}"/><rect x="89" y="-9" width="11" height="11" rx="2" fill="${t.levels[3]}"/><rect x="104" y="-9" width="11" height="11" rx="2" fill="${t.levels[4]}"/>
<text x="126" y="0" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="10" fill="${t.footer}" letter-spacing="2">MORE</text>
<text x="186" y="0" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="10" fill="${t.footer}" letter-spacing="2">· GENERATED FOR @${escapeXml(username)} · GITHUB ACTIONS</text>
</g>
<text x="1128" y="398" text-anchor="end" font-family="ui-monospace, Menlo, Consolas, monospace" font-size="10" fill="${t.footer}" letter-spacing="2">NEXT RUN IN ${nextRun}</text>
</svg>`;
}

await mkdir(outputDir, { recursive: true });
const [repositories, calendar] = await Promise.all([
  getPublicRepositories(),
  getContributionCalendar(),
]);
const languages = await collectLanguages(repositories);

for (const [name, theme] of Object.entries(themes)) {
  await writeFile(`${outputDir}/stats-${name}.svg`, makeStatsSvg(repositories, languages, theme), 'utf8');
  await writeFile(`${outputDir}/languages-${name}.svg`, makeLanguagesSvg(languages, theme), 'utf8');
  await writeFile(`${outputDir}/snake-eat-graph-${name}.svg`, makeSnakeEatGraphSvg(calendar, name), 'utf8');
}

console.log(`Generated profile cards for ${username}: ${repositories.length} public non-fork repositories, ${languages.length} languages, ${calendar.totalContributions} contributions.`);
