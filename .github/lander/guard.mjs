#!/usr/bin/env node
/**
 * Main guard: the free substitute for branch protection.
 * Direct pushes to main are rescued onto rescued/<sha> and reverted.
 * A landing whose CI fails on main is reverted too.
 * Never force-pushes. Never reverts its own reverts.
 */
import fs from 'node:fs';
import {
  BASE_BRANCH,
  GUARD_MARK,
  classifyMainPush,
  findLandingPr,
  isZeroSha,
  rescueBranchName,
  shouldRevertFailedMainCi,
} from './policy.mjs';
import {
  api,
  comment,
  configureGitBot,
  dryRun,
  ensureHoldLabel,
  git,
  paginate,
  pullsForCommit,
  repo,
  retry,
} from './github.mjs';

function log(message) {
  console.log(message);
}

function readEvent() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path) return {};
  return JSON.parse(fs.readFileSync(path, 'utf8'));
}

async function landingPrForSha(sha) {
  return retry(async () => findLandingPr(sha, pullsForCommit(sha)), { attempts: 5, delayMs: 2000 });
}

function commitsBetween(beforeSha, afterSha) {
  git(['fetch', 'origin', BASE_BRANCH]);
  if (!isZeroSha(beforeSha) && git(['cat-file', '-e', `${beforeSha}^{commit}`], { allowFail: true }) === null) {
    git(['fetch', 'origin', beforeSha], { allowFail: true });
  }
  if (git(['cat-file', '-e', `${afterSha}^{commit}`], { allowFail: true }) === null) {
    git(['fetch', 'origin', afterSha], { allowFail: true });
  }
  const range = isZeroSha(beforeSha) ? afterSha : `${beforeSha}..${afterSha}`;
  const raw = git(['log', '--format=%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%s', range], { allowFail: true });
  if (!raw) return [];
  return raw.split('\n').filter(Boolean).map((line) => {
    const [sha, authorName, authorEmail, committerName, committerEmail, subject] = line.split('\x1f');
    const message = git(['log', '-1', '--format=%B', sha]);
    return { sha, authorName, authorEmail, committerName, committerEmail, subject, message };
  });
}

function restoreTree(beforeSha, message) {
  configureGitBot();
  git(['read-tree', '-u', '--reset', beforeSha]);
  git(['commit', '-m', message]);
}

async function rescueAndRevert({ beforeSha, afterSha, reason, commits }) {
  const branch = rescueBranchName(afterSha);
  log(`Unauthorized update of ${BASE_BRANCH} (${reason}). Rescue ${afterSha} -> ${branch}`);

  if (dryRun()) {
    log('[dry-run] would push rescue branch, open a draft PR, and revert main');
    return;
  }

  if (!isZeroSha(beforeSha) && git(['cat-file', '-e', `${beforeSha}^{commit}`], { allowFail: true }) === null) {
    git(['fetch', 'origin', beforeSha]);
  }
  // Keep the original commit reachable, then revert main. The pull request branch
  // has to be a new commit on top of the reverted main: the unauthorized commit
  // itself is already in main's history, so GitHub would reject that PR with
  // "No commits between".
  const archive = `${branch}-commit`;
  git(['branch', '-f', archive, afterSha]);
  git(['push', 'origin', `refs/heads/${archive}:refs/heads/${archive}`]);

  git(['checkout', '-B', BASE_BRANCH, afterSha]);
  const revertMessage = [
    `revert: unauthorized push to main ${GUARD_MARK}`,
    '',
    `Reason: ${reason}.`,
    `Reverted tip: ${afterSha}.`,
    `Restored tree: ${beforeSha}.`,
    `Original commit preserved on branch ${archive}.`,
    'This revert was pushed normally. History was not rewritten.',
  ].join('\n');
  restoreTree(beforeSha, revertMessage);
  git(['push', 'origin', `HEAD:${BASE_BRANCH}`]);
  log(`Reverted ${BASE_BRANCH} to the tree of ${beforeSha}`);

  configureGitBot();
  git(['checkout', '-B', branch, `origin/${BASE_BRANCH}`]);
  git(['read-tree', '-u', '--reset', afterSha]);
  git(['commit', '-m', `rescue: unauthorized push ${afterSha} ${GUARD_MARK}`]);
  git(['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`]);

  ensureHoldLabel();
  const owner = repo().split('/')[0];
  const existing = paginate(`/repos/${repo()}/pulls?state=open&head=${owner}:${branch}&base=${BASE_BRANCH}`);
  let pr = existing[0];
  if (!pr) {
    const body = [
      `The main guard reverted a ${reason} of \`${afterSha}\`.`,
      '',
      'This pull request keeps that work so nothing is lost.',
      'It is labeled `do-not-land` so the Lander will not put it back on main.',
      '',
      'Commits that were on main:',
      ...commits.map((commit) => `- \`${commit.sha}\` ${commit.subject || ''}`.trim()),
    ].join('\n');
    const payload = {
      title: `Rescue unauthorized main push ${afterSha.slice(0, 12)}`,
      head: branch,
      base: BASE_BRANCH,
      body,
    };
    // Free private repos can reject draft pull requests with HTTP 422.
    pr = api(`/repos/${repo()}/pulls`, {
      method: 'POST',
      body: { ...payload, draft: true },
      allowFail: true,
    });
    if (!pr?.number) {
      log('Draft rescue pull request was rejected; opening a normal pull request instead');
      pr = api(`/repos/${repo()}/pulls`, {
        method: 'POST',
        body: payload,
        allowFail: true,
      });
    }
    if (!pr?.number) log('Could not open a rescue pull request; the rescue branch is still pushed');
  }
  if (pr?.number) {
    api(`/repos/${repo()}/issues/${pr.number}/labels`, {
      method: 'POST',
      body: { labels: ['do-not-land'] },
      allowFail: true,
    });
    log(`Rescue PR #${pr.number} from ${branch}`);
  }
}

async function revertFailedLanding(headSha, landingPr, conclusion) {
  log(`CI on main concluded ${conclusion} after landing #${landingPr.number} (${headSha})`);
  if (dryRun()) {
    log('[dry-run] would revert the failed landing');
    return;
  }
  configureGitBot();
  git(['fetch', 'origin', BASE_BRANCH]);
  git(['checkout', '-B', BASE_BRANCH, `origin/${BASE_BRANCH}`]);
  const head = git(['rev-parse', 'HEAD']);
  if (head !== headSha) {
    log(`main moved to ${head}; not reverting stale landing ${headSha}`);
    return;
  }
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
  if (parents.length > 2) git(['revert', '--no-edit', '-m', '1', 'HEAD']);
  else git(['revert', '--no-edit', 'HEAD']);
  git([
    'commit',
    '--amend',
    '-m',
    `revert: landing of #${landingPr.number} failed CI on main ${GUARD_MARK}\n\nCI conclusion: ${conclusion}. Main was restored without a force-push.`,
  ]);
  git(['push', 'origin', `HEAD:${BASE_BRANCH}`]);

  const pr = api(`/repos/${repo()}/pulls/${landingPr.number}`);
  comment(
    landingPr.number,
    [
      `The main guard reverted this landing because CI on main concluded **${conclusion}**.`,
      '',
      'GitHub cannot reopen a merged pull request. The head branch was left in place; open a new pull request after the fix.',
    ].join('\n'),
  );
  const reopened = api(`/repos/${repo()}/pulls/${landingPr.number}`, {
    method: 'PATCH',
    body: { state: 'open' },
    allowFail: true,
  });
  if (reopened?.state === 'open') return;
  if (!pr.head?.ref) return;
  const branch = api(`/repos/${repo()}/branches/${encodeURIComponent(pr.head.ref)}`, { allowFail: true });
  if (!branch) return;
  const owner = repo().split('/')[0];
  const open = paginate(`/repos/${repo()}/pulls?state=open&head=${owner}:${pr.head.ref}&base=${BASE_BRANCH}`);
  if (open.length > 0) return;
  api(`/repos/${repo()}/pulls`, {
    method: 'POST',
    body: {
      title: pr.title,
      head: pr.head.ref,
      base: BASE_BRANCH,
      body: `Replacement for #${pr.number}, reverted after CI failed on main.`,
    },
    allowFail: true,
  });
}

async function handlePush(event) {
  const beforeSha = event.before || process.env.GUARD_BEFORE || '';
  const afterSha = event.after || process.env.GITHUB_SHA || '';
  const forced = Boolean(event.forced);
  log(`Push to ${BASE_BRANCH}: ${beforeSha} -> ${afterSha} forced=${forced}`);

  if (isZeroSha(afterSha) || isZeroSha(beforeSha)) {
    log('Skipping empty or created/deleted main ref');
    return;
  }

  const landingPr = await landingPrForSha(afterSha);
  const commits = commitsBetween(beforeSha, afterSha);
  const decision = classifyMainPush({ beforeSha, afterSha, forced, landingPr, commits });
  log(`Guard decision: ${decision.action} (${decision.reason})`);

  if (decision.action !== 'revert') return;
  await rescueAndRevert({ beforeSha, afterSha, reason: decision.reason, commits });
}

async function handleFailedMainCi(event) {
  const run = event.workflow_run || {};
  const headSha = run.head_sha || process.env.GITHUB_SHA;
  const branch = run.head_branch;
  const conclusion = run.conclusion;
  const trigger = run.event;
  log(`CI workflow_run on ${branch} ${headSha}: ${conclusion} (event=${trigger})`);

  git(['fetch', 'origin', BASE_BRANCH]);
  const headCommitMsg = git(['log', '-1', '--format=%B', headSha], { allowFail: true }) || '';
  const headCommitter = git(['log', '-1', '--format=%cn', headSha], { allowFail: true }) || '';
  const landingPr = await landingPrForSha(headSha);
  const decision = shouldRevertFailedMainCi({
    branch,
    conclusion,
    event: trigger,
    headSha,
    landingPr,
    headCommit: { message: headCommitMsg, committerName: headCommitter },
  });
  log(`Failed-CI decision: revert=${decision.revert} (${decision.reason})`);
  if (!decision.revert) return;
  await revertFailedLanding(headSha, landingPr, conclusion);
}

async function main() {
  const eventName = process.env.GITHUB_EVENT_NAME || process.env.GUARD_EVENT_NAME || '';
  const event = readEvent();
  if (eventName === 'workflow_run') {
    await handleFailedMainCi(event);
    return;
  }
  await handlePush(event);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
