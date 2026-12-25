import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { makeProvider } from "../core.mjs";
import { createRequire } from "node:module";
import { findPiPackage } from "../pi-package.mjs";
import { parseCatalog } from "../catalog.mjs";

// Contract: actual installed Pi SDK decodes tools and text with native metadata,
// and rejects truncation before the agent can dispatch partial calls.
let nativeRoot;
try { const manifest = findPiPackage();
  nativeRoot = manifest ? createRequire(manifest).resolve.paths("@earendil-works/pi-ai")
    .map(root => join(root, "@earendil-works/pi-ai/dist"))
    .find(root => existsSync(join(root, "providers/github-copilot.js"))) :
    dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai")));
  if (!existsSync(join(nativeRoot, "providers/github-copilot.js"))) nativeRoot = undefined;
} catch { nativeRoot = undefined; }
const enabled = { skip: !nativeRoot && "Set PI_COPILOT_TEST_PI_PACKAGE to the installed Pi package.json to exercise its native SDK." };
const load = async path => import(pathToFileURL(join(nativeRoot, `${path.replace("@earendil-works/pi-ai/", "")}.js`)).href);
const sse = events => new Response(events.map(e => `${e.type ? `event: ${e.type}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
function fixtures(api, tool = false) {
  if (api === "openai-completions") return [
    { id: "response-fixture", choices: [{ index: 0, delta: tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call-fixture", type: "function", function: { name: "read", arguments: '{"path":"fixture.txt"}' } }] } : { role: "assistant", content: "fixture result" }, finish_reason: null }] },
    { id: "response-fixture", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 } },
  ];
  if (api === "anthropic-messages") return [
    { type: "message_start", message: { id: "response-fixture", type: "message", role: "assistant", model: "fixture", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 9, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "call-fixture", name: "read", input: {} } : { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: tool ? { type: "input_json_delta", partial_json: '{"path":"fixture.txt"}' } : { type: "text_delta", text: "fixture result" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } },
    { type: "message_stop" },
  ];
  const item = tool ? { id: "fc-fixture", type: "function_call", call_id: "call-fixture", name: "read", arguments: '{"path":"fixture.txt"}', status: "completed" } :
    { id: "msg-fixture", type: "message", role: "assistant", content: [{ type: "output_text", text: "fixture result", annotations: [] }], status: "completed" };
  return [
    { type: "response.created", response: { id: "response-fixture", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: tool ? { ...item, arguments: "" } : { ...item, content: [] } },
    tool ? { type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments } :
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: "fixture result" },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "response-fixture", status: "completed", output: [item], usage: { input_tokens: 9, output_tokens: 4, total_tokens: 13 } } },
  ];
}
const cases = ["openai-completions", "openai-responses", "anthropic-messages"].map(api => ({ api }));
cases.push(...["gpt-6.3-astra", "mai-code-2.1", "gpt-5.6-sol-fast", "gpt-5.6-luna-utility"].map(id => ({ api: "openai-responses", id })));
function selectModel(native, api, id) {
  if (!id) return native.getModels().find(model => model.api === api);
  return parseCatalog({ data: [{ id, name: id, model_picker_enabled: true, supported_endpoints: ["/responses"],
    capabilities: { type: "chat", supports: { streaming: true, tool_calls: true, vision: true, reasoning_effort: ["low", "medium", "high", "xhigh", "max"] },
      limits: { max_context_window_tokens: 1050000, max_output_tokens: 128000 } } }] }, native)[0];
}
for (const { api, id } of cases) {
  test(`installed native ${id ?? api}: text, tool dispatch payload and second-turn echo`, enabled, async () => {
    const { githubCopilotProvider } = await load("@earendil-works/pi-ai/providers/github-copilot");
    const { createAssistantMessageEventStream } = await load("@earendil-works/pi-ai/utils/event-stream");
    const { normalizeContext } = await load("@earendil-works/pi-ai/utils/transcript");
    const native = githubCopilotProvider(); const chosen = selectModel(native, api, id);
    assert.ok(chosen, "installed catalog contains requested API");
    const requests = [], callbacks = []; let turn = 0;
    const p = makeProvider(native, createAssistantMessageEventStream, { sleep: async () => {}, fetch: async (url, init) => {
      const bodyText = typeof init.body === "string" ? init.body : await new Response(init.body).text();
      requests.push({ url, headers: init.headers, body: JSON.parse(bodyText) });
      return sse(fixtures(api, turn++ === 0));
    } });
    const options = { apiKey: "gho_OFFLINE_DUMMY", maxRetries: 0, sessionId: "session-fixture", onProviderStreamEvent: (e, m) => callbacks.push(m.provider) };
    const tools = [{ name: "read", description: "Read one local fixture", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
    const context = { messages: [{ role: "user", content: "Read fixture.txt", timestamp: Date.now() }], tools };
    const first = await p.streamSimple(chosen, normalizeContext(context), options).result();
    assert.equal(first.stopReason, "toolUse", first.errorMessage);
    const call = first.content.find(c => c.type === "toolCall"); assert.equal(call.name, "read"); assert.deepEqual(call.arguments, { path: "fixture.txt" });
    assert.equal(first.provider, "pi-copilot-provider"); assert.equal(first.usage.input, 9); assert.equal(first.usage.output, 4);
    const second = await p.streamSimple(chosen, normalizeContext({ ...context, messages: [...context.messages, first,
      { role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: "contents-fixture" }], isError: false, timestamp: Date.now() }] }), options).result();
    assert.equal(second.stopReason, "stop", second.errorMessage); assert.equal(second.content.find(c => c.type === "text").text, "fixture result");
    assert.equal(requests.length, 2); assert.ok(JSON.stringify(requests[1].body).includes("call-fixture"));
    assert.ok(callbacks.every(id => id === "pi-copilot-provider"));
    assert.equal(requests[0].headers.get("authorization"), "Bearer gho_OFFLINE_DUMMY");
    assert.equal(requests[0].headers.get("copilot-integration-id"), "copilot-developer-cli");
  });
  test(`installed native ${id ?? api}: partial tool EOF cannot execute or replay`, enabled, async () => {
    const { githubCopilotProvider } = await load("@earendil-works/pi-ai/providers/github-copilot");
    const { createAssistantMessageEventStream } = await load("@earendil-works/pi-ai/utils/event-stream");
    const { normalizeContext } = await load("@earendil-works/pi-ai/utils/transcript");
    const { isRetryableAssistantError } = await load("@earendil-works/pi-ai/utils/retry");
    const native = githubCopilotProvider(), chosen = selectModel(native, api, id); let calls = 0;
    const p = makeProvider(native, createAssistantMessageEventStream, { sleep: async () => {}, fetch: async () => {
      calls++; return sse(fixtures(api, true).slice(0, api === "openai-completions" ? 1 : 3));
    } });
    const stream = p.streamSimple(chosen, normalizeContext({ messages: [{ role: "user", content: "Read fixture.txt", timestamp: Date.now() }] }), { apiKey: "gho_OFFLINE_DUMMY" });
    const events = []; for await (const event of stream) events.push(event);
    const result = await stream.result();
    assert.equal(result.stopReason, "error"); assert.match(result.errorMessage, /incomplete/); assert.equal(calls, 1);
    assert.equal(result.content.some(c => c.type === "toolCall"), false); assert.equal(isRetryableAssistantError(result), false);
    for (const event of events.filter(e => e.type === "toolcall_start" || e.type === "toolcall_delta"))
      assert.equal(event.partial.content[event.contentIndex].type, "toolCall", "queued native tool updates retain dispatch shape");
  });
}
