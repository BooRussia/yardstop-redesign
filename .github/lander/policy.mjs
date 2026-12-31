/** Pure decision helpers for the Lander and main guard. No network, no git. */

export const BASE_BRANCH = process.env.LANDER_BASE_BRANCH || 'main';
export const HOLD_LABEL = 'do-not-land';
export const GUARD_MARK = '[main-guard]';
export const CI_WORKFLOW_NAME = 'CI';
export const CI_JOB_NAME = 'build';
export const RESCUE_PREFIX = 'rescued/';

export function isZeroSha(sha) {
  return !sha || /^0+$/.test(String(sha));
}

export function shortSha(sha) {
  return String(sha || '').slice(0, 12);
}

export function rescueBranchName(sha) {
  return `${RESCUE_PREFIX}${shortSha(sha)}`;
}

export function labelNames(labels) {
  if (!Array.isArray(labels)) return [];
  return labels.map((label) => (typeof label === 'string' ? label : label?.name)).filter(Boolean);
}

export function isGuardRevertCommit(commit) {
  const message = String(commit?.message || commit?.commit?.message || '');
  if (!message.includes(GUARD_MARK)) return false;
  const committerName = String(
    commit?.committerName || commit?.commit?.committer?.name || commit?.committer?.login || '',
  ).toLowerCase();
  const committerEmail = String(
    commit?.committerEmail || commit?.commit?.committer?.email || '',
  ).toLowerCase();
  const authorName = String(
    commit?.authorName || commit?.commit?.author?.name || commit?.author?.login || '',
  ).toLowerCase();
  const who = `${committerName} ${committerEmail} ${authorName}`;
  return who.includes('github-actions') || who.includes('github actions');
}

/**
 * A landing is a GitHub pull-request merge whose merge commit is the tip that arrived on main.
 * Direct pushes, local merges, and force-pushes do not match this.
 */
export function findLandingPr(afterSha, pulls) {
  if (!afterSha || !Array.isArray(pulls)) return null;
  return (
    pulls.find(
      (pr) =>
        pr &&
        pr.merged_at &&
        pr.base?.ref === BASE_BRANCH &&
        pr.merge_commit_sha === afterSha,
    ) || null
  );
}

export function classifyMainPush({ beforeSha, afterSha, forced, landingPr, commits }) {
  if (isZeroSha(afterSha)) {
    return { action: 'skip', reason: 'main-deleted-or-empty' };
  }
  if (isZeroSha(beforeSha)) {
    return { action: 'skip', reason: 'main-created' };
  }
  if (landingPr) {
    return { action: 'allow', reason: 'pr-landing', prNumber: landingPr.number };
  }
  const list = Array.isArray(commits) ? commits : [];
  if (list.length > 0 && list.every(isGuardRevertCommit)) {
    return { action: 'allow', reason: 'guard-revert' };
  }
  return {
    action: 'revert',
    reason: forced ? 'force-push-to-main' : 'direct-push-to-main',
  };
}

export function ciStateFromChecks(checkRuns, { jobName = CI_JOB_NAME } = {}) {
  const runs = (Array.isArray(checkRuns) ? checkRuns : []).filter((run) => run && run.name === jobName);
  if (runs.length === 0) return 'missing';
  const latest = [...runs].sort((a, b) => {
    const aTime = Date.parse(a.completed_at || a.started_at || 0);
    const bTime = Date.parse(b.completed_at || b.started_at || 0);
    return bTime - aTime;
  })[0];
  if (latest.status !== 'completed') return 'pending';
  if (latest.conclusion === 'success') return 'success';
  if (latest.conclusion === 'skipped' || latest.conclusion === 'neutral') return latest.conclusion;
  return latest.conclusion || 'failure';
}

export function prLandDecision({ draft, labels, ci, mergeable, base, state }) {
  if (state && state !== 'open') return { land: false, reason: 'not-open' };
  if (base && base !== BASE_BRANCH) return { land: false, reason: 'wrong-base' };
  if (draft) return { land: false, reason: 'draft' };
  if (labelNames(labels).includes(HOLD_LABEL)) return { land: false, reason: 'do-not-land' };
  if (ci !== 'success') return { land: false, reason: `ci-${ci || 'missing'}` };
  if (mergeable === false) return { land: false, reason: 'conflict' };
  if (mergeable == null) return { land: false, reason: 'mergeable-unknown' };
  return { land: true, reason: 'ready' };
}

export function shouldRevertFailedMainCi({ branch, conclusion, event, headSha, landingPr, headCommit }) {
  if (branch !== BASE_BRANCH) return { revert: false, reason: 'not-main' };
  if (conclusion !== 'failure' && conclusion !== 'timed_out' && conclusion !== 'startup_failure') {
    return { revert: false, reason: `ci-${conclusion || 'unknown'}` };
  }
  if (event && event !== 'push' && event !== 'workflow_dispatch') {
    return { revert: false, reason: `event-${event}` };
  }
  if (isGuardRevertCommit(headCommit || {})) {
    return { revert: false, reason: 'guard-revert-head' };
  }
  if (landingPr && landingPr.merge_commit_sha === headSha) {
    return { revert: true, reason: 'landing-ci-failed', prNumber: landingPr.number };
  }
  return { revert: false, reason: 'not-a-landing' };
}
