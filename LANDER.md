# Lander

This repository uses a free Lander loop modeled on a single writer to `main`. GitHub branch protection is not available on a free personal account for a private repo, so the guard is a GitHub Action instead of a ruleset.

## How it works

1. Agents and people open pull requests to `main`. They do not push `main`.
2. **CI** (`.github/workflows/ci.yml`) runs on every pull request and on pushes to `main`. CI runs the repo build and verify scripts. main and preview/yard-stop-review currently point at the same commit; the guard watches both.
3. **Lander** (`.github/workflows/lander.yml`) squash-merges a pull request when all of these are true: it targets `main`, it is not a draft, it does not have the `do-not-land` label, CI job `build` is green on the head commit, and GitHub reports it mergeable. Landings are serialized with the `main-writer` concurrency group. After a squash merge, the Lander rebuilds `main`. If that rebuild fails, it reverts the landing with a normal commit.
4. **Main guard** (`.github/workflows/main-guard.yml`) runs on every push to `main`. A tip that is the merge commit of a pull request is allowed. A direct push, a local merge pushed to `main`, or a force-push is rescued to `rescued/<sha>`, opened as a pull request labeled `do-not-land`, and reverted on `main`. The guard asks for a draft pull request and falls back to a normal one when GitHub rejects drafts. The guard never force-pushes, and it ignores its own `[main-guard]` revert commits so it cannot loop.

The first pull request that introduces this system is merged by the owner. After that, the Lander is the automatic writer.

This sentence is a live check that the Lander squash-merges a green pull request.

## Pause it

- Add the `do-not-land` label to a pull request, or leave the pull request as a draft.
- To pause every landing, disable the **Lander** workflow in the Actions tab. The guard can stay on.
- To pause the guard as well, disable **Main guard**.

## Copy it to another repo

Copy these paths:

- `.github/workflows/ci.yml`
- `.github/workflows/lander.yml`
- `.github/workflows/main-guard.yml`
- `.github/lander/`
- `AGENTS.md`
- `CLAUDE.md`
- `LANDER.md`

Then edit the CI commands in `ci.yml` and `land.mjs` so they match that repo. Keep the job name `build`, or update `CI_JOB_NAME` in `.github/lander/policy.mjs`.

## Required repository settings

On a free private repo these cannot be enforced with rulesets. Set them once:

1. Open **Settings → Actions → General**.
2. Under **Workflow permissions**, choose **Read and write permissions**.
3. Enable **Allow GitHub Actions to create and approve pull requests**.
4. Save.

Without those two settings the Lander cannot merge, and the guard cannot open rescue pull requests.

GitHub does not start a new `push` workflow when a workflow writes with `GITHUB_TOKEN`. The Lander therefore rebuilds `main` itself after each squash merge. A rescue pull request opened by the guard may show **Approve workflows to run**; approve that once if you want CI on the rescued branch.

To classify a commit the way the guard does:

```bash
GITHUB_REPOSITORY=BooRussia/yardstop-redesign node .github/lander/inspect.mjs <sha>
```
