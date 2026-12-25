import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { createConfig, createConfiguredOAuth } from "../config.mjs";
import { DEFAULT_CLIENT_ID } from "../oauth.mjs";

// Contract: public config is created only if absent, is not overwritten, and
// remains visible beside the device code without prompting for an app ID.
const config = () => createConfig({ agentDir: mkdtempSync(join(tmpdir(), "pi-copilot-config-test-")) });
test("first setup creates only an empty public configuration at an absolute path", () => {
  const c = config(); assert.ok(isAbsolute(c.path)); assert.equal(c.ensure(), c.path);
  assert.equal(readFileSync(c.path, "utf8"), "{}\n"); assert.equal(c.read().appId, DEFAULT_CLIENT_ID);
  assert.doesNotMatch(readFileSync(c.path, "utf8"), /access|refresh|secret/);
});
test("existing user config is neither overwritten nor populated with defaults", () => {
  const c = config(); const original = '{ "appId" : "Ov23_OWN_PUBLIC_APP" }\n'; writeFileSync(c.path, original);
  c.ensure(); assert.equal(c.read().appId, "Ov23_OWN_PUBLIC_APP"); assert.equal(readFileSync(c.path, "utf8"), original);
});
test("explicit custom retry opt-out is public config and invalid limits are rejected", () => {
  const c = config(); writeFileSync(c.path, '{"maxRetries":0}'); assert.equal(c.read().maxRetries, 0);
  for (const value of [-1, 4, 0.5, "0", null]) {
    writeFileSync(c.path, JSON.stringify({ maxRetries: value })); assert.throws(() => c.read(), /maxRetries/);
  }
});
test("invalid config reports path with no contents and never silently falls back", () => {
  for (const body of ['{"appId":"gho_OFFLINE_DUMMY bad"}', '"gho_OFFLINE_DUMMY"', 'gho_OFFLINE_DUMMY', '{"access":"gho_OFFLINE_DUMMY"}', '{"appId":null}']) {
    const c = config(); writeFileSync(c.path, body);
    assert.throws(() => c.read(), e => { assert.ok(e.message.includes(c.path)); assert.doesNotMatch(e.message, /gho_OFFLINE_DUMMY/); return true; });
    assert.equal(readFileSync(c.path, "utf8"), body);
  }
});
test("login uses config ID and appends absolute config path after device code", async () => {
  const c = config(); writeFileSync(c.path, '{"appId":"Ov23_OWN_PUBLIC_APP"}');
  const events = [], requests = [];
  const replies = [{ device_code: "DEVICE_SECRET", user_code: "ABCD-EFGH", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 600 }, { access_token: "gho_DUMMY", refresh_token: "ghr_DUMMY", expires_in: 28800 }];
  const oauth = createConfiguredOAuth(c, { sleep: async () => {}, fetch: async (url, init) => { requests.push(init); return new Response(JSON.stringify(replies.shift())); } });
  const got = await oauth.login({ signal: new AbortController().signal, notify: event => events.push(event), prompt: () => { throw new Error("App ID prompt forbidden"); } });
  assert.equal(got.oauthClientId, "Ov23_OWN_PUBLIC_APP"); assert.equal(new URLSearchParams(requests[0].body).get("client_id"), "Ov23_OWN_PUBLIC_APP");
  const index = events.findIndex(e => e.type === "device_code"); assert.ok(index >= 0);
  assert.equal(events[index + 1].type, "info"); assert.ok(events[index + 1].message.includes(c.path));
});
test("config edits cannot refresh or send a credential issued to the previous app", async () => {
  const c = config(); let calls = 0;
  const oauth = createConfiguredOAuth(c, { fetch: async () => { calls++; throw new Error("Do not send"); } });
  const credential = { type: "oauth", access: "gho_DUMMY", refresh: "ghr_DUMMY", expires: Date.now() + 1000000,
    issuer: "https://github.com", oauthClientId: DEFAULT_CLIENT_ID, capiBaseUrl: "https://api.githubcopilot.com", credentialVersion: 1 };
  assert.equal((await oauth.toAuth(credential)).apiKey, "gho_DUMMY");
  writeFileSync(c.path, '{"appId":"Ov23_ANOTHER_APP"}');
  for (const action of [() => oauth.toAuth(credential), () => oauth.refresh(credential, new AbortController().signal)]) {
    await assert.rejects(action(), e => { assert.match(e.message, /login/); assert.ok(e.message.includes(c.path)); return true; });
  }
  assert.equal(calls, 0);
});
