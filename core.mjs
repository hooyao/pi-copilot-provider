import { randomUUID } from "node:crypto";
import { CAPI_BASE_URL, PROVIDER_ID, checkAbort, createOAuth, sleep } from "./oauth.mjs";

const PATHS = new Set(["/chat/completions", "/responses", "/v1/messages", "/v1/decisions", "/v1/systemone"]);
const DEFAULT_RETRIES = 2;
const DEFAULT_DELAY_LIMIT = 60000;
const transient = /fetch failed|network.?error|connection.?error|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|socket hang up|terminated|timed? out|timeout|ended without|stream ended before|upstream_stream_read_error|overloaded|server_busy|"type"\s*:\s*"api_error"/iu;
const quota = /insufficient_quota|quota exceeded|out of budget|billing|monthly usage limit|subscription_sharing_usage_limit_exceeded/iu;

function completion(api, data) {
  if (api === "anthropic-messages") return data.type === "message_stop";
  if (api === "openai-responses") return ["response.completed", "response.incomplete", "response.failed"].includes(data.type);
  return Array.isArray(data.choices) && data.choices.some(choice => typeof choice.finish_reason === "string" && choice.finish_reason.length > 0);
}
function incomplete(state) {
  state.incomplete = true;
  return new Error("pi-copilot-provider response incomplete.");
}

/** Observe protocol completion while forwarding the original bytes to Pi's parser. */
function guardBody(response, api, state) {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = "", terminal = false;
  function frames(text, final = false) {
    pending += text;
    // A damaged peer must not make the completion guard retain an unbounded frame.
    if (pending.length > 4 * 1024 * 1024) throw incomplete(state);
    const blocks = pending.split(/\r\n\r\n|\n\n|\r\r/u);
    pending = final ? "" : blocks.pop();
    for (const block of blocks) {
      const data = block.split(/\r\n|\n|\r/u).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      try { if (completion(api, JSON.parse(data))) terminal = true; } catch { /* Pi's native parser reports invalid JSON. */ }
    }
  }
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          frames(decoder.decode(), true);
          if (!terminal) throw incomplete(state);
          controller.close(); reader.releaseLock();
        } else { frames(decoder.decode(value, { stream: true })); controller.enqueue(value); }
      } catch {
        controller.error(incomplete(state));
        await reader.cancel().catch(() => {});
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** The custom app has one credential audience. Redirects and other hosts fail closed. */
export function guardedFetch({ fetch: fetchImpl, apiKey, state, api, signal }) {
  return async (input, init = {}) => {
    checkAbort(signal);
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== CAPI_BASE_URL || url.username || url.password || !PATHS.has(url.pathname)) {
      state.blocked = true;
      throw new Error("pi-copilot-provider endpoint is outside the custom-app credential audience.");
    }
    if (typeof apiKey !== "string" || !apiKey || /[\s\u0000-\u001f]/u.test(apiKey)) {
      state.authMissing = true;
      throw new Error("pi-copilot-provider authorization is missing.");
    }
    const headers = new Headers(request.headers);
    headers.set("authorization", `Bearer ${apiKey}`);
    headers.delete("x-api-key");
    headers.set("copilot-integration-id", "copilot-developer-cli");
    // Mirror the GitHub Copilot editor client's version headers.
    headers.set("x-github-api-version", "2026-01-09");
    headers.set("editor-version", "vscode/1.95.0");
    headers.set("editor-plugin-version", "copilot-chat/0.46.0");
    // Keep Pi's native vision/initiator, attribution, session, and beta headers.
    let response;
    try {
      response = await fetchImpl(request.url, { ...init, method: request.method,
        headers, redirect: "error", signal: signal ? AbortSignal.any([signal, request.signal]) : request.signal,
        ...(init.body === undefined && request.body ? { body: request.body, duplex: "half" } : {}) });
    } catch {
      checkAbort(signal);
      state.network = true;
      throw new Error("pi-copilot-provider request transport failed.");
    }
    state.status = response.status;
    state.retryAfter = response.headers.get("retry-after");
    state.retryAfterMs = response.headers.get("retry-after-ms");
    state.shouldRetry = response.headers.get("x-should-retry");
    return response.ok ? guardBody(response, api, state) : response;
  };
}

function retryDelay(state, attempt, now) {
  const milliseconds = Number(state.retryAfterMs);
  if (state.retryAfterMs !== null && state.retryAfterMs !== undefined && Number.isFinite(milliseconds) && milliseconds >= 0) return milliseconds;
  if (state.retryAfter) {
    const seconds = Number(state.retryAfter);
    const value = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(state.retryAfter) - now();
    if (Number.isFinite(value)) return Math.max(0, value);
  }
  return Math.min(500 * 2 ** attempt, 8000);
}
function retryable(state, error) {
  if (state.blocked || state.authMissing || state.shouldRetry === "false" || quota.test(error ?? "")) return false;
  if (state.status !== undefined && state.status !== 200) return state.status === 408 || state.status === 429 || (state.status >= 500 && state.status <= 599);
  return state.incomplete || state.network || transient.test(error ?? "");
}
function errorText(state, output, aborted, rawError = "") {
  if (aborted) return "pi-copilot-provider operation cancelled.";
  if (output) return "pi-copilot-provider response incomplete after output began. The request was not repeated; unfinished tool calls were discarded. Review the partial reply before continuing.";
  if (state.blocked) return "pi-copilot-provider endpoint is outside this OAuth app's audience. Use the built-in custom provider endpoint.";
  if (state.authMissing || state.status === 401) return "pi-copilot-provider authorization was rejected. Run /login and choose pi-copilot-provider.";
  if (state.status === 403) return "pi-copilot-provider access was denied. Check your subscription and organization OAuth app restrictions, then sign in again.";
  if (state.status === 402 || quota.test(rawError)) return "pi-copilot-provider account allowance is exhausted. Check your subscription and usage settings.";
  if (state.status === 400 || state.status === 404 || state.status === 422) return "pi-copilot-provider rejected this model or request. Check the selected model and its supported features; try another built-in model.";
  if (state.delayTooLong) return "pi-copilot-provider requested a wait longer than the automatic delay limit. Try again later, after the service's requested wait.";
  if (state.incomplete) return "pi-copilot-provider response incomplete before output began. Automatic attempts exhausted. Try again later.";
  if (state.status === 429 || (state.status >= 500 && state.status <= 599)) return "pi-copilot-provider is busy. Automatic attempts exhausted. Try again later.";
  if (state.network || transient.test(rawError)) return "pi-copilot-provider could not complete delivery. Automatic attempts exhausted. Check your connection and try again later.";
  return "pi-copilot-provider could not complete this request. Check the selected model and your subscription; try another model or sign in again.";
}
function emptyMessage(model) {
  return { role: "assistant", content: [], api: model.api, provider: PROVIDER_ID, model: model.id, timestamp: Date.now(), stopReason: "pending",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

/** Reuse installed Pi transports and catalog; only identity/auth/recovery changes. */
export function makeProvider(native, createStream, deps = {}) {
  if (!native || native.id !== "github-copilot") throw new Error("Pi 1.10.x GitHub pi-copilot-provider is required.");
  const remapModel = model => ({ ...model, provider: PROVIDER_ID, baseUrl: CAPI_BASE_URL });
  const nativeModel = model => ({ ...model, provider: "github-copilot", baseUrl: CAPI_BASE_URL });
  function retryBudget(options) {
    const configured = deps.retryPolicy?.() ?? deps.maxRetries;
    if (configured !== undefined) {
      if (!Number.isInteger(configured) || configured < 0 || configured > 3) throw new Error("pi-copilot-provider custom maxRetries must be an integer from zero to three.");
      return configured;
    }
    // Pi 1.10.x injects zero by default to disable native SDK retries. This
    // provider owns recovery, so its explicit opt-out lives in custom config.
    return Number.isInteger(options.maxRetries) && options.maxRetries > 0 ? Math.min(options.maxRetries, 3) : DEFAULT_RETRIES;
  }
  function run(method, model, context, options = {}) {
    const stream = createStream();
    if (deps.catalog) {
      const known = deps.catalog.getAllModels().find(entry => entry.id === model.id);
      if (!known) {
        const error = emptyMessage(remapModel(model));
        error.stopReason = "error";
        error.errorMessage = "pi-copilot-provider model is absent from the current Copilot catalog. Refresh /model and choose an available model.";
        stream.push({ type: "error", reason: "error", error }); stream.end(); return stream;
      }
      // Pi synthesizes picker-external CLI IDs. Use the backend's exact entry
      // for hidden models too, retaining their endpoint and tool capabilities.
      model = known;
    }
    const customModel = remapModel(model);
    const mappedContext = { ...context, messages: context.messages.map(message => message.role === "assistant" && message.provider === PROVIDER_ID ? { ...message, provider: "github-copilot" } : message) };
    const limit = retryBudget(options);
    const delayLimit = typeof options.maxRetryDelayMs === "number" && options.maxRetryDelayMs > 0 ? options.maxRetryDelayMs : DEFAULT_DELAY_LIMIT;
    const wait = deps.sleep ?? sleep;
    const now = deps.now ?? Date.now;
    const requestId = randomUUID();
    const mappedMessages = new WeakMap();
    function remapMessage(message) {
      if (!message) return emptyMessage(customModel);
      let mapped = mappedMessages.get(message);
      if (!mapped) { mapped = {}; mappedMessages.set(message, mapped); }
      Object.assign(mapped, message, { provider: PROVIDER_ID });
      // SDK error bodies may contain credentials or prompts; only our terminal
      // path supplies the user-facing error, never the native exception text.
      delete mapped.errorMessage;
      if (mapped.deferred?.provider === "github-copilot") mapped.deferred = { ...mapped.deferred, provider: PROVIDER_ID };
      return mapped;
    }
    function mappedEvent(event) {
      return { ...event, ...(event.partial ? { partial: remapMessage(event.partial) } : {}),
        ...(event.message ? { message: remapMessage(event.message) } : {}), ...(event.error ? { error: remapMessage(event.error) } : {}) };
    }
    let latest = emptyMessage(customModel), output = false;
    (async () => {
      for (let attempt = 0; ; attempt++) {
        const state = {};
        let start, failure, terminal = false;
        try {
          checkAbort(options.signal);
          const fetchImpl = options.fetch ?? deps.fetch ?? ((...args) => globalThis.fetch(...args));
          const wrappedOptions = { ...options, maxRetries: 0,
            fetch: guardedFetch({ fetch: fetchImpl, apiKey: options.apiKey, state, api: model.api, signal: options.signal }),
            ...(options.onPayload ? { onPayload: (payload) => options.onPayload(payload, customModel) } : {}),
            ...(options.onResponse ? { onResponse: (response) => options.onResponse(response, customModel) } : {}),
            onProviderStreamEvent: async raw => {
              await deps.onProviderStreamEvent?.(raw, customModel, requestId);
              await options.onProviderStreamEvent?.(raw, customModel);
            },
          };
          const source = native[method](nativeModel(model), mappedContext, wrappedOptions);
          for await (const event of source) {
            checkAbort(options.signal);
            latest = event.partial ?? event.message ?? event.error ?? latest;
            if (event.type === "start") { start = event; continue; }
            if (event.type === "error") { failure = event; terminal = true; break; }
            if (event.type === "done") {
              if (start && !output) stream.push(mappedEvent(start));
              stream.push(mappedEvent(event)); stream.end(); return;
            }
            if (!output) { if (start) stream.push(mappedEvent(start)); else stream.push({ type: "start", partial: remapMessage(latest) }); }
            output = true;
            stream.push(mappedEvent(event));
          }
          if (!terminal) { state.incomplete = true; failure = { error: latest }; }
        } catch (error) { failure = { error: latest, thrown: error }; }
        const rawError = failure?.error?.errorMessage ?? failure?.thrown?.message ?? "";
        const aborted = options.signal?.aborted || failure?.reason === "aborted" || failure?.thrown?.name === "AbortError";
        const canRetry = !aborted && !output && attempt < limit && retryable(state, rawError);
        if (canRetry) {
          const delay = retryDelay(state, attempt, now);
          if (delay <= delayLimit) {
            try { await wait(delay, options.signal); checkAbort(options.signal); continue; }
            catch { /* Emit the same terminal cancellation shape as native streaming. */ }
          } else state.delayTooLong = true;
        }
        const isAborted = aborted || options.signal?.aborted;
        const partial = remapMessage(latest);
        // Pi may still be consuming queued toolcall_start updates. Do not
        // remove calls from their shared live helper; sanitize a terminal copy.
        const result = { ...partial, content: partial.content.filter(block => block.type !== "toolCall") };
        result.stopReason = isAborted ? "aborted" : "error";
        result.errorMessage = errorText(state, output, isAborted, rawError);
        // Pi's outer retry classifier works on error text. Our terminal messages
        // deliberately do not match it: this provider already owns the retry budget.
        stream.push({ type: "error", reason: result.stopReason, error: result }); stream.end(); return;
      }
    })().catch(() => {
      const result = emptyMessage(customModel);
      result.stopReason = options.signal?.aborted ? "aborted" : "error";
      result.errorMessage = errorText({}, output, options.signal?.aborted);
      stream.push({ type: "error", reason: result.stopReason, error: result }); stream.end();
    });
    return stream;
  }
  async function classify(model, context, options = {}) {
    const limit = retryBudget(options);
    const delayLimit = typeof options.maxRetryDelayMs === "number" && options.maxRetryDelayMs > 0 ? options.maxRetryDelayMs : DEFAULT_DELAY_LIMIT;
    for (let attempt = 0; ; attempt++) {
      const state = {};
      let result;
      try {
        checkAbort(options.signal);
        result = await native.classify(nativeModel(model), context, { ...options, maxRetries: 0,
          fetch: guardedFetch({ fetch: options.fetch ?? deps.fetch ?? ((...args) => globalThis.fetch(...args)), apiKey: options.apiKey, state, api: model.api, signal: options.signal }),
          ...(options.onResponse ? { onResponse: response => options.onResponse(response, remapModel(model)) } : {}),
        });
      } catch {
        result = { api: model.api, model: model.id, answers: {}, stopReason: "error", timestamp: Date.now() };
      }
      if (result.stopReason !== "error" && !options.signal?.aborted) return { ...result, provider: PROVIDER_ID };
      if (!options.signal?.aborted && result.stopReason !== "aborted" && attempt < limit && retryable(state, result.errorMessage)) {
        const delay = retryDelay(state, attempt, deps.now ?? Date.now);
        if (delay <= delayLimit) {
          try { await (deps.sleep ?? sleep)(delay, options.signal); checkAbort(options.signal); continue; } catch { /* Terminal below. */ }
        } else state.delayTooLong = true;
      }
      const aborted = options.signal?.aborted || result.stopReason === "aborted";
      return { ...result, provider: PROVIDER_ID, answers: {}, stopReason: aborted ? "aborted" : "error", errorMessage: errorText(state, false, aborted, result.errorMessage) };
    }
  }
  return {
    id: PROVIDER_ID, name: "pi-copilot-provider", baseUrl: CAPI_BASE_URL,
    auth: { oauth: deps.auth ?? createOAuth(deps.oauth) },
    getModels: () => (deps.catalog?.getModels() ?? native.getModels()).map(remapModel),
    getAllModels: () => (deps.catalog?.getAllModels() ?? native.getAllModels?.() ?? native.getModels()).map(remapModel),
    ...(deps.catalog ? { refreshModels: context => deps.catalog.refreshModels(context),
      filterModels: (models, credential) => deps.catalog.filterModels(models, credential),
      filterAllModels: (models, credential) => deps.catalog.filterAllModels(models, credential) } : {}),
    stream: (model, context, options) => run("stream", model, context, options),
    streamSimple: (model, context, options) => run("streamSimple", model, context, options),
    ...(native.classify ? { classify } : {}),
  };
}
