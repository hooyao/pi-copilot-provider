import { createHash } from "node:crypto";
import { CAPI_BASE_URL, PROVIDER_ID, checkAbort } from "./oauth.mjs";

const ENDPOINTS = new Map([["/responses", "openai-responses"], ["/chat/completions", "openai-completions"], ["/v1/messages", "anthropic-messages"]]);
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const positive = value => Number.isSafeInteger(value) && value > 0;
const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Only facts explicitly returned by CAPI establish new model capabilities. */
export function parseCatalog(body, native) {
  if (!body || !Array.isArray(body.data)) throw new Error("pi-copilot-provider catalog response is invalid.");
  const known = new Map(native.getModels().map(model => [model.id, model]));
  const models = new Map();
  for (const row of body.data) {
    const capability = row?.capabilities;
    const supports = capability?.supports, limits = capability?.limits;
    const endpoints = row?.supported_endpoints;
    const api = Array.isArray(endpoints) ? [...ENDPOINTS].find(([endpoint]) => endpoints.includes(endpoint))?.[1] : undefined;
    if (capability?.type !== "chat" || typeof row.id !== "string" || !/^[\w.-]{1,200}$/u.test(row.id) ||
        !api || supports?.streaming !== true || !positive(limits?.max_context_window_tokens) || !positive(limits?.max_output_tokens)) continue;
    const original = known.get(row.id);
    const sameApi = original?.api === api;
    const effort = Array.isArray(supports.reasoning_effort) ? supports.reasoning_effort.filter(value => typeof value === "string") : [];
    const thinkingLevelMap = Object.fromEntries(LEVELS.map(level => [level, effort.includes(level === "off" ? "none" : level) ? (level === "off" ? "none" : level) : null]));
    const vision = supports.vision === true;
    const images = limits.vision;
    models.set(row.id, { ...(sameApi ? original : {}), id: row.id,
      name: typeof row.name === "string" && row.name ? row.name : row.id,
      type: "chat", provider: PROVIDER_ID, baseUrl: CAPI_BASE_URL, api,
      contextWindow: limits.max_context_window_tokens, maxTokens: limits.max_output_tokens,
      reasoning: effort.some(level => level !== "none"), thinkingLevelMap,
      input: vision ? ["text", "image"] : ["text"], cost: original?.cost ?? { ...zeroCost },
      compat: { ...(sameApi ? original.compat : {}),
        ...(api === "openai-completions" ? { supportsReasoningEffort: effort.length > 0 } : {}),
        ...(api !== "anthropic-messages" && supports.structured_outputs === true ? { supportsStrictMode: true } : {}),
      },
      ...(vision && images ? { inputLimits: { ...(sameApi ? original.inputLimits : {}), images: {
        ...(sameApi ? original.inputLimits?.images : {}),
        ...(positive(images.max_prompt_images) ? { maxPerRequest: images.max_prompt_images } : {}),
        ...(positive(images.max_prompt_image_size) ? { resize: { ...(sameApi ? original.inputLimits?.images?.resize : {}), maxBytes: images.max_prompt_image_size } } : {}),
      } } } : {}),
      copilotPickerVisible: row.model_picker_enabled === true,
    });
  }
  return [...models.values()];
}

/** Pi's catalog store owns persistence; its generation-checked publication owns state. */
export function createCatalog(native, oauth, deps = {}) {
  let models = [], binding;
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? (() => {});
  const fingerprint = credential => credential?.type === "oauth" && typeof credential.access === "string" && credential.access
    ? `pi-copilot-catalog-v1:${createHash("sha256").update(JSON.stringify([
      credential.issuer, credential.oauthClientId, credential.capiBaseUrl, credential.catalogIdentity ?? credential.access,
    ])).digest("hex")}` : undefined;
  return {
    getModels: () => models.filter(model => model.copilotPickerVisible === true),
    getAllModels: () => models,
    filterModels: (items, credential) => fingerprint(credential) === binding ? items : [],
    filterAllModels: (items, credential) => fingerprint(credential) === binding ? items : [],
    async refreshModels(context) {
      if (context.signal.aborted) return;
      const identity = fingerprint(context.credential);
      const stored = context.stored;
      if (binding !== identity) {
        if (!(await context.publish({ update: () => { models = []; binding = identity; } }))) return;
      }
      if (!identity) return;
      let authorized = false;
      try {
        if (context.baseUrl !== undefined && context.baseUrl.replace(/\/+$/u, "") !== CAPI_BASE_URL) throw new Error("origin");
        const auth = await oauth.toAuth(context.credential);
        if (auth.baseUrl !== CAPI_BASE_URL || !auth.apiKey || /[\s\u0000-\u001f]/u.test(auth.apiKey)) throw new Error("auth");
        authorized = true;
        const matching = stored?.etag === identity && Array.isArray(stored.models);
        if (matching && !(await context.publish({ update: () => {
          models = stored.models.filter(model => model.provider === PROVIDER_ID && model.baseUrl === CAPI_BASE_URL && [...ENDPOINTS.values()].includes(model.api));
        } }))) return;
        if (!context.allowNetwork || context.signal.aborted) return;
        if (!context.force && matching && Number.isFinite(stored.checkedAt) && now() - stored.checkedAt >= 0 && now() - stored.checkedAt < 300000) return;
        const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args));
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(10000)]);
        const response = await fetchImpl(`${CAPI_BASE_URL}/models`, { method: "GET", redirect: "error", signal,
          headers: { accept: "application/json", authorization: `Bearer ${auth.apiKey}`, "copilot-integration-id": "copilot-developer-cli",
            "x-github-api-version": "2026-01-09", "editor-version": "vscode/1.95.0", "editor-plugin-version": "copilot-chat/0.46.0" } });
        if (!response.ok) throw new Error("response");
        const refreshed = parseCatalog(await response.json(), native);
        checkAbort(context.signal);
        await context.publish({ persist: { models: refreshed, checkedAt: now(), etag: identity }, update: () => { models = refreshed; binding = identity; } });
      } catch {
        if (!authorized) await context.publish({ update: () => { models = []; } });
        if (!context.signal.aborted) warn(models.length
          ? "pi-copilot-provider model catalog refresh failed; using the cached catalog for this login. Retry /model when connected."
          : "pi-copilot-provider model catalog is unavailable for this login. Check the connection and app settings, or run /login, then retry /model.");
      }
    },
  };
}
