---
name: ship-pr
description: Ship an intended change in this standalone Pi provider through a scoped public commit, GitHub PR, current-head Copilot review, CI, squash merge, and matching GitHub version release. Use for PR/review/merge/release requests; each external action follows the user's requested scope.
---

# Ship a provider change

Use `git`, authenticated `gh`, Node, and the repository helpers from this root.
There is no .NET build, OpenSpec prerequisite, bridge process, or npm publication.
The private package is installed from GitHub. A release is `vX.Y.Z`, matching
package.json on the exact commit being released.

## Prepare an intended public change

Read AGENTS.md, the worktree, package version, and public/package allowlists.
Standard agents use AGENTS.md and the project-owned `.agents/skills/` entry
points directly. Keep these as the only public development-agent support.
Keep unrelated work intact and stage only intended paths explicitly. Credentials,
local settings, prompts, sessions, logs, and captures never belong in the diff.
Do not change git configuration, force-push, or sweep ignored files into a commit.

Run `npm test` and affected offline real-Pi acceptance (`npm run test:cli` or the
relevant scenario). Protocol/client changes require the path-specific evidence
described in `copilot-model-sync`; an offline or unavailable live run must be
identified honestly in the PR. Bump package.json before review if this change
will be released, and update an existing lockfile consistently.

```powershell
node scripts/ship-pr.mjs check
git diff --cached --stat
git diff --cached
```

The check reads local Git state, validates origin, public tracked/indexed paths,
and obvious token/private-key content without printing secret values. It does
not stage, commit, push, or call GitHub. It is a bounded check, so inspect the
actual public diff and package contents too. If a legitimate new public path is
needed, update the explicit repository, package, and helper allowlists together.

Every code change must use a feature branch and a GitHub PR targeting main.
Never push code changes directly to main or bypass the PR requirement for a
release. Commit only this change,
push it, and open a PR with the concrete problem, resulting behavior, and
validation. Use `gh pr create --body-file <private-temporary-file>` for multiline
bodies. Creating a PR, requesting review, replying to comments, merging, and
releasing are external actions; perform only the parts the user authorized.

## Review the current head

Request Copilot when review is requested:

```powershell
gh api -X POST repos/hooyao/pi-copilot-provider/pulls/<N>/requested_reviewers -f "reviewers[]=Copilot"
node scripts/ship-pr.mjs status --pr <N>
```

Status reads GitHub and reports current-head Copilot evidence, unresolved
threads, body findings, CI, and merge state. Failed API calls, truncated review
pages, missing current-head reviews, pending/red checks, drafts, or conflicting
merge state never become an all-clear. No configured CI is reported as `none`;
the merge helper still runs local tests and GitHub enforces branch protections.

Read each actual finding. Fix valid defects or explain why a finding is false,
reply in its thread and resolve it using `gh api graphql` with the thread's real
ID. Do not resolve a real defect without handling it. Body-only findings have no
thread to resolve: fix/refute them and request another review after pushing.
For an unfamiliar body that only asks for human review/evidence, read it once
and pass its numeric immutable ID with `--ack-review <ID>`; this cannot override
a detected positive finding. Acknowledging a review is not a compatibility test.

After each fix, rerun affected checks, push, re-request review, and re-read
status. Keep this finite workflow in the active task. Wait at most about a
minute between checks and independently inspect progress; a watcher is advisory.
Bound the loop to about five review rounds and two failed reviewer retries,
then report remaining findings or infrastructure blockers. Never infer review
completion from a timestamp, a bridge audit, or an older commit's review.

## Merge and release only on the verified commit

```powershell
node scripts/ship-pr.mjs merge --pr <N>
node scripts/ship-pr.mjs merge --pr <N> --execute
```

Without `--execute`, this only validates. Executing requires a clean local
feature branch at the reviewed PR head, reruns offline tests, rechecks current
status, and uses `--match-head-commit` for squash merge. Resume by reading status:
if already merged, continue to main instead of attempting another merge.

Switch to main and pull with `--ff-only`, then validate the release:

```powershell
git switch main
git pull --ff-only origin main
node scripts/ship-pr.mjs release --pr <N> --version <X.Y.Z>
node scripts/ship-pr.mjs release --pr <N> --version <X.Y.Z> --execute
```

The release requires clean main at the PR's exact merge commit, equal to remote
main, with the requested committed package version. If main advanced, reassess
the intended release rather than tagging an earlier commit or moving a tag.
The `--pr` argument is mandatory. A direct-main release cannot bypass the PR
requirement; prepare and merge the intended change through its authorized PR
workflow first. Creating a PR does not authorize its merge or release.

Execution runs the offline suite, rechecks main, creates an annotated `vX.Y.Z`
tag only when absent, pushes only that tag, and creates a GitHub release with
`--verify-tag` and generated notes. Existing local/remote tags must resolve to
the exact commit. A matching existing public release returns its URL without
republishing; a matching draft is finalized. After interruption, rerun the same
command to reconstruct state, never delete/recreate a tag or use force. API
failures are not treated as absent releases. No npm publish command is used.

Report the PR/release URLs, version, exact commit, evidence and any remaining
limitations. If review or publication was outside the user's scope, deliver the
prepared change and its checks without taking that external action.
