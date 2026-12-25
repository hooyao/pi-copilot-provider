import assert from "node:assert/strict";
import { test } from "node:test";
import { createCatalog, parseCatalog } from "../catalog.mjs";

// Contract: the authenticated backend, not Pi's bundled IDs, owns availability.
// Only picker-visible streaming chat models with an explicit supported HTTP
// endpoint enter the picker; hidden endpoint-backed chat models remain addressable.
const row = (id, extra = {}) => ({ id, name: id, model_picker_enabled: true,
  supported_endpoints: ["/responses", "ws:/responses"], capabilities: {
    type: "chat", supports: { streaming: true, tool_calls: true, vision: true,
      structured_outputs: true, reasoning_effort: ["low", "medium", "high", "xhigh", "max"] },
    limits: { max_context_window_tokens: 1050000, max_output_tokens: 128000,
      vision: { max_prompt_images: 1, max_prompt_image_size: 3145728 } },
  }, ...extra });
const nativeModel = { id: "gpt-6.1-sol", api: "openai-responses", provider: "github-copilot",
  cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 }, compat: { supportsAdditionalTools: true } };
const native = { getModels: () => [nativeModel], getAllModels: () => [nativeModel] };
const credential = { type: "oauth", access: "OFFLINE_DUMMY", issuer: "https://github.com", oauthClientId: "public-app", capiBaseUrl: "https://api.githubcopilot.com", catalogIdentity: "synthetic-login" };
const oauth = { toAuth: async c => ({ apiKey: c.access, baseUrl: "https://api.githubcopilot.com" }) };
const context = (extra = {}) => ({ credential, allowNetwork: true, signal: new AbortController().signal,
  publish: async publication => { publication.update?.(); return true; }, ...extra });

test("new exact IDs use backend endpoint, limits, modalities and supported thinking levels", () => {
  const models = parseCatalog({ data: [row("gpt-6.3-astra"), row("mai-code-2.1"), row("gpt-5.6-sol-fast"),
    row("gpt-5.6-luna-utility", { model_picker_enabled: false })] }, native);
  assert.deepEqual(models.map(m => m.id), ["gpt-6.3-astra", "mai-code-2.1", "gpt-5.6-sol-fast", "gpt-5.6-luna-utility"]);
  for (const model of models) {
    assert.equal(model.api, "openai-responses"); assert.equal(model.contextWindow, 1050000);
    assert.equal(model.maxTokens, 128000); assert.deepEqual(model.input, ["text", "image"]);
    assert.deepEqual(model.thinkingLevelMap, { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" });
    assert.equal(model.inputLimits.images.maxPerRequest, 1);
    assert.equal(model.inputLimits.images.resize.maxBytes, 3145728);
    assert.equal(model.compat.supportsStrictMode, true);
    assert.equal(model.compat.supportsAdditionalTools, undefined, "unknown extended tools are not guessed from siblings");
  }
});

test("backend corrections replace stale Pi metadata while retaining same-ID native compatibility and pricing", () => {
  const result = parseCatalog({ data: [row(nativeModel.id)] }, native)[0];
  assert.equal(result.contextWindow, 1050000); assert.deepEqual(result.cost, nativeModel.cost);
  assert.equal(result.compat.supportsAdditionalTools, true);
  assert.equal(nativeModel.contextWindow, undefined, "native catalog must not be mutated");
});

test("an explicit endpoint determines the transport; unsupported and absent endpoints are excluded", () => {
  const chat = row("arbitrary-new-vendor", { supported_endpoints: ["/chat/completions"] });
  const models = parseCatalog({ data: [chat, row("unknown", { supported_endpoints: ["/unknown"] }),
    row("legacy", { supported_endpoints: undefined }), row("socket-only", { supported_endpoints: ["ws:/responses"] }),
    { id: "image", capabilities: { type: "image" }, supported_endpoints: ["/v1/images/generations"] }] }, native);
  assert.deepEqual(models.map(m => [m.id, m.api]), [["arbitrary-new-vendor", "openai-completions"]]);
  assert.throws(() => parseCatalog({ data: "invalid" }, native), /catalog/u);
});

test("live discovery replaces bundled catalog, hides hidden IDs, and sends credentials only to fixed CAPI origin", async () => {
  const requests = [], persisted = [];
  const catalog = createCatalog(native, oauth, { fetch: async (url, init) => {
    requests.push({ url, init }); return Response.json({ data: [row("gpt-6.3-astra"), row("mai-code-2.1"), row("utility", { model_picker_enabled: false })] });
  } });
  assert.deepEqual(catalog.getModels(), [], "unverified bundled models must not appear before discovery");
  await catalog.refreshModels(context({ publish: async p => { persisted.push(p.persist); p.update?.(); return true; } }));
  assert.deepEqual(catalog.getModels().map(m => m.id), ["gpt-6.3-astra", "mai-code-2.1"]);
  assert.deepEqual(catalog.getAllModels().map(m => m.id), ["gpt-6.3-astra", "mai-code-2.1", "utility"]);
  assert.equal(requests[0].url, "https://api.githubcopilot.com/models");
  assert.equal(requests[0].init.headers.authorization, "Bearer OFFLINE_DUMMY");
  assert.equal(requests[0].init.headers["copilot-integration-id"], "copilot-developer-cli");
  assert.equal(requests[0].init.redirect, "error");
  assert.doesNotMatch(JSON.stringify(persisted), /OFFLINE_DUMMY/u);
});

test("cached models survive failure only for the same login and app; offline never sends a request", async () => {
  let stored, calls = 0; const warnings = [];
  const catalog = createCatalog(native, oauth, { fetch: async () => {
    calls++; if (calls === 1) return Response.json({ data: [row("gpt-6.3-astra")] }); throw new Error("secret backend body");
  }, warn: message => warnings.push(message), now: () => 1000 });
  await catalog.refreshModels(context({ publish: async p => { stored = p.persist; p.update?.(); return true; } }));
  const freshProcess = createCatalog(native, oauth, { fetch: async () => { throw new Error("must not connect"); } });
  await freshProcess.refreshModels(context({ stored, allowNetwork: false }));
  assert.equal(freshProcess.getModels()[0].id, "gpt-6.3-astra");
  await catalog.refreshModels(context({ stored, force: true }));
  assert.equal(catalog.getModels()[0].id, "gpt-6.3-astra");
  assert.match(warnings.at(-1), /cached/u); assert.doesNotMatch(warnings.join(" "), /secret/u);
  await freshProcess.refreshModels(context({ stored, credential: { ...credential, catalogIdentity: "different-login" }, allowNetwork: false }));
  assert.deepEqual(freshProcess.getModels(), []);
  assert.equal(calls, 2);
});

test("rejected auth, changed origin, aborted or superseded publication never exposes a catalog", async () => {
  let calls = 0;
  for (const extra of [{ baseUrl: "https://evil.example" }, { publish: async () => false }, { signal: AbortSignal.abort() }]) {
    const catalog = createCatalog(native, oauth, { fetch: async () => { calls++; return Response.json({ data: [row("gpt-6.3-astra")] }); } });
    await catalog.refreshModels(context(extra)); assert.deepEqual(catalog.getModels(), []);
  }
  assert.equal(calls, 0, "superseded before publication must not start network work");
  const superseded = createCatalog(native, oauth, { fetch: async () => { calls++; return Response.json({ data: [row("gpt-6.3-astra")] }); } });
  await superseded.refreshModels(context({ publish: async p => { if (p.persist) return false; p.update?.(); return true; } }));
  assert.deepEqual(superseded.getModels(), []); assert.equal(calls, 1);
  const rejected = createCatalog(native, { toAuth: async () => { throw new Error("wrong app"); } }, { fetch: async () => { throw new Error("must not connect"); } });
  await rejected.refreshModels(context()); assert.deepEqual(rejected.getModels(), []);
});
