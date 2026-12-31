import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyMainPush,
  ciStateFromChecks,
  findLandingPr,
  isGuardRevertCommit,
  prLandDecision,
  rescueBranchName,
  shouldRevertFailedMainCi,
} from './policy.mjs';

const landingSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const directSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const beforeSha = 'cccccccccccccccccccccccccccccccccccccccc';

const mergedPr = {
  number: 48,
  merged_at: '2026-12-31T11:48:35Z',
  merge_commit_sha: landingSha,
  base: { ref: 'main' },
};

test('GitHub PR merge onto main is an authorized landing', () => {
  const landingPr = findLandingPr(landingSha, [mergedPr]);
  assert.equal(landingPr.number, 48);
  const decision = classifyMainPush({
    beforeSha,
    afterSha: landingSha,
    forced: false,
    landingPr,
    commits: [],
  });
  assert.deepEqual(decision, { action: 'allow', reason: 'pr-landing', prNumber: 48 });
});

test('direct push to main is reverted', () => {
  const landingPr = findLandingPr(directSha, [mergedPr]);
  assert.equal(landingPr, null);
  const decision = classifyMainPush({
    beforeSha,
    afterSha: directSha,
    forced: false,
    landingPr,
    commits: [{ message: 'wip', committerName: 'Ada' }],
  });
  assert.equal(decision.action, 'revert');
  assert.equal(decision.reason, 'direct-push-to-main');
});

test('force-push to main is reverted', () => {
  const decision = classifyMainPush({
    beforeSha,
    afterSha: directSha,
    forced: true,
    landingPr: null,
    commits: [],
  });
  assert.equal(decision.action, 'revert');
  assert.equal(decision.reason, 'force-push-to-main');
});

test('guard revert commits are allowed and do not loop', () => {
  const revert = {
    message: 'revert: unauthorized push to main [main-guard]\n\nRestored main.',
    committerName: 'github-actions[bot]',
    committerEmail: '41898282+github-actions[bot]@users.noreply.github.com',
  };
  assert.equal(isGuardRevertCommit(revert), true);
  const decision = classifyMainPush({
    beforeSha,
    afterSha: directSha,
    forced: false,
    landingPr: null,
    commits: [revert],
  });
  assert.deepEqual(decision, { action: 'allow', reason: 'guard-revert' });
});

test('a human commit that only mentions the guard mark is still unauthorized', () => {
  assert.equal(
    isGuardRevertCommit({
      message: 'please ignore [main-guard]',
      committerName: 'Ada',
    }),
    false,
  );
});

test('PR associated with a commit is not enough unless it is the merge commit', () => {
  const prContainingCommit = {
    ...mergedPr,
    merge_commit_sha: landingSha,
  };
  assert.equal(findLandingPr(directSha, [prContainingCommit]), null);
});

test('lander holds drafts, the do-not-land label, and red CI', () => {
  assert.equal(prLandDecision({ draft: true, labels: [], ci: 'success', mergeable: true, base: 'main', state: 'open' }).land, false);
  assert.equal(
    prLandDecision({
      draft: false,
      labels: [{ name: 'do-not-land' }],
      ci: 'success',
      mergeable: true,
      base: 'main',
      state: 'open',
    }).reason,
    'do-not-land',
  );
  assert.equal(
    prLandDecision({ draft: false, labels: [], ci: 'failure', mergeable: true, base: 'main', state: 'open' }).land,
    false,
  );
  assert.equal(
    prLandDecision({ draft: false, labels: [], ci: 'success', mergeable: true, base: 'main', state: 'open' }).land,
    true,
  );
});

test('CI check named build must complete successfully', () => {
  assert.equal(ciStateFromChecks([]), 'missing');
  assert.equal(ciStateFromChecks([{ name: 'build', status: 'in_progress' }]), 'pending');
  assert.equal(
    ciStateFromChecks([{ name: 'build', status: 'completed', conclusion: 'success', completed_at: '2026-01-01T00:00:00Z' }]),
    'success',
  );
  assert.equal(
    ciStateFromChecks([{ name: 'vercel', status: 'completed', conclusion: 'success' }]),
    'missing',
  );
});

test('failed CI on a landing is reverted; failed CI on a guard revert is not', () => {
  assert.equal(
    shouldRevertFailedMainCi({
      branch: 'main',
      conclusion: 'failure',
      event: 'push',
      headSha: landingSha,
      landingPr: mergedPr,
      headCommit: { message: 'Title (#48)' },
    }).revert,
    true,
  );
  assert.equal(
    shouldRevertFailedMainCi({
      branch: 'main',
      conclusion: 'failure',
      event: 'push',
      headSha: directSha,
      landingPr: null,
      headCommit: {
        message: 'revert: landing failed CI [main-guard]',
        committerName: 'github-actions[bot]',
      },
    }).revert,
    false,
  );
});

test('rescue branch uses a short sha', () => {
  assert.equal(rescueBranchName(directSha), 'rescued/bbbbbbbbbbbb');
});
