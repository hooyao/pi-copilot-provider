import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findPiPackage } from "../../pi-package.mjs";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  assert(args[index + 1] && !args[index + 1].startsWith("--"), `${name} requires a value`);
  return args[index + 1];
}
const selfTest = args.includes("--self-test");
const installedPackage = findPiPackage();
const selectedCli = option("--pi", process.env.PI_SMOKE_CLI ??
  (installedPackage && join(dirname(installedPackage), "dist/bundle/cli.js")));
assert(selectedCli, "Install Pi 1.10.0 or newer, or supply --pi with its JavaScript CLI entry path.");
const pi = resolve(selectedCli);
let extension = resolve(option("--extension", join(repo, "index.ts")));
const model = option("--model", "gpt-6.1-sol");
const maxAttempts = Number(option("--max-attempts", "4"));
assert(Number.isInteger(maxAttempts) && maxAttempts >= 2 && maxAttempts <= 12, "--max-attempts must be 2..12");
assert(existsSync(pi), `Installed Pi CLI not found: ${pi}. Supply --pi with its JavaScript entry path.`);
const root = await mkdtemp(join(tmpdir(), "pi-copilot-provider-acceptance-"));
const dummyToken = "gho_OFFLINE_DUMMY";
const dummyAuth = { "pi-copilot-provider": { type: "oauth", access: dummyToken, refresh: "", expires: 4102444800000, oauthClientId: "Ov23liSD97ZYGfIEHAZE", issuer: "https://github.com", capiBaseUrl: "https://api.githubcopilot.com", credentialVersion: 1, catalogIdentity: "offline-synthetic-login" } };

// Contract: real Pi must dispatch each complete tool exactly once, preserve its
// native schemas and results, and show terminal failures without replaying any
// partially received output. Transient failures before output have a finite budget.
const scenarios = ["tool-task", "transient-retry", "retries-exhausted", "partial-text-eof", "partial-text-drop", "partial-tool-eof", "partial-tool-drop", "authentication-error", "quota-error", "refresh-rotation"];
const prompt = "Read numbers.txt with read. Calculate the sum and product. Write the sum as the first line of answer.txt with write. Use edit to add the product on the second line. Read answer.txt to verify it. Use separate tool calls and report the file contents.";

function parseJsonl(text) {
  return text.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
}
function assistantMessages(run) {
  return run.events.filter(event => event.type === "message_end" && event.message?.role === "assistant").map(event => event.message);
}
function textOf(message) {
  return Array.isArray(message?.content) ? message.content.filter(block => block.type === "text").map(block => block.text).join("\n") : "";
}
function validate(run) {
  assert.equal(run.timedOut, false, `${run.scenario}: real Pi timed out`);
  assert(!run.requests.some(request => request.kind === "blocked-network"), "Pi attempted a real socket");
  const catalogs = run.requests.filter(request => request.method === "GET" && request.url === "https://api.githubcopilot.com/models");
  assert.equal(catalogs.length, run.expectedCatalogCount ?? (run.onlineCatalog ? 1 : 0), "Startup must discover once, or use only the cache in offline mode");
  for (const request of catalogs) {
    if (run.scenario === "refresh-rotation") assert(request.authorizationMatches, "Bootstrap catalog must use the persisted renewed access token");
    else assert.equal(request.headers.authorization, `Bearer ${dummyToken}`);
    assert.equal(request.headers["copilot-integration-id"], "copilot-developer-cli");
  }
  const requests = run.requests.filter(request => request.kind === "inference");
  assert(requests.length > 0, "No inference request reached the offline transport");
  for (const request of requests) {
    const url = new URL(request.url);
    assert.equal(url.origin, "https://api.githubcopilot.com", "Requests must go directly to CAPI");
    if (run.scenario === "refresh-rotation") assert(request.authorizationMatches, "The next real Pi process used a stale or incorrect access token");
    else assert.equal(request.headers.authorization, `Bearer ${dummyToken}`, "Custom OAuth access must be sent as Bearer");
    assert.equal(request.headers["copilot-integration-id"], "copilot-developer-cli", "Custom application integration identity must be preserved");
    assert.equal(request.body.model, model);
    assert.equal(request.body.stream, true);
  }
  const outerRetries = run.events.filter(event => event.type === "auto_retry_start");
  const messages = assistantMessages(run);
  const last = messages.at(-1);
  assert(last, "Pi did not emit its final assistant message");
  assert(run.events.some(event => event.type === "agent_settled" && event.aborted === false), "Pi did not settle normally");
  if (run.scenario === "tool-task") {
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(last.stopReason, "stop");
    assert.equal(requests.length, 5, "Each tool must have its own response and a final completion");
    assert.equal(outerRetries.length, 0);
    const tools = run.events.filter(event => event.type === "tool_execution_end");
    assert.deepEqual(tools.map(event => event.toolName), ["read", "write", "edit", "read"]);
    assert(tools.every(event => event.isError === false), "Pi reported a failed tool dispatch");
    assert.equal(run.answer, run.expectedAnswer, "The real client must produce the required file contents");
    assert(textOf(last).includes(run.expectedAnswer.trim()), "Pi must report the actual final contents");
    assert(JSON.stringify(tools[0].result).includes(run.numbers.trim().split("\n")[0]), "Initial read output missing from the client's evidence");
    assert(JSON.stringify(tools.at(-1).result).includes(run.expectedAnswer.trim().split("\n")[1]), "Final read output missing from the client's evidence");
    const nativeTools = [
      ...requests[0].body.tools ?? [],
      ...(requests[0].body.input ?? []).filter(item => item.type === "additional_tools").flatMap(item => item.tools ?? []),
    ];
    for (const name of ["read", "write", "edit"]) {
      const tool = nativeTools.find(tool => tool.name === name || tool.function?.name === name);
      assert(tool, `${name} is missing from the native request tools`);
      assert((tool.parameters ?? tool.function?.parameters)?.properties?.path, `${name} lost its native path schema`);
    }
    for (let index = 1; index <= 4; index++) {
      assert(requests[index].body.input?.some(item => item.type === "function_call_output" && item.call_id === `call_${index}`), "Pi did not echo each matching executed tool output on its next turn");
    }
  } else if (run.scenario === "refresh-rotation") {
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(last.stopReason, "stop");
    assert.equal(requests.length, 1, "A successful renewed request must execute once");
    assert.equal(outerRetries.length, 0, "Credential renewal must not cause Pi to retry the agent turn");
    assert(textOf(last).includes("OFFLINE_REFRESH_COMPLETE"));
    const refreshes = run.requests.filter(request => request.kind === "refresh");
    assert.equal(refreshes.length, run.expectedRefreshCount, "Fresh credentials must be reused, near-expiry credentials renewed once");
    for (const request of refreshes) {
      assert.equal(request.method, "POST");
      assert(request.clientIdMatches, "Refresh must use the extension's default public OAuth application");
      assert(request.grantTypeMatches, "Refresh must use the refresh_token grant");
      assert(request.refreshMatches, "Refresh must consume the latest persisted refresh token");
      assert.equal(request.hasClientSecret, false, "A public OAuth application must not send a client secret");
    }
  } else if (run.scenario === "transient-retry") {
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(last.stopReason, "stop");
    assert.equal(requests.length, 2, "A single pre-output transient failure must recover with one retry");
    assert.equal(outerRetries.length, 0, "The provider should recover before Pi's outer retry layer");
    assert(textOf(last).includes("OFFLINE_RETRY_RECOVERED"));
  } else {
    assert.equal(last.stopReason, "error", "A failed stream or HTTP request must explicitly fail in the client's final message");
    assert(last.errorMessage?.trim(), "A failure must carry an actionable error message");
    assert.equal(outerRetries.length, 0, "Pi's outer retry must not replay a terminal provider failure");
    assert.equal(run.events.filter(event => event.type === "tool_execution_start").length, 0, "A partial tool call must never execute");
    assert.equal(run.unsafeFileExists, false, "An incomplete tool call wrote a file");
    if (run.scenario === "retries-exhausted") {
      assert(requests.length >= 2 && requests.length <= maxAttempts, `Retry budget exceeded: ${requests.length} requests`);
    } else assert.equal(requests.length, 1, "A terminal failure must not cause another request");
    if (run.scenario === "authentication-error") assert(/login|sign.?in|auth|credential/i.test(last.errorMessage), "Authentication failure lacks user guidance");
    if (run.scenario === "quota-error") assert(/quota|limit|capacity|usage/i.test(last.errorMessage), "Quota failure lacks an explicit reason");
    if (run.scenario.startsWith("partial-")) {
      assert(/incomplete|interrupted|unfinished|partial/i.test(last.errorMessage), "Interrupted output must give explicit guidance rather than a client dispatch failure");
      assert(!/toolcall_start content|not a tool call|incompatible payload/i.test(last.errorMessage), "The interrupted stream corrupted Pi's tool dispatch payload");
      assert(!last.content?.some(block => block.type === "toolCall"), "An unfinished tool call survived in the final error message");
      if (run.scenario.includes("text")) {
        assert(run.events.some(event => event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta" && event.assistantMessageEvent.delta.includes("OFFLINE_PARTIAL_CONTENT")), "The case did not deliver partial text to Pi");
        assert(textOf(last).includes("OFFLINE_PARTIAL_CONTENT"), "Pi lost the partial reply on failure");
      }
    }
  }
}

async function runScenario(scenario, mutation, fixture = {}) {
  fixture = { onlineCatalog: !selfTest && args.includes("--catalog-online"), ...fixture };
  const directory = join(root, fixture.phase ?? `${scenario}${mutation ? `-${mutation}` : ""}`);
  const agent = fixture.agent ?? join(directory, "agent");
  const cwd = join(directory, "work");
  await mkdir(agent, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const numbers = "17\n23\n41\n";
  const expectedAnswer = "81\n16031\n";
  await writeFile(join(cwd, "numbers.txt"), numbers);
  if (!fixture.reuseAuth) await writeFile(join(agent, "auth.json"), JSON.stringify(fixture.auth ?? (selfTest ? { "pi-copilot-provider": { type: "api_key", key: dummyToken } } : dummyAuth)));
  if (!selfTest && !fixture.onlineCatalog && !fixture.reuseAuth) {
    const c = (fixture.auth ?? dummyAuth)["pi-copilot-provider"];
    // A synthetic successful catalog cache makes --offline independent of the
    // shipped model list. Its binding uses dummy login metadata only.
    const etag = `pi-copilot-catalog-v1:${createHash("sha256").update(JSON.stringify([c.issuer, c.oauthClientId, c.capiBaseUrl, c.catalogIdentity ?? c.access])).digest("hex")}`;
    const cached = { id: model, name: model, type: "chat", api: "openai-responses", provider: "pi-copilot-provider", baseUrl: "https://api.githubcopilot.com", contextWindow: 1050000, maxTokens: 128000, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, copilotPickerVisible: true };
    await writeFile(join(agent, "models-store.json"), JSON.stringify({ "pi-copilot-provider": { models: [cached], checkedAt: Date.now(), etag } }));
  }
  if (!fixture.useDefaultApp) await writeFile(join(agent, "pi-copilot-provider.json"), JSON.stringify({ appId: "Ov23liSD97ZYGfIEHAZE" }));
  // Keep Pi's own retry active: disabling it would hide replay bugs.
  await writeFile(join(agent, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 10, maxAgentDelayMs: 50, provider: { maxRetries: 0, maxRetryDelayMs: 50 } }, compaction: { enabled: false }, quietStartup: true, packages: [] }));
  const requestsPath = join(directory, "requests.jsonl");
  await writeFile(requestsPath, "");
  const configPath = join(directory, "fixture.json");
  await writeFile(configPath, JSON.stringify({ scenario, mutation, model, catalogHidden: args.includes("--catalog-hidden"), sum: 81, expectedAnswer, requestsPath, ...fixture.transport }));
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP)$/i.test(name)));
  const env = { ...inherited, ...(fixture.onlineCatalog || args.includes("--offline-flag-only") ? {} : { PI_OFFLINE: "1" }), PI_SKIP_VERSION_CHECK: "1", PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: join(agent, "sessions"), PI_SMOKE_CONFIG: configPath, USERPROFILE: directory, HOME: directory, APPDATA: join(directory, "appdata"), LOCALAPPDATA: join(directory, "localappdata") };
  const cliArgs = ["--import", pathToFileURL(join(here, "stub-fetch.mjs")).href, pi, "--no-extensions", "--extension", extension, "--provider", "pi-copilot-provider", "--model", model, "--tools", "read,write,edit", "--no-session", ...(fixture.onlineCatalog ? [] : ["--offline"]), "--no-skills", "--no-mcp", "--no-context-files", "--no-prompt-templates", "--no-themes", "--print", "--mode", "json", prompt];
  const child = spawn(process.execPath, cliArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stdout = "", stderr = "", timedOut = false;
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, 30000);
  let exitCode;
  try {
    exitCode = await new Promise((resolveExit, reject) => { child.once("error", reject); child.once("close", resolveExit); });
  } finally { clearTimeout(timer); }
  await writeFile(join(directory, "stdout.jsonl"), stdout);
  await writeFile(join(directory, "stderr.txt"), stderr);
  let answer;
  try { answer = await readFile(join(cwd, "answer.txt"), "utf8"); } catch { /* absence is part of the verdict */ }
  const run = { scenario, directory, exitCode, timedOut, onlineCatalog: fixture.onlineCatalog, expectedCatalogCount: fixture.expectedCatalogCount, stdout, stderr, events: parseJsonl(stdout), requests: parseJsonl(await readFile(requestsPath, "utf8")), answer, numbers, expectedAnswer, expectedRefreshCount: fixture.expectedRefreshCount, unsafeFileExists: existsSync(join(cwd, "should-never-exist.txt")) };
  await writeFile(join(directory, "manifest.json"), JSON.stringify({ scenario, pi, extension, model, exitCode, timedOut, requestsPath, stdoutPath: join(directory, "stdout.jsonl"), stderrPath: join(directory, "stderr.txt"), answerPath: join(cwd, "answer.txt"), expectedAnswer, outerRetries: run.events.filter(event => event.type === "auto_retry_start").length }, null, 2));
  return run;
}

async function runRefreshRotation() {
  const bootstrapRotation = args.includes("--catalog-online");
  const defaultClientId = "Ov23liJaRejZAdLHtik4";
  const initialRefresh = "ghr_OFFLINE_INITIAL";
  const firstAccess = "gho_OFFLINE_ROTATED_ONE";
  const firstRefresh = "ghr_OFFLINE_ROTATED_ONE";
  const secondAccess = "gho_OFFLINE_ROTATED_TWO";
  const secondRefresh = "ghr_OFFLINE_ROTATED_TWO";
  const agent = join(root, "refresh-agent");
  // Stay within Pi's five-minute renewal window without racing CLI startup.
  const auth = { "pi-copilot-provider": { ...dummyAuth["pi-copilot-provider"], access: "gho_OFFLINE_NEAR_EXPIRED", refresh: initialRefresh, expires: Date.now() + (bootstrapRotation ? -1000 : 60000), refreshExpires: Date.now() + 86400000, oauthClientId: defaultClientId } };
  const phases = [];
  const first = await runScenario("refresh-rotation", undefined, { phase: "refresh-first-renewal", agent, auth, useDefaultApp: true, expectedCatalogCount: bootstrapRotation ? 1 : 0, expectedRefreshCount: 1, transport: { defaultClientId, allowRefresh: true, expectedRefresh: initialRefresh, expectedAccess: firstAccess, rotatedAccess: firstAccess, rotatedRefresh: firstRefresh } });
  validate(first);
  for (const property of ["clientIdMatches", "grantTypeMatches", "refreshMatches"]) {
    const invalid = structuredClone(first);
    invalid.requests.find(request => request.kind === "refresh")[property] = false;
    assert.throws(() => validate(invalid), undefined, `Refresh negative check did not fail: ${property}`);
  }
  const secret = structuredClone(first);
  secret.requests.find(request => request.kind === "refresh").hasClientSecret = true;
  assert.throws(() => validate(secret), undefined, "Refresh negative check admitted a client secret");
  const stale = structuredClone(first);
  stale.requests.find(request => request.kind === "inference").authorizationMatches = false;
  assert.throws(() => validate(stale), undefined, "Refresh negative check admitted a stale access token");
  phases.push(first.directory);
  async function readPersisted() {
    return JSON.parse(await readFile(join(agent, "auth.json"), "utf8"))["pi-copilot-provider"];
  }
  const persisted = await readPersisted();
  assert(persisted.access === firstAccess, "Pi did not persist the renewed access token");
  assert(persisted.refresh === firstRefresh, "Pi did not persist the rotated refresh token");
  assert(persisted.oauthClientId === defaultClientId, "Pi lost the default application's credential binding");
  assert(persisted.expires > Date.now() + 1800000, "Pi did not persist the renewed access expiry");
  assert(persisted.refreshExpires > Date.now() + 86400000, "Pi did not persist the renewed refresh expiry");
  const second = await runScenario("refresh-rotation", undefined, { phase: "refresh-fresh-process-reuse", agent, reuseAuth: true, useDefaultApp: true, expectedCatalogCount: 0, expectedRefreshCount: 0, transport: { defaultClientId, allowRefresh: false, expectedAccess: firstAccess } });
  validate(second);
  phases.push(second.directory);
  const reused = await readPersisted();
  assert(reused.access === firstAccess && reused.refresh === firstRefresh, "A fresh Pi process changed the rotated credential unexpectedly");
  reused.expires = Date.now() + (bootstrapRotation ? -1000 : 1000);
  await writeFile(join(agent, "auth.json"), JSON.stringify({ "pi-copilot-provider": reused }));
  const third = await runScenario("refresh-rotation", undefined, { phase: "refresh-second-renewal", agent, reuseAuth: true, useDefaultApp: true, expectedCatalogCount: 0, expectedRefreshCount: 1, transport: { defaultClientId, allowRefresh: true, expectedRefresh: firstRefresh, expectedAccess: secondAccess, rotatedAccess: secondAccess, rotatedRefresh: secondRefresh } });
  validate(third);
  phases.push(third.directory);
  const rotatedAgain = await readPersisted();
  assert(rotatedAgain.access === secondAccess && rotatedAgain.refresh === secondRefresh, "Pi did not persist the second rotated credential pair");
  if (existsSync(join(agent, "pi-copilot-provider.json"))) {
    const config = JSON.parse(await readFile(join(agent, "pi-copilot-provider.json"), "utf8"));
    assert(config.appId === undefined, "Refresh default-app acceptance accidentally supplied an application override");
  }
  return { scenario: "refresh-rotation", outcome: "PASS", processes: 3, refreshes: 2, requests: 3, outerRetries: 0, negativeChecks: 5, phases };
}

const results = [];
try {
  if (selfTest) {
    // A disposable native-provider reference tests the fixture, CLI isolation,
    // and verdict machinery before the product extension is available.
    extension = join(root, "reference-provider.ts");
    await writeFile(extension, `export default function(pi) { pi.registerProvider("pi-copilot-provider", { name: "Offline acceptance reference", baseUrl: "https://api.githubcopilot.com", apiKey: "${dummyToken}", api: "openai-responses", headers: { "Copilot-Integration-Id": "copilot-developer-cli" }, models: [{ id: "${model}", name: "Offline test", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 16384 }] }); }\n`);
    const success = await runScenario("tool-task");
    validate(success);
    results.push({ scenario: "reference-real-cli-tool-task", outcome: "PASS" });
    function rejects(label, run) {
      assert.throws(() => validate(run), undefined, `Negative check did not fail: ${label}`);
      results.push({ scenario: `negative-${label}`, outcome: "PASS (rejected)" });
    }
    const wrongAuth = structuredClone(success);
    wrongAuth.requests[0].headers.authorization = "Bearer wrong";
    rejects("wrong-bearer", wrongAuth);
    const wrongIntegration = structuredClone(success);
    wrongIntegration.requests[0].headers["copilot-integration-id"] = "vscode-chat";
    rejects("wrong-integration", wrongIntegration);
    const missingTool = structuredClone(success);
    missingTool.events = missingTool.events.filter(event => event.type !== "tool_execution_end" || event.toolName !== "edit");
    rejects("missing-client-tool-dispatch", missingTool);
    const replay = structuredClone(success);
    replay.events.push({ type: "auto_retry_start", attempt: 1 });
    rejects("outer-retry", replay);
    const wrongArguments = await runScenario("tool-task", "wrong-tool-arguments");
    rejects("real-cli-wrong-tool-arguments", wrongArguments);
    const silentPartial = { ...structuredClone(success), scenario: "partial-tool-eof", answer: undefined };
    rejects("silent-incomplete-stream", silentPartial);
    console.log("Harness self-test passed. Product acceptance remains unverified until --extension is run.");
  } else {
    assert(existsSync(extension), `Product extension not found: ${extension}`);
    const selected = option("--scenario", "all");
    assert(selected === "all" || scenarios.includes(selected), `Unknown scenario: ${selected}`);
    for (const scenario of selected === "all" ? scenarios : [selected]) {
      try {
        if (scenario === "refresh-rotation") results.push(await runRefreshRotation());
        else {
          const run = await runScenario(scenario);
          validate(run);
          results.push({ scenario, outcome: "PASS", requests: run.requests.filter(request => request.kind === "inference").length, outerRetries: run.events.filter(event => event.type === "auto_retry_start").length });
        }
      } catch (error) {
        results.push({ scenario, outcome: "FAIL", error: error.message });
        process.exitCode = 1;
      }
      console.log(JSON.stringify(results.at(-1)));
    }
  }
} catch (error) {
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  await writeFile(join(root, "results.json"), JSON.stringify({ pi, extension, model, selfTest, results, productAcceptanceVerified: !selfTest && results.length === scenarios.length && results.every(result => result.outcome === "PASS") }, null, 2));
  console.log(`Evidence directory: ${root}`);
}
