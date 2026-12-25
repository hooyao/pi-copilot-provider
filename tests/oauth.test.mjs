import assert from "node:assert/strict";
import { test } from "node:test";
import { createOAuth, DEFAULT_CLIENT_ID, CAPI_BASE_URL } from "../oauth.mjs";

// Contract: custom-app tokens go directly to CAPI, bind to their issuing app,
// rotate refresh once, and never expose endpoint bodies or secrets in failures.
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const credential = () => ({ type: "oauth", access: "gho_OFFLINE_DUMMY", refresh: "ghr_OFFLINE_DUMMY", expires: 1000,
  issuer: "https://github.com", oauthClientId: DEFAULT_CLIENT_ID, capiBaseUrl: CAPI_BASE_URL, credentialVersion: 1 });
const device = { device_code: "DEVICE_SECRET", user_code: "ABCD-EFGH", verification_uri: "https://github.com/login/device", interval: 1, expires_in: 600 };
test("device login uses form bodies, public app, read:user, pending and slow_down", async () => {
  const requests = [], waits = [], notices = [];
  const replies = [device, { error: "authorization_pending" }, { error: "slow_down" },
    { access_token: "gho_NEW", refresh_token: "ghr_NEW", expires_in: 28800, refresh_token_expires_in: 100000 }];
  const oauth = createOAuth({ now: () => 10000, sleep: async ms => waits.push(ms), fetch: async (url, init) => {
    requests.push({ url, init }); return json(replies.shift());
  } });
  const got = await oauth.login({ signal: new AbortController().signal, notify: e => notices.push(e) });
  assert.equal(got.access, "gho_NEW"); assert.equal(got.refresh, "ghr_NEW");
  assert.equal(got.expires, 28810000); assert.equal(got.oauthClientId, DEFAULT_CLIENT_ID);
  assert.equal(requests.length, 4); assert.deepEqual(waits, [1000, 1000, 6000]);
  const fields = new URLSearchParams(requests[0].init.body);
  assert.equal(fields.get("client_id"), DEFAULT_CLIENT_ID); assert.equal(fields.get("scope"), "read:user");
  assert.equal(fields.has("client_secret"), false); assert.match(requests[0].init.headers["content-type"], /form/);
  assert.equal(new URLSearchParams(requests[1].init.body).get("grant_type"), "urn:ietf:params:oauth:grant-type:device_code");
  assert.equal(notices[0].type, "device_code");
  const auth = await oauth.toAuth(got); assert.equal(auth.apiKey, "gho_NEW"); assert.equal(auth.baseUrl, CAPI_BASE_URL);
});
test("refresh retains new rotation and never reuses spent refresh if omitted", async () => {
  let calls = 0;
  const oauth = createOAuth({ now: () => 10000, fetch: async (url, init) => {
    calls++; assert.equal(url, "https://github.com/login/oauth/access_token");
    assert.equal(JSON.parse(init.body).client_id, DEFAULT_CLIENT_ID);
    return json({ access_token: "gho_NEW", expires_in: 28800 });
  } });
  const a = await oauth.refresh(credential(), new AbortController().signal);
  assert.equal(a.refresh, ""); assert.equal(a.refreshExpires, undefined);
  assert.deepEqual(await oauth.refresh(credential(), new AbortController().signal), a);
  assert.equal(calls, 1);
  await assert.rejects(oauth.refresh(a, new AbortController().signal), /login/); assert.equal(calls, 1);
});
test("issuer, app, endpoint mismatch rejects before any credential leaves process", async () => {
  let calls = 0; const oauth = createOAuth({ fetch: async () => { calls++; throw new Error("must not send"); } });
  for (const changed of [{ oauthClientId: "another-app" }, { issuer: "https://evil.example" }, { capiBaseUrl: "https://evil.example" }]) {
    await assert.rejects(oauth.refresh({ ...credential(), ...changed }, new AbortController().signal), /login/);
    await assert.rejects(oauth.toAuth({ ...credential(), ...changed }), /login/);
  }
  assert.equal(calls, 0);
});
test("refresh ambiguous failure is not submitted twice and is redacted", async () => {
  let calls = 0; const oauth = createOAuth({ fetch: async () => { calls++; throw new Error("gho_OFFLINE_DUMMY ghr_OFFLINE_DUMMY DEVICE_SECRET"); } });
  for (let i = 0; i < 2; i++) await assert.rejects(oauth.refresh(credential(), new AbortController().signal), e => {
    assert.doesNotMatch(String(e), /gho_|ghr_|DEVICE_SECRET/); assert.match(e.message, /refresh/); return true;
  });
  assert.equal(calls, 1);
});
test("device flow disabled is actionable without raw descriptions", async () => {
  const oauth = createOAuth({ fetch: async () => json({ error: "device_flow_disabled", error_description: "gho_OFFLINE_DUMMY" }, 400) });
  await assert.rejects(oauth.login({ signal: new AbortController().signal, notify() {} }), e => {
    assert.match(e.message, /device_flow_disabled/); assert.match(e.message, /enable/i); assert.doesNotMatch(e.message, /gho_/); return true;
  });
});
test("pre-cancelled login and refresh perform no fetch", async () => {
  let calls = 0; const oauth = createOAuth({ fetch: async () => { calls++; return json(device); } });
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(oauth.login({ signal: ctl.signal, notify() {} }), /cancel/i);
  await assert.rejects(oauth.refresh(credential(), ctl.signal), /cancel/i); assert.equal(calls, 0);
});
test("nonexpiring OAuth responses require no synthetic refresh or catalog request", async () => {
  let calls = 0; const replies = [device, { access_token: "gho_STATIC" }];
  const oauth = createOAuth({ sleep: async () => {}, fetch: async () => { calls++; return json(replies.shift()); } });
  const got = await oauth.login({ signal: new AbortController().signal, notify() {} });
  assert.equal(got.expires, Number.MAX_SAFE_INTEGER); assert.equal(got.refresh, ""); assert.equal(calls, 2);
});
test("own public app ID is persisted and used for renewal, without a secret", async () => {
  const replies = [device, { access_token: "gho_CUSTOM", expires_in: 28800, refresh_token: "ghr_CUSTOM" }, { access_token: "gho_ROTATED", refresh_token: "ghr_ROTATED", expires_in: 28800 }];
  const requests = [];
  const oauth = createOAuth({ clientId: "Ov23_OWN_PUBLIC_APP", sleep: async () => {}, fetch: async (url, init) => { requests.push(init); return json(replies.shift()); } });
  const got = await oauth.login({ signal: new AbortController().signal, notify() {} });
  assert.equal(got.oauthClientId, "Ov23_OWN_PUBLIC_APP");
  const rotated = await oauth.refresh(got, new AbortController().signal); assert.equal(rotated.refresh, "ghr_ROTATED");
  const fields = JSON.parse(requests.at(-1).body); assert.equal(fields.client_id, "Ov23_OWN_PUBLIC_APP"); assert.equal(Object.hasOwn(fields, "client_secret"), false);
});
test("device-token errors and malformed success are redacted per stage", async () => {
  for (const body of [{ error: "access_denied", error_description: "DEVICE_SECRET gho_OFFLINE_DUMMY" }, { error: "unknown_gho_OFFLINE_DUMMY" }, { access_token: "gho_OFFLINE_DUMMY", expires_in: -1 }]) {
    const replies = [device, body];
    const oauth = createOAuth({ sleep: async () => {}, fetch: async () => json(replies.shift()) });
    await assert.rejects(oauth.login({ signal: new AbortController().signal, notify() {} }), e => { assert.doesNotMatch(e.message, /DEVICE_SECRET|gho_OFFLINE_DUMMY/); assert.match(e.message, /pi-copilot-provider .* failed/); return true; });
  }
});
test("official exchanged-token app is not accepted as a direct custom app", () => {
  assert.throws(() => createOAuth({ clientId: "Iv1.b507a08c87ecfe98" }), /github-copilot provider/);
});
