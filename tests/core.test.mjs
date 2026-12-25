import assert from "node:assert/strict";
import { test } from "node:test";
import { makeProvider, guardedFetch } from "../core.mjs";
import { CAPI_BASE_URL } from "../oauth.mjs";

// Contract: keep native request/tool/reasoning semantics; retry only before
// observable output; never turn a truncated tool call into an executable call.
class Sink {
  queue = []; waiters = []; closed = false;
  push(e) { const waiter = this.waiters.shift(); if (waiter) waiter({ value: e, done: false }); else this.queue.push(e); }
  end() { this.closed = true; for (const waiter of this.waiters.splice(0)) waiter({ done: true }); }
  [Symbol.asyncIterator]() { return { next: () => this.queue.length ? Promise.resolve({ value: this.queue.shift(), done: false }) :
    this.closed ? Promise.resolve({ done: true }) : new Promise(resolve => this.waiters.push(resolve)) }; }
}
const usage = { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, totalTokens: 14, cost: { total: 0.01 } };
const model = { id: "gpt-fixture", name: "Fixture", provider: "github-copilot", api: "openai-completions", baseUrl: "https://original.example", reasoning: true, thinkingLevelMap: { high: "high" }, compat: { supportsStrictMode: true } };
const message = (content = []) => ({ role: "assistant", content, provider: "github-copilot", model: model.id, api: model.api, usage, stopReason: "pending", timestamp: Date.now() });
const context = { messages: [{ role: "assistant", ...message([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }]), provider: "pi-copilot-provider", responseId: "resp-1" }, { role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "hi" }] }] };
const collect = async stream => { const events = []; for await (const e of stream) events.push(e); return events; };
function native(produce) {
  return { id: "github-copilot", getModels: () => [model], getAllModels: () => [model], stream: produce, streamSimple: produce };
}
const provider = (produce, deps = {}) => makeProvider(native(produce), () => new Sink(), { sleep: async () => {}, ...deps });
const from = events => ({ async *[Symbol.asyncIterator]() { yield* events; } });
test("explicit hidden IDs dispatch their exact catalog capabilities, and unknown or literal suffixed IDs never reach upstream", async () => {
  // Contract: Pi may synthesize metadata for an ID outside its picker. The
  // backend's known exact entry must still own the dispatch API and capabilities.
  let captured, calls = 0;
  const hidden = { ...model, id: "hidden-fixture", api: "openai-responses", contextWindow: 123456, maxTokens: 4321, compat: { supportsStrictMode: false } };
  const p = provider((m) => { calls++; captured = m; const out = { ...message(), model: m.id, api: m.api, stopReason: "stop" };
    return from([{ type: "done", reason: "stop", message: out }]);
  }, { catalog: { getModels: () => [], getAllModels: () => [hidden] } });
  await collect(p.streamSimple({ ...model, id: hidden.id }, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
  assert.equal(captured.id, hidden.id); assert.equal(captured.api, "openai-responses");
  assert.equal(captured.contextWindow, 123456); assert.equal(captured.maxTokens, 4321); assert.deepEqual(captured.compat, hidden.compat);
  for (const id of ["unreturned-fixture", "hidden-fixture:off"]) {
    const events = await collect(p.streamSimple({ ...model, id }, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
    assert.equal(events.at(-1).type, "error"); assert.match(events.at(-1).error.errorMessage, /catalog/u);
  }
  assert.equal(calls, 1, "unknown IDs must not be sent or silently mapped to another model");
});
test("catalog capabilities stay intact and transcript identity is remapped without mutation", async () => {
  let captured;
  const p = provider((m, c, o) => { captured = { m, c, o }; const out = message([{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "pwd" } }]);
    out.responseId = "response-2"; out.stopReason = "toolUse";
    return from([{ type: "start", partial: out }, { type: "toolcall_end", contentIndex: 0, partial: out, toolCall: out.content[0] }, { type: "done", reason: "toolUse", message: out }]); });
  const listed = p.getModels()[0]; assert.equal(listed.provider, "pi-copilot-provider");
  assert.deepEqual(listed.compat, model.compat); assert.deepEqual(listed.thinkingLevelMap, model.thinkingLevelMap);
  const events = await collect(p.streamSimple(listed, context, { apiKey: "gho_OFFLINE_DUMMY", sessionId: "session-fixture", reasoning: "high" }));
  assert.equal(captured.m.provider, "github-copilot"); assert.equal(captured.m.baseUrl, CAPI_BASE_URL);
  assert.equal(captured.c.messages[0].provider, "github-copilot"); assert.equal(context.messages[0].provider, "pi-copilot-provider");
  assert.equal(captured.c.messages[0].responseId, "resp-1"); assert.equal(captured.o.sessionId, "session-fixture"); assert.equal(captured.o.reasoning, "high");
  assert.equal(captured.o.maxRetries, 0);
  for (const e of events) assert.equal((e.partial ?? e.message ?? e.error).provider, "pi-copilot-provider");
  assert.equal(events.at(-1).message.content[0].id, "call-2"); assert.deepEqual(events.at(-1).message.usage, usage);
});
test("network failure before output retries within one bounded budget and emits one start", async () => {
  let calls = 0;
  const p = provider(() => { calls++; if (calls < 3) { const err = message(); err.stopReason = "error"; err.errorMessage = "fetch failed gho_OFFLINE_DUMMY";
    return from([{ type: "error", reason: "error", error: err }]); }
    const out = message([{ type: "text", text: "ok" }]); out.stopReason = "stop";
    return from([{ type: "start", partial: out }, { type: "done", reason: "stop", message: out }]); });
  const events = await collect(p.streamSimple(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
  assert.equal(calls, 3); assert.equal(events.filter(e => e.type === "start").length, 1); assert.equal(events.at(-1).type, "done");
});
test("HTTP throttle honors Retry-After and stops at budget without leaking bodies", async () => {
  const waits = []; let calls = 0;
  const p = provider((m, c, o) => ({ async *[Symbol.asyncIterator]() {
    calls++; await o.fetch(`${CAPI_BASE_URL}/chat/completions`, { method: "POST" });
    const err = message(); err.stopReason = "error"; err.errorMessage = "429 gho_OFFLINE_DUMMY"; yield { type: "error", reason: "error", error: err };
  } }), { sleep: async ms => waits.push(ms), fetch: async () => new Response("gho_OFFLINE_DUMMY", { status: 429, headers: { "retry-after": "2" } }) });
  const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
  assert.equal(calls, 3); assert.deepEqual(waits, [2000, 2000]);
  assert.equal(events.at(-1).type, "error"); assert.doesNotMatch(events.at(-1).error.errorMessage, /gho_|429|rate.limit/i);
});
test("ordinary request and account failures do not retry or renew auth", async () => {
  for (const status of [400, 401, 402, 403]) {
    let calls = 0;
    const p = provider((m, c, o) => ({ async *[Symbol.asyncIterator]() {
      calls++; await o.fetch(`${CAPI_BASE_URL}/chat/completions`, { method: "POST" });
      const err = message(); err.stopReason = "error"; err.errorMessage = "leaked body"; yield { type: "error", reason: "error", error: err };
    } }), { fetch: async () => new Response("leaked body", { status }) });
    const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
    assert.equal(calls, 1); assert.equal(events.at(-1).type, "error"); assert.doesNotMatch(events.at(-1).error.errorMessage, /leaked body/);
  }
});
test("partial text or tool means terminal interruption with no replay or executable tool", async () => {
  for (const block of [{ type: "text", text: "partial" }, { type: "toolCall", id: "danger", name: "bash", arguments: { command: "partial" } }]) {
    let calls = 0; const out = message([block]);
    const p = provider(() => { calls++; return { async *[Symbol.asyncIterator]() {
      yield { type: "start", partial: out }; yield { type: block.type === "text" ? "text_delta" : "toolcall_delta", delta: "partial", contentIndex: 0, partial: out };
      out.stopReason = "error"; out.errorMessage = "Stream ended without finish_reason gho_OFFLINE_DUMMY";
      yield { type: "error", reason: "error", error: out };
    } }; });
    const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
    assert.equal(calls, 1); const last = events.at(-1); assert.equal(last.type, "error");
    assert.match(last.error.errorMessage, /incomplete/i); assert.doesNotMatch(last.error.errorMessage, /gho_|ended without|stream was interrupted/i);
    assert.equal(last.error.content.some(b => b.type === "toolCall"), false);
    if (block.type === "toolCall") {
      const update = events.find(e => e.type === "toolcall_delta");
      assert.equal(update.partial.content[0].type, "toolCall", "queued partial tool updates remain valid after terminal filtering");
    }
  }
});
test("silent EOF from native iterator cannot be reported as success", async () => {
  let calls = 0; const p = provider(() => { calls++; return from([{ type: "start", partial: message() }]); });
  const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY", maxRetries: 1 }));
  assert.equal(calls, 2); assert.equal(events.at(-1).type, "error"); assert.match(events.at(-1).error.errorMessage, /incomplete/i);
});
test("cancel during retry sleep is terminal and no new request starts", async () => {
  let calls = 0; const ctl = new AbortController();
  const p = provider(() => { calls++; const err = message(); err.stopReason = "error"; err.errorMessage = "fetch failed"; return from([{ type: "error", reason: "error", error: err }]); },
    { sleep: async () => { ctl.abort(); } });
  const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY", signal: ctl.signal }));
  assert.equal(calls, 1); assert.equal(events.at(-1).reason, "aborted");
});
test("transport pins host, integration, bearer and redirects before calling fetch", async () => {
  const seen = []; const state = {};
  const guarded = guardedFetch({ fetch: async (url, init) => { seen.push({ url, init }); return new Response("", { status: 400 }); }, apiKey: "gho_OFFLINE_DUMMY", state, api: "openai-completions" });
  await assert.rejects(guarded("https://evil.example/chat/completions", {}), /endpoint/); assert.equal(seen.length, 0);
  await guarded(`${CAPI_BASE_URL}/chat/completions`, { headers: { Authorization: "evil", "Copilot-Integration-Id": "vscode-chat", "x-session-id": "keep" } });
  assert.equal(seen[0].init.headers.get("authorization"), "Bearer gho_OFFLINE_DUMMY"); assert.equal(seen[0].init.headers.get("copilot-integration-id"), "copilot-developer-cli");
  assert.equal(seen[0].init.headers.get("x-session-id"), "keep"); assert.equal(seen[0].init.redirect, "error");
});
test("raw SSE guard rejects premature EOF including partial tools for all native APIs", async () => {
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
    const guarded = guardedFetch({ fetch: async () => new Response('data: {"type":"partial"}\n\n', { headers: { "content-type": "text/event-stream" } }), apiKey: "gho_OFFLINE_DUMMY", state: {}, api });
    const response = await guarded(`${CAPI_BASE_URL}/responses`, {});
    await assert.rejects(response.text(), /incomplete/i);
  }
});
test("raw SSE complete frames survive arbitrary byte splits without rewriting", async () => {
  for (const [api, frame] of [["openai-completions", { choices: [{ finish_reason: "stop" }] }], ["openai-responses", { type: "response.completed" }], ["anthropic-messages", { type: "message_stop" }]]) {
    const raw = `data: ${JSON.stringify(frame)}\r\n\r\n`;
    const guarded = guardedFetch({ fetch: async () => new Response(new ReadableStream({ start(c) { for (const ch of new TextEncoder().encode(raw)) c.enqueue(Uint8Array.of(ch)); c.close(); } }), { headers: { "content-type": "text/event-stream" } }), apiKey: "gho_OFFLINE_DUMMY", state: {}, api });
    assert.equal(await (await guarded(`${CAPI_BASE_URL}/responses`, {})).text(), raw);
  }
});
test("server wait above limit terminates without starting another attempt", async () => {
  let calls = 0, waits = 0;
  const p = provider((m, c, o) => ({ async *[Symbol.asyncIterator]() {
    calls++; await o.fetch(`${CAPI_BASE_URL}/responses`, {});
    yield { type: "error", reason: "error", error: { ...message(), stopReason: "error", errorMessage: "503 gho_OFFLINE_DUMMY" } };
  } }), { sleep: async () => { waits++; }, fetch: async () => new Response("gho_OFFLINE_DUMMY", { status: 503, headers: { "retry-after": "120" } }) });
  const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" }));
  assert.equal(calls, 1); assert.equal(waits, 0); assert.match(events.at(-1).error.errorMessage, /wait longer/);
  assert.doesNotMatch(events.at(-1).error.errorMessage, /503|gho_/);
});
test("HTTP-date Retry-After and explicit custom zero budget are respected", async () => {
  for (const budget of [0, 1]) {
    let calls = 0; const waits = [];
    const p = provider((m, c, o) => ({ async *[Symbol.asyncIterator]() {
      calls++; await o.fetch(`${CAPI_BASE_URL}/responses`, {});
      yield { type: "error", reason: "error", error: { ...message(), stopReason: "error", errorMessage: "503" } };
    } }), { maxRetries: budget, now: () => 1000, sleep: async ms => waits.push(ms), fetch: async () => new Response("", { status: 503, headers: { "retry-after": new Date(4000).toUTCString() } }) });
    await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY", maxRetries: budget }));
    assert.equal(calls, budget + 1); assert.deepEqual(waits, budget ? [3000] : []);
  }
});
test("Pi's injected native zero retry budget does not disable custom recovery", async () => {
  let calls = 0;
  const p = provider(() => { calls++; return from([{ type: "error", reason: "error", error: { ...message(), stopReason: "error", errorMessage: "fetch failed" } }]); });
  await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY", maxRetries: 0 }));
  assert.equal(calls, 3);
});
test("custom config limit wins over a positive Pi limit and avoids multiplied retries", async () => {
  for (const limit of [0, 1, 3]) {
    let calls = 0;
    const p = provider(() => { calls++; return from([{ type: "error", reason: "error", error: { ...message(), stopReason: "error", errorMessage: "fetch failed" } }]); }, { retryPolicy: () => limit });
    await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY", maxRetries: 2 }));
    assert.equal(calls, limit + 1);
  }
});
test("quota throttle and explicit no-retry header stop immediately", async () => {
  for (const [raw, header] of [["insufficient_quota", "true"], ["429", "false"]]) {
    let calls = 0;
    const p = provider((m, c, o) => ({ async *[Symbol.asyncIterator]() {
      calls++; await o.fetch(`${CAPI_BASE_URL}/responses`, {});
      yield { type: "error", reason: "error", error: { ...message(), stopReason: "error", errorMessage: raw } };
    } }), { fetch: async () => new Response("", { status: 429, headers: { "x-should-retry": header } }) });
    await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY" })); assert.equal(calls, 1);
  }
});
test("pre-cancelled stream never dispatches and event result is aborted", async () => {
  let calls = 0; const ctl = new AbortController(); ctl.abort();
  const p = provider(() => { calls++; return from([]); });
  const events = await collect(p.stream(model, { messages: [] }, { apiKey: "gho_OFFLINE_DUMMY", signal: ctl.signal }));
  assert.equal(calls, 0); assert.equal(events.at(-1).reason, "aborted");
});
