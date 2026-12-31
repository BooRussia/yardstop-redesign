# Agent rules

`main` is written only by the Lander. Read `LANDER.md` for the full loop.

- Never push to `main`. Never force-push any branch.
- Create a branch named `agent/<tool>/<short-topic>`.
- Commit on that branch, push it, and open a pull request targeting `main`.
- Leave the pull request ready for review. The Lander squash-merges it when CI is green.
- To hold a pull request, add the `do-not-land` label. Do not merge it yourself.

Before opening a pull request, run the same checks CI runs:

```bash
npm run build
npm run verify
node --test .github/lander/policy.test.mjs
```
