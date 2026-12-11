---
name: deps-bump
description: Use when the user says "bump deps", "/deps-bump", "update dependencies", or asks to roll up open Dependabot PRs. Bumps every npm dependency and GitHub Action to its latest compatible version, folds all open dependency PRs into the result, and opens one superseding PR.
user-invocable: true
disable-model-invocation: true
argument-hint: "[--dry-run]"
---

# /deps-bump — One PR for every dependency bump

Produces a single branch and PR that is a **superset** of every open dependency
PR plus everything they missed. `--dry-run` stops after step 3 and reports the plan.

## 1. Branch

- Start from `origin/main` (`git fetch origin`), never from local `main` — it may
  carry unpushed release commits. Branch: `build/deps-bump`.
- Run `hex status` per the global hex rule before editing.

## 2. Inventory open dependency PRs

```bash
gh pr list --state open --json number,title,headRefName,author \
  -q '.[] | select(.headRefName | startswith("dependabot/"))'
gh pr diff <n>   # per PR: the exact version lines it changes
```

For each PR record the target version. A PR whose change is **already on
`origin/main`** is still listed — it gets closed by the new PR, not skipped.

## 3. Compute targets

**npm** — `npm outdated`, then for each package take the highest of
(`Latest`, every open PR's target), subject to the constraints below. Check
peers with `npm view <pkg>@<ver> peerDependencies` before taking a major.

**GitHub Actions** — `grep -rn 'uses:' .github/workflows`, then
`gh api repos/<owner>/<repo>/releases/latest -q .tag_name` per action.

Hold-backs (skip, and list each in the PR body with its reason):

- Every `ignore:` entry in `.github/dependabot.yml` — it documents a peer
  conflict (today: `@types/node >=25`, `typescript` majors). Re-check the
  stated upstream condition; drop the ignore entry only if it now holds.
- `@types/vscode` **range stays at the `engines.vscode` floor** — raise only the
  lockfile. A higher range fails `vsce package` ("@types/vscode greater than
  engines.vscode"). Dependabot gets this wrong; do not copy its range.
- Prerelease versions (`x.y.z-…`), even when the `latest` dist-tag points at one.
- Exact pins (no caret) stay exact pins at the new version.

## 4. Apply

```bash
npm install -D --save-exact=false <pkg>@^<ver> …  # out-of-range caret bumps
npm install -D --save-exact <pkg>@<ver> …        # out-of-range exact pins
npm update                                       # in-range bumps (lockfile)
```

Then raise each caret floor in `package.json` to the installed version by hand
and run `npm install` to resync. Never `npm update --save` here: the owner's
npm config sets `save-exact=true`, so it strips every caret. Diff
`package.json` and confirm only versions moved.

Check each `overrides` entry: drop it when the bumped parent now depends on
the overridden version itself (`npm view <parent>@<ver> dependencies`).

Actions: `release.yml` pins by commit SHA with a `# vX.Y.Z` comment — resolve
the SHA with `gh api repos/<o>/<r>/commits/<tag> -q .sha` and update both.
`ci.yml` uses tags; keep its existing style and precision.

## 5. Verify

`npm run check`, `npm run format:check` (a prettier bump may reformat — run
`npm run format` and keep it in the same commit), `npm run test:headless`,
`npm run package` (delete the `.vsix` after). `npm test` needs VS Code's
system libs; on a host without them (e.g. `libnspr4.so` missing) leave the
test run to CI and say so in the PR. A failure from one bump → revert just that bump, record it
as a hold-back with the error line, continue.

## 6. Commit & PR

One commit, Conventional: `build(deps): bump npm dependencies and actions`,
body = one line per bump `pkg a → b`. No `CHANGELOG.md` edit.

Push the branch, then:

```bash
gh pr create --base main --title "build(deps): bump npm dependencies and actions" --body …
```

Body: bump table, hold-backs with reasons, and one `Closes #<n>` line per
superseded PR so merging closes them. Report the PR link; never merge.
