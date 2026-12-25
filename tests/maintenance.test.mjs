import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareCatalog, installedPi } from "../scripts/model-sync.mjs";
import { findPiPackage, loadPi } from "../pi-package.mjs";
import { checkLocal, evaluatePr, getPrStatus, mergePr, releasePr, isPublicPath, containsSecret, createRunner } from "../scripts/ship-pr.mjs";

// Contract: inspection is credential-free with fixtures, reports exact endpoint
// and visibility differences, and never claims a client compatibility pass.
const row = (id, endpoint = "/responses", visible = true) => ({ id, name: id,
  supported_endpoints: [endpoint], model_picker_enabled: visible,
  capabilities: { type: "chat", supports: { streaming: true, reasoning_effort: ["low", "high"] },
    limits: { max_context_window_tokens: 100000, max_output_tokens: 4096 } } });
const head = "a".repeat(40), other = "b".repeat(40);
function reviewData(overrides = {}) {
  return { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
    reviews: { pageInfo: { hasNextPage: false }, nodes: [{ databaseId: 12, author: { login: "copilot-pull-request-reviewer" },
      state: "COMMENTED", commit: { oid: head }, body: "Copilot generated 0 comments." }] }, ...overrides };
}
function pr(overrides = {}) {
  return { number: 3, url: "https://github.com/hooyao/pi-copilot-provider/pull/3", headRefOid: head,
    state: "OPEN", baseRefName: "main", isDraft: false, reviewDecision: "APPROVED", mergeStateStatus: "CLEAN",
    statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }], ...overrides };
}

/** Fake git/gh assert command semantics and never call a real service. */
function fakeCommands(overrides = {}) {
  const state = { head, remoteHead: head, branch: "main", version: "0.2.0", dirty: false,
    tracked: ["package.json", "core.mjs"], staged: [], deleted: [], localTag: null, remoteTag: null, release: null,
    pr: pr(), review: reviewData(), ...overrides };
  const calls = [];
  const run = (command, args) => {
    calls.push([command, [...args]]);
    const key = args.join(" ");
    if (command === process.execPath) { state.onTests?.(state); return "tests passed"; }
    if (command === "git") {
      if (key === "remote get-url origin") return "https://github.com/hooyao/pi-copilot-provider.git\n";
      if (key === "rev-parse HEAD") return state.head;
      if (key === "ls-files -z") return state.tracked.join("\0") + "\0";
      if (key === "diff --cached --name-only -z") return state.staged.join("\0");
      if (key === "diff --cached --name-only --diff-filter=D -z") return state.deleted.join("\0");
      if (key.startsWith("diff --cached --name-only --diff-filter=D")) return state.deleted.includes(args.at(-1)) ? args.at(-1) : "";
      if (key === "show HEAD:package.json") return JSON.stringify({ version: state.version });
      if (key.startsWith("show :")) return state.indexedSecret ?? "public source";
      if (key === "branch --show-current") return state.branch;
      if (key === "status --porcelain") return state.dirty ? " M core.mjs\n" : "";
      if (key === "ls-remote origin refs/heads/main") return `${state.remoteHead}\trefs/heads/main\n`;
      if (key.startsWith("ls-remote origin refs/tags/")) return state.remoteTag ? `${other}\trefs/tags/v0.2.0\n${state.remoteTag}\trefs/tags/v0.2.0^{}\n` : "";
      if (key === "tag --list v0.2.0") return state.localTag ? "v0.2.0" : "";
      if (key === "rev-parse v0.2.0^{commit}") return state.localTag;
      if (args[0] === "tag" && args[1] === "-a") { state.localTag = args[3]; return ""; }
      if (key === "push origin refs/tags/v0.2.0") { state.remoteTag = state.localTag; return ""; }
    }
    if (command === "gh") {
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify(state.pr);
      if (args[0] === "api" && args[1] === "graphql") {
        if (state.apiError) throw new Error("simulated API unavailable");
        return JSON.stringify({ data: { repository: { pullRequest: state.review } } });
      }
      if (args[0] === "pr" && args[1] === "merge") { state.pr.state = "MERGED"; state.pr.mergeCommit = { oid: other }; return ""; }
      if (args[0] === "release" && args[1] === "view") {
        if (state.releaseError) throw state.releaseError;
        if (!state.release) { const error = new Error("missing release"); error.notFound = true; throw error; }
        return JSON.stringify(state.release);
      }
      if (args[0] === "release" && args[1] === "create") { state.release = { tagName: args[2], isDraft: false, url: "https://example.test/release" }; return ""; }
      if (args[0] === "release" && args[1] === "edit") { state.release.isDraft = false; return ""; }
    }
    throw new Error(`Unexpected fake command: ${command} ${key}`);
  };
  return { state, run, calls };
}
const mergedCommands = (overrides = {}) => fakeCommands({ pr: pr({ state: "MERGED", mergeCommit: { oid: head } }), ...overrides });
const mutations = calls => calls.filter(([command, args]) => command === "git" && ["push", "tag"].includes(args[0]) && args[1] !== "--list" || command === "gh" && ["merge", "create", "edit"].includes(args[1]));

test("catalog comparison distinguishes exact IDs, protocols, hidden selection and cache absence", () => {
  const report = compareCatalog({ data: [row("new-model"), row("hidden-model", "/v1/messages", false), row("unsupported", "/unknown")] },
    { picker: [{ id: "hidden-model" }], all: [{ id: "hidden-model", api: "openai-responses" }, { id: "old-cache" }] });
  assert.deepEqual(report.missing, ["new-model"]);
  assert.deepEqual(report.pickerMissing, ["new-model"]);
  assert.deepEqual(report.pickerUnexpected, ["hidden-model"]);
  assert.deepEqual(report.hidden, ["hidden-model"]);
  assert.deepEqual(report.absentFromCatalog, ["old-cache"]);
  assert.deepEqual(report.unsupported, ["unsupported"]);
  assert.equal(report.supported.find(model => model.id === "hidden-model").api, "anthropic-messages");
  assert.ok(report.changed[0].fields.includes("api"));
  assert.equal(report.compatibility, "UNVERIFIED");
});

test("offline fixture CLI emits differences without requiring Pi, network, or real credentials", () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-maintenance-"));
  try {
    const catalog = join(directory, "catalog.json"), exposed = join(directory, "exposed.json");
    writeFileSync(catalog, JSON.stringify({ data: [row("fixture-model")] }));
    writeFileSync(exposed, JSON.stringify({ picker: [], all: [] }));
    let output;
    try { execFileSync(process.execPath, ["scripts/model-sync.mjs", "check", "--catalog", catalog, "--exposed", exposed], { encoding: "utf8", env: { ...process.env, PI_COPILOT_TEST_PI_PACKAGE: "missing-pi-manifest", PI_OFFLINE: "1" } }); }
    catch (error) { assert.equal(error.status, 2); output = JSON.parse(error.stdout); }
    assert.deepEqual(output.missing, ["fixture-model"]);
    assert.equal(output.compatibility, "UNVERIFIED");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("invalid catalog or exposed fixtures fail rather than yielding an empty success", () => {
  assert.throws(() => compareCatalog({}, { picker: [], all: [] }), /invalid/u);
  assert.throws(() => compareCatalog({ data: [] }, { picker: [] }), /arrays/u);
  assert.throws(() => compareCatalog({ data: [] }, { picker: [], all: [{ id: "../private" }] }), /invalid/u);
});

test("Pi peer ranges retain the verified minimum without an upper version limit", () => {
  // Contract: installing a stable Pi release at or above 1.10.0 must not be
  // rejected by the extension's peer metadata because of its minor or major.
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const name of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
    assert.equal(manifest.peerDependencies[name], ">=1.10.0");
  }
});

test("Pi discovery finds the default Windows user npm install independently of Node's directory", () => {
  // Contract: a Program Files Node install can use the separate APPDATA npm
  // package location without reading npm configuration or credentials.
  const directory = mkdtempSync(join(tmpdir(), "pi-windows-npm-"));
  try {
    const appData = join(directory, "Roaming"), manifest = join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
    mkdirSync(join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent"), { recursive: true });
    writeFileSync(manifest, JSON.stringify({ version: "1.10.0" }));
    assert.equal(findPiPackage({ platform: "win32", env: { APPDATA: appData }, modulePaths: [], execPath: join(directory, "Program Files", "nodejs", "node.exe") }), manifest);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("Pi's public main accepts relative paths and rejects absolute paths or traversal", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-main-"));
  try {
    mkdirSync(join(directory, "dist"));
    writeFileSync(join(directory, "index.mjs"), "export const fixture = true;\n");
    writeFileSync(join(directory, "dist", "index.mjs"), "export const fixture = true;\n");
    const manifest = join(directory, "package.json");
    for (const main of ["index.mjs", "dist/index.mjs", "./dist/index.mjs"]) {
      writeFileSync(manifest, JSON.stringify({ type: "module", version: "1.10.0", main }));
      assert.equal((await loadPi(manifest)).agent.fixture, true, main);
    }
    for (const main of ["../index.mjs", "/index.mjs", "C:\\index.mjs", "file:///index.mjs", "dist/../index.mjs"]) {
      writeFileSync(manifest, JSON.stringify({ type: "module", version: "1.10.0", main }));
      await assert.rejects(loadPi(manifest), /public import entry/u, main);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("Pi peer loading accepts stable releases from the minimum onward through public import exports", async () => {
  // Contract: the verified minimum and later minor/major releases must load
  // without a require export; prereleases and older releases remain unsupported.
  const directory = mkdtempSync(join(tmpdir(), "pi-import-"));
  try {
    const ai = join(directory, "node_modules", "@earendil-works", "pi-ai");
    mkdirSync(join(ai, "dist", "providers"), { recursive: true });
    writeFileSync(join(directory, "index.mjs"), "export const fixture = true;\n");
    writeFileSync(join(ai, "package.json"), JSON.stringify({ type: "module", exports: {
      ".": { import: "./dist/index.mjs" }, "./providers/*": { import: "./dist/providers/*.mjs" },
    } }));
    writeFileSync(join(ai, "dist", "index.mjs"), "export const fixture = true;\n");
    writeFileSync(join(ai, "dist", "providers", "all.mjs"), "export const builtinProviders = () => [{ id: 'github-copilot' }];\n");
    for (const version of ["1.10.0", "1.11.0", "1.99.1", "2.0.0", "10.2.3", "2.0.0+build.1"]) {
      writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module", version, main: "./index.mjs" }));
      const loaded = await installedPi(join(directory, "package.json"));
      assert.equal(loaded.agent.fixture, true, version); assert.equal(loaded.ai.fixture, true, version);
      assert.equal(loaded.native.id, "github-copilot", version);
    }
    for (const version of ["0.99.0", "1.9.99", "1.10.0-rc.1", "2.0.0-rc.1", "invalid", "1.10.x", "1.10.0junk"]) {
      writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module", version, main: "./index.mjs" }));
      await assert.rejects(installedPi(join(directory, "package.json")), /requires Pi >=1\.10\.0/u, version);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("local check is read-only and refuses private paths and credential-like indexed bytes", () => {
  const fake = fakeCommands();
  assert.equal(checkLocal(fake.run).head, head);
  assert.ok(fake.calls.every(([command]) => command === "git"));
  assert.deepEqual(mutations(fake.calls), []);
  assert.throws(() => checkLocal(fakeCommands({ tracked: ["package.json", ".pi/auth.json"] }).run), /Non-public/u);
  const secret = "ghp_" + "S".repeat(36);
  assert.throws(() => checkLocal(fakeCommands({ indexedSecret: secret }).run), /Credential-like/u);
  assert.ok(containsSecret(secret));
  assert.ok(containsSecret("-----BEGIN " + "PRIVATE KEY-----"));
  assert.ok(!containsSecret("gho_OFFLINE_DUMMY"));
});

test("only standard agent instructions and the two intended skills are public", () => {
  // Contract: standard agent entry points stay public; retired development-agent
  // files and every unrecognized skill or local setting must be refused.
  for (const path of ["AGENTS.md", ".agents/skills/copilot-model-sync/SKILL.md", ".agents/skills/ship-pr/SKILL.md"]) {
    assert.ok(isPublicPath(path), path);
    assert.equal(checkLocal(fakeCommands({ tracked: [path] }).run).head, head);
  }
  for (const path of ["CLAUDE.md", ".claude/skills/copilot-model-sync/SKILL.md", ".claude/skills/ship-pr/SKILL.md",
    ".claude/settings.local.json", ".agents/settings.json", ".agents/skills/unknown/SKILL.md",
    ".agents/skills/ship-pr/settings.json"]) {
    assert.ok(!isPublicPath(path), path);
    assert.throws(() => checkLocal(fakeCommands({ tracked: [path] }).run), /Non-public/u, path);
    assert.throws(() => checkLocal(fakeCommands({ staged: [path] }).run), /Non-public/u, path);
  }
});

test("repository ignore rules expose standard entry points and keep unknown files and settings private", () => {
  const publicPaths = ["AGENTS.md", "auth.mjs", "pi-package.mjs", "tests/auth.test.mjs", ".agents/skills/copilot-model-sync/SKILL.md", ".agents/skills/ship-pr/SKILL.md"];
  const privatePaths = ["CLAUDE.md", ".claude/skills/copilot-model-sync/SKILL.md", ".claude/skills/ship-pr/SKILL.md",
    ".claude/settings.local.json", ".agents/settings.json", ".agents/skills/unknown/SKILL.md",
    ".agents/skills/ship-pr/settings.json", ".agents/skills/ship-pr/unknown.md", "unknown.md"];
  const ignored = execFileSync("git", ["check-ignore", "--no-index", "--stdin"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8", input: [...publicPaths, ...privatePaths].join("\n") + "\n",
  }).trim().split(/\r?\n/u);
  assert.deepEqual(ignored, privatePaths);
});

test("local public-path check permits retiring files only as staged deletions", () => {
  // Contract: removing a retired file from the index is safe; adding or editing
  // the same non-public file must still block the public commit.
  for (const path of ["CLAUDE.md", ".claude/skills/copilot-model-sync/SKILL.md", ".claude/skills/ship-pr/SKILL.md"]) {
    const deleted = fakeCommands({ staged: [path], deleted: [path] });
    assert.equal(checkLocal(deleted.run).head, head);
    assert.deepEqual(mutations(deleted.calls), []);
    assert.throws(() => checkLocal(fakeCommands({ staged: [path] }).run), /Non-public/u, path);
  }
});

test("only a current-head completed Copilot review can permit merge", () => {
  assert.equal(evaluatePr(pr(), reviewData()).readyToMerge, true);
  const stale = reviewData(); stale.reviews.nodes[0].commit.oid = other;
  assert.equal(evaluatePr(pr(), stale).readyToMerge, false);
  const pending = reviewData(); pending.reviews.nodes[0].state = "PENDING";
  assert.equal(evaluatePr(pr(), pending).readyToMerge, false);
  const impersonating = reviewData(); impersonating.reviews.nodes[0].author.login = "example-copilot-helper";
  assert.equal(evaluatePr(pr(), impersonating).readyToMerge, false);
  assert.equal(evaluatePr(pr({ statusCheckRollup: [] }), reviewData()).ci, "none");
});

test("unresolved threads, body findings, stale/incomplete queries and red/pending CI cannot clear merge", () => {
  const open = reviewData(); open.reviewThreads.nodes.push({ isResolved: false });
  assert.equal(evaluatePr(pr(), open).readyToMerge, false);
  const finding = reviewData(); finding.reviews.nodes[0].body = "Copilot found 2 issues and suppressed findings.";
  assert.equal(evaluatePr(pr(), finding, 12).readyToMerge, false);
  const pagination = reviewData(); pagination.reviews.pageInfo.hasNextPage = true;
  assert.throws(() => evaluatePr(pr(), pagination), /incomplete or paginated/u);
  for (const conclusion of ["FAILURE", "TIMED_OUT", null]) {
    assert.equal(evaluatePr(pr({ statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion }] }), reviewData()).readyToMerge, false);
  }
  assert.throws(() => getPrStatus(3, fakeCommands({ apiError: true }).run), /API unavailable/u);
});

test("manual-only review acknowledgement is pinned to its ID and does not dismiss positive findings", () => {
  const manual = reviewData(); manual.reviews.nodes[0].body = "Needs a closer look: please ask a human to inspect the evidence.";
  assert.equal(evaluatePr(pr(), manual).readyToMerge, false);
  assert.equal(evaluatePr(pr(), manual, 12).readyToMerge, true);
  assert.equal(evaluatePr(pr(), manual, 11).readyToMerge, false);
  manual.reviews.nodes[0].body += " Copilot found 1 issue.";
  assert.equal(evaluatePr(pr(), manual, 12).readyToMerge, false);
});

test("Markdown positive counts and suppressed findings cannot be acknowledged into a merge pass", () => {
  for (const body of ["Copilot generated **1** comment.", "Copilot identified **12** issues.", "Copilot suppressed **2** comments.", "Copilot generated 0 comments and **1** suppressed finding."]) {
    const data = reviewData(); data.reviews.nodes[0].body = body;
    const report = evaluatePr(pr(), data, 12);
    assert.equal(report.bodyFindings, true, body); assert.equal(report.readyToMerge, false, body);
  }
  const clean = reviewData(); clean.reviews.nodes[0].body = "Copilot generated **0** comments.";
  assert.equal(evaluatePr(pr(), clean).readyToMerge, true);
});

test("merge dry run makes no mutation; executing rechecks and pins the reviewed head", () => {
  const dry = fakeCommands({ branch: "feature" });
  assert.equal(mergePr(3, {}, dry.run).execute, false);
  assert.deepEqual(mutations(dry.calls), []);
  const execute = fakeCommands({ branch: "feature" });
  assert.equal(mergePr(3, { execute: true }, execute.run).state, "MERGED");
  const merge = execute.calls.find(([command, args]) => command === "gh" && args[1] === "merge");
  assert.ok(merge[1].includes("--match-head-commit"));
  assert.equal(merge[1].at(-1), head);
  const raced = fakeCommands({ branch: "feature", onTests: state => { state.pr.headRefOid = other; } });
  assert.throws(() => mergePr(3, { execute: true }, raced.run), /changed during/u);
  assert.deepEqual(mutations(raced.calls), []);
  const localRace = fakeCommands({ branch: "feature", onTests: state => { state.dirty = true; } });
  assert.throws(() => mergePr(3, { execute: true }, localRace.run), /Local branch changed/u);
  assert.deepEqual(mutations(localRace.calls), []);
});

test("release without a PR fails before any repository or network action", () => {
  // Contract: every code change goes through a PR, so no missing-PR release
  // may validate or publish directly from main, even with explicit execution.
  for (const execute of [false, true]) {
    const fake = mergedCommands();
    assert.throws(() => releasePr(undefined, "0.2.0", { execute }, fake.run), /requires --pr/u);
    assert.deepEqual(fake.calls, []);
  }
  assert.throws(() => execFileSync(process.execPath, ["scripts/ship-pr.mjs", "release", "--version", "0.2.0", "--execute"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }), error => {
    assert.equal(error.status, 1);
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /requires --pr/u);
    return true;
  });
});

test("merged PR release defaults to validation and requires version and exact remote main", () => {
  const fake = mergedCommands();
  assert.equal(releasePr(3, "0.2.0", {}, fake.run).execute, false);
  assert.deepEqual(mutations(fake.calls), []);
  for (const overrides of [{ dirty: true }, { branch: "feature" }, { remoteHead: other }, { version: "0.1.0" }]) {
    const invalid = mergedCommands(overrides);
    assert.throws(() => releasePr(3, "0.2.0", { execute: true }, invalid.run));
    assert.deepEqual(mutations(invalid.calls), []);
  }
  assert.throws(() => releasePr(3, "0.2.0-beta", {}, fake.run), /X.Y.Z/u);
});

test("PR release must point to the exact merged main commit", () => {
  assert.throws(() => releasePr(3, "0.2.0", {}, fakeCommands().run), /exact merged/u);
  assert.throws(() => releasePr(3, "0.2.0", {}, fakeCommands({ pr: pr({ state: "MERGED", mergeCommit: { oid: other } }) }).run), /exact merged/u);
  assert.throws(() => releasePr(3, "0.2.0", {}, mergedCommands({ pr: pr({ state: "MERGED", baseRefName: "other", mergeCommit: { oid: head } }) }).run), /exact merged/u);
  assert.equal(releasePr(3, "0.2.0", {}, fakeCommands({ pr: pr({ state: "MERGED", mergeCommit: { oid: head } }) }).run).head, head);
});

test("release execution creates an exact immutable tag and verifies the GitHub tag", () => {
  const fake = mergedCommands();
  const released = releasePr(3, "0.2.0", { execute: true }, fake.run);
  assert.equal(fake.state.localTag, head); assert.equal(fake.state.remoteTag, head);
  assert.equal(released.tag, "v0.2.0"); assert.equal(released.url, "https://example.test/release");
  const create = fake.calls.find(([command, args]) => command === "gh" && args[1] === "create");
  assert.ok(create[1].includes("--verify-tag"));
  assert.ok(!fake.calls.some(([command, args]) => command === "npm" || args.includes("--force")));
});

test("release safely resumes an existing matching tag, draft, or public release", () => {
  const tagged = mergedCommands({ remoteTag: head });
  releasePr(3, "0.2.0", { execute: true }, tagged.run);
  assert.ok(!mutations(tagged.calls).some(([command]) => command === "git"));
  const draft = mergedCommands({ remoteTag: head, release: { tagName: "v0.2.0", isDraft: true, url: "https://example.test/release" } });
  releasePr(3, "0.2.0", { execute: true }, draft.run);
  assert.ok(draft.calls.some(([command, args]) => command === "gh" && args[1] === "edit"));
  const complete = mergedCommands({ remoteTag: head, release: { tagName: "v0.2.0", isDraft: false, url: "https://example.test/release" } });
  assert.equal(releasePr(3, "0.2.0", { execute: true }, complete.run).existing, true);
  assert.deepEqual(mutations(complete.calls), []);
});

test("conflicting tags, API outages and main changes during tests never publish", () => {
  for (const overrides of [{ remoteTag: other }, { localTag: other }, { releaseError: new Error("API unavailable") }, { onTests: state => { state.remoteHead = other; } }, { onTests: state => { state.branch = "feature"; } }]) {
    const fake = mergedCommands(overrides);
    assert.throws(() => releasePr(3, "0.2.0", { execute: true }, fake.run));
    assert.deepEqual(mutations(fake.calls), []);
  }
});

test("command failures distinguish a missing release from repository/auth 404 without printing stderr", () => {
  const run = createRunner();
  for (const [message, notFound] of [["release not found", true], ["HTTP 404: Not Found (repository unavailable)", false], ["authentication required", false]]) {
    assert.throws(() => run(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(message)}); process.exit(1)`]), error => {
      assert.equal(error.notFound, notFound); assert.ok(!error.message.includes(message)); return true;
    });
  }
});

test("canonical standard instructions and skills are discoverable without retired agent files", () => {
  const retired = execFileSync("git", ["ls-files", "-z", "--", "CLAUDE.md", ".claude"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  });
  assert.equal(retired, "");
  const instructions = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
  assert.match(instructions, /\.agents\/skills\//u);
  assert.match(instructions, /Every code change must go through a feature branch and a GitHub pull request/u);
  assert.doesNotMatch(instructions, /CLAUDE\.md|\.claude\//iu);
  for (const [skill, script] of [["copilot-model-sync", "model-sync"], ["ship-pr", "ship-pr"]]) {
    const content = readFileSync(new URL(`../.agents/skills/${skill}/SKILL.md`, import.meta.url), "utf8");
    assert.ok(content.startsWith(`---\nname: ${skill}\n`) || content.startsWith(`---\r\nname: ${skill}\r\n`));
    assert.ok(content.includes(`scripts/${script}.mjs`));
    assert.doesNotMatch(content, /CLAUDE\.md|\.claude\//iu);
    const help = execFileSync(process.execPath, [`scripts/${script}.mjs`, "--help"], {
      cwd: new URL("../", import.meta.url), encoding: "utf8",
    });
    assert.match(help, /Usage:/u);
    if (skill === "ship-pr") {
      assert.match(content, /Every code change must use a feature branch and a GitHub PR targeting main/u);
      assert.match(help, /release --pr N/u);
      assert.doesNotMatch(help, /release \[--pr N\]/u);
    }
  }
});
