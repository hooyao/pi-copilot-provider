import { createHash, randomUUID } from "node:crypto";

export const PROVIDER_ID = "pi-copilot-provider";
export const DEFAULT_CLIENT_ID = "Ov23liJaRejZAdLHtik4";
export const CAPI_BASE_URL = "https://api.githubcopilot.com";
const ISSUER = "https://github.com";
const TOKEN_URL = `${ISSUER}/login/oauth/access_token`;
const LOGIN_HINT = "Run /login and choose pi-copilot-provider.";

export function cancelled() {
  const error = new Error("pi-copilot-provider operation cancelled.");
  error.name = "AbortError";
  return error;
}
export function checkAbort(signal) {
  if (signal?.aborted) throw cancelled();
}
export function sleep(ms, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

const actions = {
  device_flow_disabled: "Enable Device Flow in the OAuth app settings, then sign in again.",
  incorrect_client_credentials: "Check appId in pi-copilot-provider.json against your public OAuth app ID.",
  invalid_client: "Check appId in pi-copilot-provider.json against your public OAuth app ID.",
  access_denied: "Authorization was declined. Start sign-in again if you want to grant access.",
  expired_token: `Authorization expired. ${LOGIN_HINT}`,
  bad_refresh_token: `The renewal credential was rejected. ${LOGIN_HINT}`,
  invalid_grant: `The renewal credential was rejected. ${LOGIN_HINT}`,
  revoked_token: `Authorization was revoked. ${LOGIN_HINT}`,
  unsupported_grant_type: "The OAuth app does not support this grant. Check its Device Flow settings.",
};
function oauthError(stage, code, status) {
  const known = Object.hasOwn(actions, code ?? "");
  return new Error(`pi-copilot-provider ${stage} failed${known ? ` (${code})` : ""}${status ? ` [HTTP ${status}]` : ""}. ${known ? actions[code] : `Check GitHub availability and the public OAuth app settings. ${LOGIN_HINT}`}`);
}
const seconds = value => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const token = value => typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f]/u.test(value) ? value : undefined;

/** Pi persists these credentials and serializes refresh through its own store lock. */
export function createOAuth(deps = {}) {
  const clientId = deps.clientId ?? DEFAULT_CLIENT_ID;
  if (typeof clientId !== "string" || !/^[A-Za-z0-9._-]{1,128}$/u.test(clientId))
    throw new Error("pi-copilot-provider appId must be a public OAuth app ID.");
  if (clientId === "Iv1.b507a08c87ecfe98")
    throw new Error("The official Copilot Plugin app requires exchanged credentials. Use Pi's github-copilot provider or a public custom-app ID instead.");
  const fetchImpl = deps.fetch ?? ((...args) => globalThis.fetch(...args));
  const now = deps.now ?? Date.now;
  const wait = deps.sleep ?? sleep;
  // A refresh may have rotated even when its response was lost. Never issue it
  // twice in this process; successful repeats return the replacement for Pi to persist.
  const rotations = new Map();

  function bound(credential) {
    if (credential?.type !== "oauth" || credential.credentialVersion !== 1 || credential.issuer !== ISSUER ||
        credential.oauthClientId !== clientId || credential.capiBaseUrl !== CAPI_BASE_URL ||
        !token(credential.access) || !Number.isFinite(credential.expires))
      throw new Error(`pi-copilot-provider credential does not match this OAuth app or endpoint. ${LOGIN_HINT}`);
  }
  function fromToken(body) {
    const access = token(body.access_token);
    if (!access || (body.token_type !== undefined && String(body.token_type).toLowerCase() !== "bearer"))
      throw oauthError("token response", undefined);
    if (body.expires_in !== undefined && !seconds(body.expires_in)) throw oauthError("token expiry response", undefined);
    const refresh = token(body.refresh_token) ?? "";
    const lifetime = seconds(body.expires_in);
    const refreshLifetime = seconds(body.refresh_token_expires_in);
    return {
      type: "oauth", access, refresh,
      expires: lifetime ? now() + lifetime * 1000 : Number.MAX_SAFE_INTEGER,
      ...(refresh && refreshLifetime ? { refreshExpires: now() + refreshLifetime * 1000 } : {}),
      issuer: ISSUER, oauthClientId: clientId, capiBaseUrl: CAPI_BASE_URL, credentialVersion: 1,
    };
  }
  async function request(stage, url, fields, signal, useJson = false) {
    checkAbort(signal);
    const deadline = AbortSignal.timeout(30000);
    const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let response;
    try {
      response = await fetchImpl(url, { method: "POST", redirect: "error", signal: combined,
        headers: { accept: "application/json", "content-type": useJson ? "application/json" : "application/x-www-form-urlencoded" },
        body: useJson ? JSON.stringify(fields) : new URLSearchParams(fields).toString() });
    } catch {
      checkAbort(signal);
      throw new Error(`pi-copilot-provider ${stage} did not return a usable response. Check your connection. ${LOGIN_HINT}`);
    }
    let body;
    try { body = await response.json(); } catch {
      checkAbort(signal); throw oauthError(stage, undefined, response.status);
    }
    checkAbort(signal);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw oauthError(stage, undefined, response.status);
    if (!response.ok) throw oauthError(stage, body.error, response.status);
    return body;
  }

  return {
    name: "pi-copilot-provider", isSubscription: true,
    loginLabel: "Sign in with a public GitHub OAuth app",
    async login(interaction) {
      const signal = interaction.signal;
      const device = await request("device-code request", `${ISSUER}/login/device/code`, { client_id: clientId, scope: "read:user" }, signal);
      if (device.error) throw oauthError("device-code request", device.error);
      let verification;
      try { verification = new URL(device.verification_uri); } catch { throw oauthError("device-code response"); }
      if (verification.origin !== ISSUER || verification.pathname !== "/login/device" || verification.username || verification.password ||
          !token(device.device_code) || !token(device.user_code) || !seconds(device.expires_in) || !seconds(device.interval))
        throw oauthError("device-code response");
      const end = now() + device.expires_in * 1000;
      let interval = device.interval * 1000;
      interaction.notify({ type: "device_code", userCode: device.user_code, verificationUri: verification.href,
        intervalSeconds: device.interval, expiresInSeconds: device.expires_in });
      while (now() < end) {
        await wait(Math.min(interval, end - now()), signal);
        checkAbort(signal);
        if (now() >= end) break;
        const body = await request("device-token exchange", TOKEN_URL, {
          client_id: clientId, device_code: device.device_code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        }, signal);
        if (body.access_token) return { ...fromToken(body), catalogIdentity: randomUUID() };
        if (body.error === "authorization_pending") continue;
        if (body.error === "slow_down") { interval += 5000; continue; }
        throw oauthError("device-token exchange", body.error);
      }
      throw oauthError("device-token exchange", "expired_token");
    },
    async refresh(credential, signal) {
      checkAbort(signal);
      bound(credential);
      if (!token(credential.refresh) || (typeof credential.refreshExpires === "number" && now() >= credential.refreshExpires))
        throw new Error(`pi-copilot-provider refresh is unavailable or expired. ${LOGIN_HINT}`);
      const key = createHash("sha256").update(`${clientId}\0${credential.refresh}`).digest("hex");
      if (rotations.has(key)) return rotations.get(key);
      if (rotations.size >= 256) throw new Error(`pi-copilot-provider refresh safety limit reached. ${LOGIN_HINT}`);
      const rotation = request("refresh-token exchange", TOKEN_URL, {
        client_id: clientId, grant_type: "refresh_token", refresh_token: credential.refresh,
      }, signal, true).then(body => {
        if (body.error) throw oauthError("refresh-token exchange", body.error);
        return { ...fromToken(body), ...(credential.catalogIdentity ? { catalogIdentity: credential.catalogIdentity } : {}) };
      });
      rotations.set(key, rotation);
      return rotation;
    },
    async toAuth(credential) {
      bound(credential);
      if (now() >= credential.expires) throw new Error(`pi-copilot-provider authorization has expired. ${LOGIN_HINT}`);
      return { apiKey: credential.access, baseUrl: CAPI_BASE_URL,
        headers: { "Copilot-Integration-Id": "copilot-developer-cli" } };
    },
  };
}
