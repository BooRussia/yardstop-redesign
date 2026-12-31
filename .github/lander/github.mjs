import { execFileSync } from 'node:child_process';

export function repo() {
  const value = process.env.GITHUB_REPOSITORY;
  if (!value) throw new Error('GITHUB_REPOSITORY is required');
  return value;
}

export function dryRun() {
  return process.env.LANDER_DRY_RUN === '1' || process.env.LANDER_DRY_RUN === 'true';
}

export function gh(args, { json = false, allowFail = false } = {}) {
  try {
    const out = execFileSync('gh', args, {
      encoding: 'utf8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!json) return out;
    return out ? JSON.parse(out) : null;
  } catch (error) {
    if (allowFail) return null;
    const stderr = error.stderr ? String(error.stderr) : error.message;
    throw new Error(`gh ${args.join(' ')} failed: ${stderr}`);
  }
}

export function git(args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, {
      encoding: 'utf8',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    if (allowFail) return null;
    const stderr = error.stderr ? String(error.stderr) : error.message;
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

export function api(path, { method = 'GET', body, allowFail = false } = {}) {
  const args = ['api', '-X', method, path];
  if (body !== undefined) {
    args.push('--input', '-');
    try {
      const out = execFileSync('gh', args, {
        encoding: 'utf8',
        env: process.env,
        input: JSON.stringify(body),
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      return out ? JSON.parse(out) : null;
    } catch (error) {
      const stderr = error.stderr ? String(error.stderr) : error.message;
      const stdout = error.stdout ? String(error.stdout) : '';
      const detail = `gh api ${method} ${path} failed: ${stderr} ${stdout}`.trim();
      if (allowFail) {
        console.error(detail);
        return null;
      }
      throw new Error(detail);
    }
  }
  return gh(args, { json: true, allowFail });
}

export function paginate(path) {
  const items = [];
  let page = 1;
  for (;;) {
    const join = path.includes('?') ? '&' : '?';
    const chunk = api(`${path}${join}per_page=100&page=${page}`);
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    items.push(...chunk);
    if (chunk.length < 100) break;
    page += 1;
  }
  return items;
}

export async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retry(fn, { attempts = 6, delayMs = 2000 } = {}) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    last = await fn(i);
    if (last) return last;
    await sleep(delayMs);
  }
  return last;
}

export function ensureHoldLabel() {
  const existing = api(`/repos/${repo()}/labels/do-not-land`, { allowFail: true });
  if (existing?.name) return;
  api(`/repos/${repo()}/labels`, {
    method: 'POST',
    body: {
      name: 'do-not-land',
      color: 'B60205',
      description: 'Hold: the Lander will not merge this pull request',
    },
    allowFail: true,
  });
}

export function comment(issueNumber, body) {
  if (dryRun()) {
    console.log(`[dry-run] comment on #${issueNumber}:\n${body}`);
    return;
  }
  api(`/repos/${repo()}/issues/${issueNumber}/comments`, {
    method: 'POST',
    body: { body },
  });
}

export function listCheckRuns(sha) {
  const data = api(`/repos/${repo()}/commits/${sha}/check-runs?per_page=100`);
  return data?.check_runs || [];
}

export function pullsForCommit(sha) {
  return api(`/repos/${repo()}/commits/${sha}/pulls`, { allowFail: true }) || [];
}

export function configureGitBot() {
  git(['config', 'user.name', 'github-actions[bot]']);
  git(['config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com']);
}
