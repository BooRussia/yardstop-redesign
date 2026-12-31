#!/usr/bin/env node
/** Dry-run helper: classify a main tip the same way the guard does. */
import { classifyMainPush, findLandingPr } from './policy.mjs';
import { pullsForCommit, repo } from './github.mjs';

const afterSha = process.argv[2];
const beforeSha = process.argv[3] || 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
if (!afterSha) {
  console.error('usage: node .github/lander/inspect.mjs <afterSha> [beforeSha]');
  process.exit(1);
}
if (!process.env.GITHUB_REPOSITORY) process.env.GITHUB_REPOSITORY = 'BooRussia/Space-Fleet';

const pulls = pullsForCommit(afterSha);
const landingPr = findLandingPr(afterSha, pulls);
const decision = classifyMainPush({
  beforeSha,
  afterSha,
  forced: false,
  landingPr,
  commits: [],
});
console.log(JSON.stringify({ repo: repo(), afterSha, landingPr: landingPr && { number: landingPr.number, merge_commit_sha: landingPr.merge_commit_sha }, decision }, null, 2));
