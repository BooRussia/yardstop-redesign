#!/usr/bin/env node
/**
 * Lander: squash-merge green, non-draft PRs targeting main, one at a time.
 * After each landing, rebuild main. If that rebuild fails, revert the landing.
 */
import { execFileSync } from 'node:child_process';
import {
  BASE_BRANCH,
  CI_JOB_NAME,
  ciStateFromChecks,
  findLandingPr,
  prLandDecision,
} from './policy.mjs';
import {
  api,
  comment,
  configureGitBot,
  dryRun,
  ensureHoldLabel,
  git,
  listCheckRuns,
  paginate,
  pullsForCommit,
  repo,
  retry,
  sleep,
} from './github.mjs';

function log(message) {
  console.log(message);
}

function loadPr(number) {
  return api(`/repos/${repo()}/pulls/${number}`);
}

async function waitForMergeable(number) {
  return retry(
    async () => {
      const pr = loadPr(number);
      if (pr.mergeable === null || pr.mergeable === undefined) return null;
      return pr;
    },
    { attempts: 8, delayMs: 2000 },
  );
}

function runMainChecks() {
  log('Running the same checks CI runs, on the new main tip');
  execFileSync('bash', ['.github/lander/checks.sh'], { stdio: 'inherit' });
}

function dispatchCiOnMain() {
  try {
    execFileSync('gh', ['workflow', 'run', 'ci.yml', '--ref', BASE_BRANCH], {
      stdio: 'inherit',
      env: process.env,
    });
  } catch (error) {
    log(`Could not dispatch CI on main: ${error.message}`);
  }
}

async function reopenOrReplace(pr, reason) {
  const number = pr.number;
  comment(
    number,
    [
      `Lander reverted this landing because ${reason}.`,
      '',
      'GitHub cannot reopen a pull request after it has been merged, so this comment is the record.',
      pr.head?.ref
        ? `The head branch \`${pr.head.ref}\` was left in place. Open a new pull request from it after the fix.`
        : 'Open a new pull request after the fix.',
    ].join('\n'),
  );

  const reopened = api(`/repos/${repo()}/pulls/${number}`, {
    method: 'PATCH',
    body: { state: 'open' },
    allowFail: true,
  });
  if (reopened?.state === 'open') {
    log(`Reopened #${number}`);
    return;
  }

  if (!pr.head?.ref) return;
  const existing = paginate(`/repos/${repo()}/pulls?state=open&head=${repo().split('/')[0]}:${pr.head.ref}&base=${BASE_BRANCH}`);
  if (existing.length > 0) {
    log(`An open PR already exists for ${pr.head.ref}: #${existing[0].number}`);
    return;
  }
  const branch = api(`/repos/${repo()}/branches/${encodeURIComponent(pr.head.ref)}`, { allowFail: true });
  if (!branch) {
    log(`Head branch ${pr.head.ref} is gone; not opening a replacement PR`);
    return;
  }
  if (dryRun()) {
    log(`[dry-run] would open a replacement PR from ${pr.head.ref}`);
    return;
  }
  const created = api(`/repos/${repo()}/pulls`, {
    method: 'POST',
    body: {
      title: pr.title,
      head: pr.head.ref,
      base: BASE_BRANCH,
      body: `Replacement for #${number}, which the Lander reverted after CI failed on main.\n\n${reason}`,
    },
    allowFail: true,
  });
  if (created?.number) log(`Opened replacement PR #${created.number}`);
}

async function revertLanding(mergeSha, pr, reason) {
  log(`Reverting landing ${mergeSha}: ${reason}`);
  if (dryRun()) {
    log('[dry-run] skip revert');
    return;
  }
  configureGitBot();
  git(['fetch', 'origin', BASE_BRANCH]);
  git(['checkout', '-B', BASE_BRANCH, `origin/${BASE_BRANCH}`]);
  const head = git(['rev-parse', 'HEAD']);
  if (head !== mergeSha) {
    throw new Error(`main is at ${head}, expected landing ${mergeSha}; refusing to revert a different tip`);
  }
  const parents = git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ');
  if (parents.length > 2) {
    git(['revert', '--no-edit', '-m', '1', 'HEAD']);
  } else {
    git(['revert', '--no-edit', 'HEAD']);
  }
  git(['commit', '--amend', '-m', `revert: landing of #${pr.number} failed CI on main [main-guard]\n\n${reason}\n\nThe Lander restored main to the previous tree. No force-push.`]);
  git(['push', 'origin', `HEAD:${BASE_BRANCH}`]);
  await reopenOrReplace(pr, reason);
}

async function landOne(prSummary) {
  const pr = (await waitForMergeable(prSummary.number)) || loadPr(prSummary.number);
  const ci = ciStateFromChecks(listCheckRuns(pr.head.sha), { jobName: CI_JOB_NAME });
  const decision = prLandDecision({
    draft: pr.draft,
    labels: pr.labels,
    ci,
    mergeable: pr.mergeable,
    base: pr.base?.ref,
    state: pr.state,
  });
  log(`#${pr.number} ${pr.title}: ${decision.reason} (ci=${ci}, draft=${pr.draft}, mergeable=${pr.mergeable})`);
  if (!decision.land) return false;

  if (dryRun()) {
    log(`[dry-run] would squash-merge #${pr.number}`);
    return false;
  }

  api(`/repos/${repo()}/pulls/${pr.number}/merge`, {
    method: 'PUT',
    body: {
      merge_method: 'squash',
      commit_title: `${pr.title} (#${pr.number})`,
    },
  });

  const merged = await retry(async () => {
    const fresh = loadPr(pr.number);
    return fresh.merged ? fresh : null;
  });
  if (!merged?.merge_commit_sha) {
    throw new Error(`Merged #${pr.number} but merge_commit_sha is missing`);
  }
  log(`Squash-merged #${pr.number} as ${merged.merge_commit_sha}`);

  git(['fetch', 'origin', BASE_BRANCH]);
  git(['checkout', '-B', BASE_BRANCH, merged.merge_commit_sha]);
  dispatchCiOnMain();

  try {
    runMainChecks();
    log(`Main is green after landing #${pr.number}`);
  } catch (error) {
    await revertLanding(merged.merge_commit_sha, merged, error.message);
  }
  return true;
}

async function main() {
  ensureHoldLabel();

  const eventName = process.env.GITHUB_EVENT_NAME || '';
  if (eventName === 'workflow_run') {
    const conclusion = process.env.WORKFLOW_RUN_CONCLUSION || '';
    const branch = process.env.WORKFLOW_RUN_HEAD_BRANCH || '';
    if (branch !== BASE_BRANCH && conclusion && conclusion !== 'success') {
      log(`CI on ${branch} concluded ${conclusion}; nothing to land from that run`);
    }
  }

  const open = paginate(`/repos/${repo()}/pulls?state=open&base=${BASE_BRANCH}&sort=created&direction=asc`);
  log(`Open PRs targeting ${BASE_BRANCH}: ${open.map((pr) => `#${pr.number}`).join(', ') || '(none)'}`);

  let landed = 0;
  for (const summary of open) {
    const didLand = await landOne(summary);
    if (didLand) landed += 1;
    await sleep(1000);
  }
  log(`Lander finished; landed ${landed} pull request(s)`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
