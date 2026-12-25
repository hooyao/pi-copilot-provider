import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const REPOSITORY = "hooyao/pi-copilot-provider";
const publicPaths = new Set([".gitignore", "README.md", "AGENTS.md", "LICENSE", "package.json", "package-lock.json",
  "index.ts", "credits.ts", "core.mjs", "catalog.mjs", "config.mjs", "oauth.mjs", "auth.mjs", "pi-package.mjs", "scripts/model-sync.mjs", "scripts/ship-pr.mjs",
  "tests/core.test.mjs", "tests/catalog.test.mjs", "tests/maintenance.test.mjs", "tests/config.test.mjs", "tests/oauth.test.mjs",
  "tests/native.test.mjs", "tests/credits.test.mjs", "tests/auth.test.mjs", "tests/cli/README.md", "tests/cli/cli-smoke.mjs", "tests/cli/stub-fetch.mjs",
  ".agents/skills/copilot-model-sync/SKILL.md", ".agents/skills/ship-pr/SKILL.md"]);
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const shaPattern = /^[a-f\d]{40}$/u;
const copilotAuthors = new Set(["copilot", "copilot-pull-request-reviewer", "copilot-pull-request-reviewer[bot]"]);
const secretPattern = /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/u;
const fail = message => { throw new Error(message); };
const json = value => { try { return JSON.parse(value); } catch { fail("Command returned invalid JSON; no readiness verdict is available."); } };
const split = value => value.split("\0").filter(Boolean);

export function isPublicPath(path) { return publicPaths.has(path); }
export function containsSecret(text) { return secretPattern.test(text); }
export function createRunner(cwd = process.cwd()) {
  return (command, args) => {
    try { return execFileSync(command, args, { cwd, encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (error) {
      const failure = new Error(`${command} command failed. Inspect authentication, repository access, and command availability before retrying.`);
      // Only use this privately to distinguish an absent release from an API outage.
      failure.notFound = /\brelease not found\b/iu.test(String(error.stderr ?? ""));
      throw failure;
    }
  };
}

export function checkLocal(run = createRunner()) {
  const remote = run("git", ["remote", "get-url", "origin"]).trim();
  if (!/^(?:https:\/\/github\.com\/|git@github\.com:)hooyao\/pi-copilot-provider(?:\.git)?$/u.test(remote)) fail("Origin must identify hooyao/pi-copilot-provider without embedded credentials.");
  const head = run("git", ["rev-parse", "HEAD"]).trim();
  if (!shaPattern.test(head)) fail("Git HEAD is invalid.");
  const tracked = split(run("git", ["ls-files", "-z"]));
  const staged = split(run("git", ["diff", "--cached", "--name-only", "-z"]));
  const deleted = new Set(split(run("git", ["diff", "--cached", "--name-only", "--diff-filter=D", "-z"])));
  const unsafePaths = [...new Set([...tracked, ...staged.filter(path => !deleted.has(path))].filter(path => !isPublicPath(path)))];
  if (unsafePaths.length) fail(`Non-public paths are tracked or staged: ${unsafePaths.join(", ")}. Unstage/remove them from the commit without deleting local data.`);
  // Scan both committed and staged bytes: a worktree edit must not hide an indexed secret.
  for (const path of tracked) {
    const deleted = run("git", ["diff", "--cached", "--name-only", "--diff-filter=D", "-z", "--", path]);
    if (!deleted && containsSecret(run("git", ["show", `:${path}`]))) fail(`Credential-like content in indexed ${path}; remove it before sharing.`);
  }
  const manifest = json(run("git", ["show", "HEAD:package.json"]));
  if (!versionPattern.test(manifest.version)) fail("Committed package version must be X.Y.Z.");
  return { repository: REPOSITORY, head, branch: run("git", ["branch", "--show-current"]).trim(),
    version: manifest.version, staged, clean: !run("git", ["status", "--porcelain"]).trim() };
}

function classifyCi(checks) {
  if (!Array.isArray(checks)) fail("PR checks are missing from the API response.");
  if (!checks.length) return "none";
  const state = checks.map(check => check.__typename === "StatusContext" ? check.state :
    check.status !== "COMPLETED" ? "PENDING" : check.conclusion);
  if (state.some(value => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "STARTUP_FAILURE"].includes(value))) return "fail";
  if (state.every(value => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(value))) return "pass";
  return "pending";
}

/** Contract: only an immutable current-head review can clear the Copilot gate. */
export function evaluatePr(pr, reviewData, acknowledgedReview) {
  if (!shaPattern.test(pr?.headRefOid) || !["OPEN", "MERGED", "CLOSED"].includes(pr.state)) fail("Incomplete PR response.");
  const threads = reviewData?.reviewThreads, reviews = reviewData?.reviews;
  if (!Array.isArray(threads?.nodes) || !Array.isArray(reviews?.nodes) || threads.pageInfo?.hasNextPage !== false || reviews.pageInfo?.hasNextPage !== false) fail("Review response is incomplete or paginated. Read all pages before making a merge decision.");
  const current = reviews.nodes.filter(review => copilotAuthors.has((review.author?.login ?? "").toLowerCase()) && review.commit?.oid === pr.headRefOid && review.state !== "PENDING")
    .sort((a, b) => (a.databaseId ?? 0) - (b.databaseId ?? 0)).at(-1);
  const body = current?.body ?? "";
  const positiveFinding = /(?:found|identified|generated|suppressed)\s+(?:\*\*)?[1-9]\d*(?:\*\*)?\s+(?:issues?|findings?|comments?)|(?:suppressed|previously.missed|additional)\s+(?:review\s+)?(?:issues?|findings?|comments?)|(?:\*\*)?[1-9]\d*(?:\*\*)?\s+(?:suppressed|previously.missed|additional)\s+(?:review\s+)?(?:issues?|findings?|comments?)/iu.test(body);
  const cleanBody = !body.trim() || /generated\s+(?:\*\*)?0(?:\*\*)?\s+comments?/iu.test(body) || /no (?:issues|findings|comments) (?:found|identified)/iu.test(body);
  const bodyNeedsRead = Boolean(current && !positiveFinding && !cleanBody && Number(acknowledgedReview) !== current.databaseId);
  const unresolved = threads.nodes.filter(thread => thread.isResolved !== true).length;
  const ci = classifyCi(pr.statusCheckRollup);
  const blockers = [];
  if (pr.state !== "OPEN") blockers.push(`state:${pr.state}`);
  if (pr.baseRefName !== "main") blockers.push("base-is-not-main");
  if (pr.isDraft) blockers.push("draft");
  if (pr.mergeStateStatus !== "CLEAN") blockers.push(`merge-state:${pr.mergeStateStatus}`);
  if (ci === "fail" || ci === "pending") blockers.push(`ci:${ci}`);
  if (pr.reviewDecision === "CHANGES_REQUESTED") blockers.push("changes-requested");
  if (!current) blockers.push("no-current-head-copilot-review");
  if (unresolved) blockers.push(`unresolved-threads:${unresolved}`);
  if (positiveFinding) blockers.push("review-body-findings");
  if (bodyNeedsRead) blockers.push("read-review-body");
  return { number: pr.number, url: pr.url, state: pr.state, head: pr.headRefOid, base: pr.baseRefName, ci, unresolved,
    copilotReview: current?.databaseId ?? null, bodyNeedsRead, bodyFindings: positiveFinding,
    readyToMerge: blockers.length === 0, blockers, mergeCommit: pr.mergeCommit?.oid ?? null };
}

export function getPrStatus(number, run = createRunner(), acknowledgedReview) {
  if (!/^\d+$/u.test(String(number)) || Number(number) < 1) fail("Supply a positive --pr number.");
  const pr = json(run("gh", ["pr", "view", String(number), "--repo", REPOSITORY, "--json",
    "number,url,state,headRefOid,baseRefName,mergeStateStatus,isDraft,reviewDecision,statusCheckRollup,mergeCommit"]));
  const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(first:100){pageInfo{hasNextPage}nodes{databaseId state body author{login}commit{oid}}}reviewThreads(first:100){pageInfo{hasNextPage}nodes{id isResolved}}}}}";
  const result = json(run("gh", ["api", "graphql", "-f", `query=${query}`, "-f", "owner=hooyao", "-f", "name=pi-copilot-provider", "-F", `number=${number}`]));
  if (result.errors?.length) fail("GitHub review query failed; no readiness verdict is available.");
  return evaluatePr(pr, result.data?.repository?.pullRequest, acknowledgedReview);
}

export function mergePr(number, { execute = false, acknowledgedReview } = {}, run = createRunner()) {
  const local = checkLocal(run), status = getPrStatus(number, run, acknowledgedReview);
  if (!local.clean || local.branch === "main" || local.head !== status.head) fail("Merge requires the clean reviewed feature-branch HEAD locally.");
  if (!status.readyToMerge) fail(`PR is blocked: ${status.blockers.join(", ")}.`);
  if (!execute) return { action: "merge", execute: false, ...status };
  run(process.execPath, ["--test", "tests/*.test.mjs"]);
  // Refresh after tests; --match-head-commit closes the race between this read and merge.
  const currentLocal = checkLocal(run);
  if (!currentLocal.clean || currentLocal.head !== local.head || currentLocal.branch !== local.branch) fail("Local branch changed during validation. Recheck before merging.");
  const latest = getPrStatus(number, run, acknowledgedReview);
  if (latest.head !== local.head || !latest.readyToMerge) fail("PR changed during validation. Recheck the new head.");
  run("gh", ["pr", "merge", String(number), "--repo", REPOSITORY, "--squash", "--match-head-commit", local.head]);
  return { action: "merge", execute: true, ...getPrStatus(number, run, acknowledgedReview) };
}

export function releasePr(number, version, { execute = false } = {}, run = createRunner()) {
  if (number === undefined) fail("Release requires --pr for the exact merged PR commit; every code change must go through a PR.");
  if (!versionPattern.test(version ?? "")) fail("Supply --version X.Y.Z; no implicit version bump is performed.");
  const local = checkLocal(run), status = getPrStatus(number, run);
  if (!local.clean || local.branch !== "main" || status.state !== "MERGED" || status.base !== "main" || status.mergeCommit !== local.head) fail("Release requires clean main at the exact merged PR commit targeting main.");
  if (local.version !== version) fail("Release version must match package.json on the merged commit. Bump it in the PR first.");
  const remoteMain = run("git", ["ls-remote", "origin", "refs/heads/main"]).trim().split(/\s/u)[0];
  if (remoteMain !== local.head) fail("Local main is not the current remote main. Pull with --ff-only and reassess the release commit.");
  const tag = `v${version}`;
  const remoteTags = run("git", ["ls-remote", "origin", `refs/tags/${tag}`, `refs/tags/${tag}^{}`]).trim().split(/\r?\n/u).filter(Boolean);
  const peeled = remoteTags.find(line => line.endsWith("^{}")) ?? remoteTags[0];
  if (peeled && peeled.split(/\s/u)[0] !== local.head) fail("Existing remote version tag points elsewhere; tags are immutable.");
  const localTags = run("git", ["tag", "--list", tag]).trim();
  if (localTags && run("git", ["rev-parse", `${tag}^{commit}`]).trim() !== local.head) fail("Existing local version tag points elsewhere; do not move it.");
  let release;
  try { release = json(run("gh", ["release", "view", tag, "--repo", REPOSITORY, "--json", "tagName,isDraft,url"])); }
  catch (error) { if (!error.notFound) throw error; }
  if (release && (!peeled || release.tagName !== tag)) fail("Existing release has no verified matching remote tag.");
  if (!execute || (release && !release.isDraft)) return { action: "release", execute, tag, head: local.head, existing: Boolean(release), url: release?.url ?? null };
  run(process.execPath, ["--test", "tests/*.test.mjs"]);
  const currentLocal = checkLocal(run);
  if (!currentLocal.clean || currentLocal.branch !== "main" || currentLocal.head !== local.head ||
      run("git", ["ls-remote", "origin", "refs/heads/main"]).trim().split(/\s/u)[0] !== local.head) fail("Main changed during validation. Recheck before publication.");
  if (!localTags && !peeled) run("git", ["tag", "-a", tag, local.head, "-m", `pi-copilot-provider ${version}`]);
  if (!peeled) run("git", ["push", "origin", `refs/tags/${tag}`]);
  // --verify-tag prevents GitHub from inventing a tag on a different commit.
  if (release?.isDraft) run("gh", ["release", "edit", tag, "--repo", REPOSITORY, "--draft=false"]);
  else run("gh", ["release", "create", tag, "--repo", REPOSITORY, "--verify-tag", "--title", `pi-copilot-provider ${version}`, "--generate-notes"]);
  const published = json(run("gh", ["release", "view", tag, "--repo", REPOSITORY, "--json", "tagName,isDraft,url"]));
  if (published.tagName !== tag || published.isDraft) fail("Release publication is incomplete; inspect remote state before retrying.");
  return { action: "release", execute: true, tag, head: local.head, existing: Boolean(release), url: published.url };
}

export function main(args = process.argv.slice(2), run = createRunner()) {
  if (args.includes("--help")) {
    console.log("Usage: node scripts/ship-pr.mjs [check | status --pr N | merge --pr N [--ack-review ID] [--execute] | release --pr N --version X.Y.Z [--execute]]\nDefault is local read-only check. Every code change requires a PR. Merge/release default to validation only; release requires the exact merged PR commit. No npm publishing.");
    return;
  }
  const command = args[0] ?? "check", options = {};
  for (let index = 1; index < args.length; index++) {
    if (args[index] === "--execute") options.execute = true;
    else if (["--pr", "--version", "--ack-review"].includes(args[index]) && args[index + 1] && !args[index + 1].startsWith("--")) options[args[index].slice(2)] = args[++index];
    else fail("Unknown or incomplete ship-pr option. Use --help.");
  }
  if (command === "check" && Object.keys(options).length) fail("check accepts no options.");
  if (!Object.keys(options).every(key => ({ status: ["pr", "ack-review"], merge: ["pr", "ack-review", "execute"], release: ["pr", "version", "execute"], check: [] }[command] ?? []).includes(key))) fail("Option does not apply to this action.");
  let result;
  if (command === "check") result = checkLocal(run);
  else if (command === "status") result = getPrStatus(options.pr, run, options["ack-review"]);
  else if (command === "merge") result = mergePr(options.pr, { execute: options.execute, acknowledgedReview: options["ack-review"] }, run);
  else if (command === "release") result = releasePr(options.pr, options.version, options, run);
  else fail("Unknown ship-pr action. Use --help.");
  console.log(JSON.stringify(result, null, 2));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
