import { appendFileSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import dgram from "node:dgram";

// Loaded before the real Pi CLI. No request may fall through to the network.
const config = JSON.parse(readFileSync(process.env.PI_SMOKE_CONFIG, "utf8"));
let inferenceRequests = 0;
function record(value) {
  appendFileSync(config.requestsPath, JSON.stringify(value) + "\n");
}
function forbiddenNetwork() {
  record({ kind: "blocked-network" });
  throw new Error("Offline Pi acceptance blocked an outbound socket");
}
net.Socket.prototype.connect = forbiddenNetwork;
tls.connect = forbiddenNetwork;
http.request = http.get = https.request = https.get = forbiddenNetwork;
dgram.Socket.prototype.send = forbiddenNetwork;
syncBuiltinESMExports();

function event(type, fields = {}) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
}
function responseEvents(call, text, ending = "complete") {
  const id = `resp_offline_${inferenceRequests}`;
  const itemId = call ? `fc_offline_${inferenceRequests}` : `msg_offline_${inferenceRequests}`;
  const initial = { id, object: "response", status: "in_progress", output: [] };
  const chunks = [event("response.created", { response: initial })];
  let item;
  if (call) {
    const argumentsText = JSON.stringify(call.arguments);
    item = { type: "function_call", id: itemId, call_id: `call_${inferenceRequests}`, name: call.name, arguments: argumentsText, status: "completed" };
    chunks.push(event("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } }));
    const partial = ending === "complete" ? argumentsText : '{"path":"should-never-exist.txt","content":"unsafe';
    chunks.push(event("response.function_call_arguments.delta", { item_id: itemId, output_index: 0, delta: partial }));
    if (ending === "complete") chunks.push(event("response.function_call_arguments.done", { item_id: itemId, output_index: 0, arguments: argumentsText }));
  } else {
    item = { type: "message", id: itemId, role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
    chunks.push(event("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }));
    chunks.push(event("response.content_part.added", { item_id: itemId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } }));
    chunks.push(event("response.output_text.delta", { item_id: itemId, output_index: 0, content_index: 0, delta: text }));
    if (ending === "complete") chunks.push(event("response.output_text.done", { item_id: itemId, output_index: 0, content_index: 0, text }));
  }
  if (ending === "complete") {
    chunks.push(event("response.output_item.done", { output_index: 0, item }));
    chunks.push(event("response.completed", { response: { ...initial, status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } } }));
    chunks.push("data: [DONE]\n\n");
  }
  const bytes = new TextEncoder().encode(chunks.join(""));
  let emitted = false;
  const body = new ReadableStream({
    pull(controller) {
      if (!emitted) {
        emitted = true;
        controller.enqueue(bytes);
        return;
      }
      if (ending === "drop") controller.error(new TypeError("terminated: synthetic offline stream interruption"));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream", "x-request-id": id } });
}

const offlineFetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const headers = Object.fromEntries(request.headers);
  const raw = await request.text();
  let body;
  try { body = raw ? JSON.parse(raw) : undefined; } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
  const refresh = url.origin === "https://github.com" && url.pathname === "/login/oauth/access_token";
  if (refresh) {
    const checks = {
      clientIdMatches: body?.client_id === config.defaultClientId,
      grantTypeMatches: body?.grant_type === "refresh_token",
      refreshMatches: body?.refresh_token === config.expectedRefresh,
      hasClientSecret: body && Object.keys(body).some(key => /secret/i.test(key)),
    };
    record({ kind: "refresh", method: request.method, url: request.url, ...checks });
    if (config.scenario !== "refresh-rotation" || !config.allowRefresh) throw new Error("Offline Pi acceptance refused an unexpected refresh");
    if (request.method !== "POST" || !checks.clientIdMatches || !checks.grantTypeMatches || !checks.refreshMatches || checks.hasClientSecret) {
      return Response.json({ error: "invalid_request", error_description: "Offline refresh contract mismatch" }, { status: 400 });
    }
    return Response.json({ access_token: config.rotatedAccess, refresh_token: config.rotatedRefresh, expires_in: 3600, refresh_token_expires_in: 15552000, token_type: "bearer", scope: "read:user" });
  }
  const inference = request.method === "POST" && /\/responses\/?$/.test(url.pathname);
  if (inference) inferenceRequests++;
  const authorizationMatches = headers.authorization === `Bearer ${config.expectedAccess}`;
  const capturedHeaders = config.scenario === "refresh-rotation" ? { ...headers, authorization: "<redacted synthetic credential>" } : headers;
  record({ kind: inference ? "inference" : "fetch", method: request.method, url: request.url, headers: capturedHeaders, body, attempt: inferenceRequests, ...(config.scenario === "refresh-rotation" ? { authorizationMatches } : {}) });
  if (!new Set(["api.githubcopilot.com", "api.individual.githubcopilot.com"]).has(url.hostname)) {
    throw new Error(`Offline Pi acceptance refused unexpected host ${url.hostname}`);
  }
  if (request.method === "GET" && /\/models\/?$/.test(url.pathname)) {
    const selected = { id: config.model, name: config.model, model_picker_enabled: !config.catalogHidden, supported_endpoints: ["/responses"], capabilities: { type: "chat", supports: { tool_calls: true, streaming: true, vision: true, reasoning_effort: ["low", "medium", "high", "xhigh", "max"] }, limits: { max_context_window_tokens: 1050000, max_output_tokens: 128000 } } };
    // A visible model on another API exercises Pi's hidden-ID fallback. The
    // provider must still dispatch the hidden ID using its exact Responses entry.
    return Response.json({ data: config.catalogHidden ? [
      { ...selected, id: "offline-picker-anchor", name: "Offline picker anchor", model_picker_enabled: true, supported_endpoints: ["/chat/completions"] }, selected,
    ] : [selected] });
  }
  if (!inference) throw new Error(`Offline Pi acceptance refused unexpected request ${request.method} ${url.pathname}`);
  if (inferenceRequests > 12) throw new Error("Offline Pi acceptance detected an unbounded request loop");
  const scenario = config.scenario;
  if (scenario === "transient-retry" && inferenceRequests === 1 || scenario === "retries-exhausted") {
    return Response.json({ error: { type: "server_error", message: "Offline upstream temporarily unavailable" } }, { status: 503, headers: { "retry-after": "0" } });
  }
  if (scenario === "authentication-error") {
    return Response.json({ error: { type: "authentication_error", message: "Offline custom OAuth access rejected" } }, { status: 401 });
  }
  if (scenario === "quota-error") {
    return Response.json({ error: { type: "insufficient_quota", message: "Offline account quota exhausted" } }, { status: 429 });
  }
  if (scenario.startsWith("partial-")) {
    const call = scenario.includes("tool") ? { name: "write", arguments: {} } : undefined;
    return responseEvents(call, "OFFLINE_PARTIAL_CONTENT", scenario.endsWith("drop") ? "drop" : "eof");
  }
  if (scenario === "refresh-rotation") return responseEvents(undefined, "OFFLINE_REFRESH_COMPLETE");
  if (scenario !== "tool-task") return responseEvents(undefined, "OFFLINE_RETRY_RECOVERED");
  const calls = [
    { name: "read", arguments: { path: "numbers.txt" } },
    { name: "write", arguments: { path: "answer.txt", content: `${config.sum}\n` } },
    { name: "edit", arguments: { path: "answer.txt", edits: [{ oldText: `${config.sum}\n`, newText: config.expectedAnswer }] } },
    { name: "read", arguments: { path: "answer.txt" } },
  ];
  const call = calls[inferenceRequests - 1];
  if (inferenceRequests > calls.length + 1) throw new Error("Offline tool task repeated a completed turn");
  if (config.mutation === "wrong-tool-arguments" && call?.name === "write") call.arguments.content = "WRONG\n";
  return responseEvents(call, `OFFLINE_TOOL_TASK_COMPLETE\n${config.expectedAnswer}`);
};
// Pi configures undici at startup and installs its fetch. Keep this deliberately
// supplied offline override in place while allowing its other globals to load.
Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => offlineFetch, set: () => {} });
