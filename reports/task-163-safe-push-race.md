# Task 163: safe main push race demonstration

## Prior incident verification

The recorded task-140 incident is accurate:

- `14e1f3477f` is the task-140 merge into main.
- `cc0c1e6c69` has the pre-merge base `4748131100` as its only parent.
- Comparing `14e1f3477f` with `cc0c1e6c69` shows that the task-140 files, including `lib/sourceAliases.js`, `scripts/publish-source-aliases.js`, and the task-140 tests, were removed when the force push replaced the merge.

## New pattern

Both metadata workflows now use the same sequence:

```sh
git fetch --no-tags origin main
git rebase origin/main
if ! git merge-base --is-ancestor origin/main HEAD; then
  echo "Refusing to push: origin/main is not an ancestor of HEAD" >&2
  exit 1
fi
git push origin HEAD:main
```

Checkout uses `fetch-depth: 0` so the rebase has the full branch history.

## Local race demonstration

An isolated local bare repository was used. A local metadata commit was made from the base, then `origin/main` advanced with a separate reviewed commit before the metadata workflow's push.

Result:

```text
stale local base:       42d3ee472259654a96d96a533602cfce64f61bd7
local metadata commit:  64a8a988f08c075d2cd9e44802f95ba070abed5f
origin/main advanced to: e556f45eb62aecc32189b261222250e98faae40e
reviewed remote commit:  e556f45eb62aecc32189b261222250e98faae40e
rebased outgoing HEAD:  e9b3341c796ad2bb0118532b30c20f57bf51ac4e
target main after FF:    e9b3341c796ad2bb0118532b30c20f57bf51ac4e
ancestor guard:         PASS
reviewed commit kept:   YES
metadata on target:     PASS
```

Resulting history:

```text
* e9b3341 (HEAD -> main) chore: update source etags and failure counts [skip ci]
* e556f45 (origin/main, origin/HEAD) merge: reviewed change
* 42d3ee4 base
```

The reviewed commit remained in history, the generated metadata commit was rebased onto the advanced remote tip, and the target branch received both without overwriting the remote commit.
