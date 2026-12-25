import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_CLIENT_ID, createOAuth } from "./oauth.mjs";

/** Only public provider settings live here; Pi's OAuth store owns all tokens. */
export function createConfig(options = {}) {
  let directory = options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  if (directory === "~") directory = homedir();
  else if (/^~[\\/]/u.test(directory)) directory = join(homedir(), directory.slice(2));
  const path = join(isAbsolute(directory) ? directory : resolve(directory), "pi-copilot-provider.json");
  function fail(detail) { return new Error(`pi-copilot-provider configuration ${detail}: ${path}. Use a JSON object with optional public appId and maxRetries (zero to three), then sign in again.`); }
  function ensure() {
    try {
      mkdirSync(isAbsolute(directory) ? directory : resolve(directory), { recursive: true });
      writeFileSync(path, "{}\n", { encoding: "utf8", flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error?.code !== "EEXIST") throw fail("could not be created");
    }
    return path;
  }
  function read() {
    ensure();
    let body;
    try {
      if (statSync(path).size > 65536) throw fail("is too large");
      body = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/u, ""));
    } catch { throw fail("could not be read as a small JSON object"); }
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["appId", "maxRetries"].includes(key))) throw fail("contains unsupported fields");
    if (body.appId !== undefined && (typeof body.appId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/u.test(body.appId))) throw fail("has an invalid appId");
    if (body.maxRetries !== undefined && (!Number.isInteger(body.maxRetries) || body.maxRetries < 0 || body.maxRetries > 3)) throw fail("has an invalid maxRetries");
    return { appId: body.appId ?? DEFAULT_CLIENT_ID, maxRetries: body.maxRetries };
  }
  return { path, ensure, read };
}

/** Re-read settings for each auth operation, so edits cannot mix credential issuers. */
export function createConfiguredOAuth(config, deps = {}) {
  const instances = new Map();
  const info = `pi-copilot-provider configuration: ${config.path}. Set appId here to use your own public OAuth app; no client secret or token belongs in this file.`;
  function current() {
    const { appId } = config.read();
    if (!instances.has(appId)) instances.set(appId, createOAuth({ ...deps, clientId: appId }));
    return instances.get(appId);
  }
  async function withPath(operation) {
    try { return await operation(); } catch (error) {
      if (error?.name === "AbortError") throw error;
      const message = error instanceof Error ? error.message : "pi-copilot-provider authentication failed.";
      throw new Error(message.includes(config.path) ? message : `${message} Configuration: ${config.path}`);
    }
  }
  return {
    name: "pi-copilot-provider", isSubscription: true,
    loginLabel: "Sign in with a public GitHub OAuth app",
    login(interaction, options) {
      interaction.notify({ type: "info", message: info });
      return withPath(() => current().login({ ...interaction, notify(event) {
        interaction.notify(event);
        // Pi's showDeviceCode clears preceding info. Append the path after it,
        // when showInfo retains the device URL/code and the path together.
        if (event.type === "device_code") interaction.notify({ type: "info", message: info });
      } }, options));
    },
    refresh(credential, signal) { return withPath(() => current().refresh(credential, signal)); },
    toAuth(credential) { return withPath(() => current().toAuth(credential)); },
  };
}
