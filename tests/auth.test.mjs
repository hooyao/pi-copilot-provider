import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAuthCli } from "../auth.mjs";
import { findPiPackage, loadPi } from "../pi-package.mjs";
import { PROVIDER_ID, DEFAULT_CLIENT_ID } from "../oauth.mjs";

const manifest = findPiPackage();
const installed = { skip: !manifest && "Install Pi or set PI_COPILOT_TEST_PI_PACKAGE for native auth-store acceptance." };
const output = () => {
  const state = { out: "", err: "" };
  return { state, stdout: text => { state.out += text; }, stderr: text => { state.err += text; } };
};
const secret = { access: "OFFLINE_AUTH_ACCESS", refresh: "OFFLINE_AUTH_REFRESH", device: "OFFLINE_DEVICE_SECRET" };
const device = { device_code: secret.device, user_code: "AUTH-TEST", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 600 };
function transport({ lifetime = 3600, error } = {}) {
  const requests = [];
  const fetch = async (url, options) => {
    const form = options.headers["content-type"].includes("json") ? JSON.parse(options.body) : Object.fromEntries(new URLSearchParams(options.body));
    requests.push({ url, options, form });
    const body = error ?? (url.endsWith("/device/code") ? device : {
      access_token: secret.access, refresh_token: secret.refresh, token_type: "bearer", expires_in: lifetime, refresh_token_expires_in: 7200,
    });
    return new Response(JSON.stringify(body), { status: error ? 400 : 200 });
  };
  return { requests, fetch, sleep: async () => {} };
}
const noSecrets = text => {
  for (const value of Object.values(secret)) assert.ok(!text.includes(value), "Authentication output disclosed a secret");
};

test("standalone help and unsupported commands do not load Pi or create settings", async () => {
  // Contract: this entry is explicit authentication only; reading help or
  // rejecting credential printing must not touch Pi or a credential store.
  const directory = mkdtempSync(join(tmpdir(), "pi-auth-help-"));
  for (const [args, code] of [[ ["--help"], 0 ], [ ["check", "--credentials"], 2 ], [ ["logout"], 2 ], [ ["login", "github-copilot"], 2 ]]) {
    const io = output();
    assert.equal(await runAuthCli([...args, "--agent-dir", directory], { ...io, loadPi: () => assert.fail("Pi must not load") }), code);
    noSecrets(io.state.out + io.state.err);
    assert.equal(existsSync(join(directory, "pi-copilot-provider.json")), false);
  }
});

test("local installation and settings failures provide safe guidance alongside JSON", async () => {
  // Contract: callers must distinguish local setup from authorization failures
  // without arbitrary metadata, settings, or exception text entering output.
  for (const kind of ["missing", "unsupported", "configuration"]) {
    const directory = mkdtempSync(join(tmpdir(), "pi-auth-setup-"));
    const pi = join(directory, "package.json");
    if (kind === "unsupported") writeFileSync(pi, JSON.stringify({ version: "1.9.0", main: "index.mjs", private: secret.access }));
    if (kind === "configuration") writeFileSync(join(directory, "pi-copilot-provider.json"), JSON.stringify({ token: secret.access }));
    const io = output();
    assert.equal(await runAuthCli(["check", "--json", "--agent-dir", directory], { ...io, loadPi: () => loadPi(pi) }), 2);
    const reason = kind === "missing" ? "pi_not_found" : kind === "unsupported" ? "pi_unsupported" : "configuration_invalid";
    assert.deepEqual(JSON.parse(io.state.out), { status: "invalid", provider: PROVIDER_ID, reason });
    assert.match(io.state.err, kind === "configuration" ? /appId|JSON/u : /Install Pi >=1\.10\.0/u);
    noSecrets(io.state.out + io.state.err);
    const login = output();
    assert.equal(await runAuthCli(["login", "--no-browser", "--agent-dir", directory], { ...login, loadPi: () => loadPi(pi) }), 1);
    assert.doesNotMatch(login.state.err, /GitHub availability/u, "Local setup must not be reported as a GitHub failure");
    noSecrets(login.state.out + login.state.err);
  }
});

test("standalone login persists through Pi's native store and fresh checks never print credentials", installed, async () => {
  // Contract: a clean device login must be discoverable by a fresh native Pi
  // runtime, and neither status output nor login instructions may expose tokens.
  const directory = mkdtempSync(join(tmpdir(), "pi-auth-native-"));
  const deps = transport();
  const before = output();
  assert.equal(await runAuthCli(["check", "--json", "--agent-dir", directory], { ...before, oauthDeps: deps }), 1);
  assert.deepEqual(JSON.parse(before.state.out), { status: "not_ready", provider: PROVIDER_ID, reason: "credentials_not_configured" });
  assert.equal(deps.requests.length, 0);
  const login = output();
  assert.equal(await runAuthCli(["login", "--no-browser", "--agent-dir", directory], { ...login, oauthDeps: deps, openBrowser: () => assert.fail("--no-browser must not open a browser") }), 0);
  assert.ok(login.state.out.includes("https://github.com/login/device"));
  assert.ok(login.state.out.includes(device.user_code));
  assert.ok(login.state.out.includes(join(directory, "pi-copilot-provider.json")));
  assert.equal(deps.requests.length, 2);
  for (const request of deps.requests) {
    assert.equal(request.options.redirect, "error");
    assert.equal(request.form.client_id, DEFAULT_CLIENT_ID);
    assert.equal(Object.hasOwn(request.form, "client_secret"), false);
  }
  const checked = output();
  assert.equal(await runAuthCli(["check", "--json", "--agent-dir", directory], { ...checked, oauthDeps: deps }), 0);
  assert.deepEqual(JSON.parse(checked.state.out), { status: "ready", provider: PROVIDER_ID, authType: "oauth" });
  assert.equal(deps.requests.length, 2, "A fresh credential must not renew");
  noSecrets(login.state.out + login.state.err + checked.state.out + checked.state.err);
  const { agent } = await loadPi();
  const runtime = await agent.ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false });
  assert.ok((await runtime.listCredentials()).some(item => item.providerId === PROVIDER_ID), "The login must live in Pi's native store");
  await runtime.settleCredentialWrites();
});

test("no-refresh checks stay offline and default checks renew through Pi's native lock", installed, async () => {
  // Contract: no-refresh reports configured state without renewal; ordinary
  // checks renew a near-expiry OAuth credential once and persist the result.
  const directory = mkdtempSync(join(tmpdir(), "pi-auth-refresh-"));
  const initial = transport({ lifetime: 60 });
  const io = output();
  assert.equal(await runAuthCli(["login", "--no-browser", "--agent-dir", directory], { ...io, oauthDeps: initial }), 0);
  const renewal = transport();
  const frozen = output();
  assert.equal(await runAuthCli(["check", "--no-refresh", "--json", "--agent-dir", directory], { ...frozen, oauthDeps: renewal }), 0);
  assert.equal(renewal.requests.length, 0);
  const checked = output();
  assert.equal(await runAuthCli(["check", "--json", "--agent-dir", directory], { ...checked, oauthDeps: renewal }), 0);
  assert.equal(renewal.requests.length, 1);
  assert.equal(renewal.requests[0].form.grant_type, "refresh_token");
  assert.equal(renewal.requests[0].form.refresh_token, secret.refresh);
  const fresh = output();
  assert.equal(await runAuthCli(["check", "--json", "--agent-dir", directory], { ...fresh, oauthDeps: renewal }), 0);
  assert.equal(renewal.requests.length, 1, "A fresh runtime must reuse the persisted renewal");
  noSecrets(io.state.out + io.state.err + frozen.state.out + checked.state.out + fresh.state.out);
});

test("auth failures and mismatched public app identity stay actionable and redacted", installed, async () => {
  const directory = mkdtempSync(join(tmpdir(), "pi-auth-failure-"));
  const failed = output();
  const denied = transport({ error: { error: "device_flow_disabled", error_description: Object.values(secret).join(" ") } });
  assert.equal(await runAuthCli(["login", "--no-browser", "--agent-dir", directory], { ...failed, oauthDeps: denied }), 1);
  assert.ok(failed.state.err.includes("pi-copilot-provider.json"));
  noSecrets(failed.state.out + failed.state.err);
  const valid = transport();
  assert.equal(await runAuthCli(["login", "--no-browser", "--agent-dir", directory], { ...output(), oauthDeps: valid }), 0);
  writeFileSync(join(directory, "pi-copilot-provider.json"), JSON.stringify({ appId: "OTHER_PUBLIC_APP" }));
  const mismatched = output();
  assert.equal(await runAuthCli(["check", "--json", "--agent-dir", directory], { ...mismatched, oauthDeps: valid }), 2);
  assert.deepEqual(JSON.parse(mismatched.state.out), { status: "invalid", provider: PROVIDER_ID, reason: "invalid_state" });
  assert.equal(valid.requests.length, 2, "A mismatched identity must not send credentials to another app");
  noSecrets(mismatched.state.out + mismatched.state.err);
});
