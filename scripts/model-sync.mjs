import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseCatalog, createCatalog } from "../catalog.mjs";
import { makeProvider } from "../core.mjs";
import { createConfig } from "../config.mjs";
import { createOAuth, DEFAULT_CLIENT_ID, PROVIDER_ID } from "../oauth.mjs";
import { findPiPackage } from "../tests/pi-package.mjs";

const fields = ["api", "contextWindow", "maxTokens", "reasoning", "thinkingLevelMap", "input", "inputLimits", "compat"];
const validId = value => typeof value === "string" && /^[\w.-]{1,200}$/u.test(value);
function modelSummary(model) {
  return { id: model.id, ...Object.fromEntries(fields.filter(key => model[key] !== undefined).map(key => [key, model[key]])) };
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

/** Contract: report differences by exact ID and observable capabilities, never guess retirement. */
export function compareCatalog(body, exposed, native = { getModels: () => [] }) {
  if (!Array.isArray(exposed?.picker) || !Array.isArray(exposed?.all)) throw new Error("Exposed fixture needs picker and all arrays.");
  for (const model of [...exposed.picker, ...exposed.all]) if (!validId(model?.id)) throw new Error("Exposed model ID is invalid.");
  const parsed = parseCatalog(body, native);
  const expected = new Map(parsed.map(model => [model.id, model]));
  const actual = new Map(exposed.all.map(model => [model.id, model]));
  const picker = new Set(exposed.picker.map(model => model.id));
  const changed = [];
  for (const [id, model] of expected) {
    const current = actual.get(id);
    const differences = current ? fields.filter(key => JSON.stringify(canonical(model[key])) !== JSON.stringify(canonical(current[key]))) : [];
    if (differences.length) changed.push({ id, fields: differences });
  }
  const ids = items => [...items].sort();
  return {
    source: "catalog-comparison", compatibility: "UNVERIFIED", rawCount: body.data.length,
    supported: parsed.map(modelSummary),
    unsupported: ids(body.data.filter(row => validId(row?.id) && !expected.has(row.id)).map(row => row.id)),
    missing: ids([...expected.keys()].filter(id => !actual.has(id))),
    absentFromCatalog: ids([...actual.keys()].filter(id => !expected.has(id))),
    pickerMissing: ids(parsed.filter(model => model.copilotPickerVisible && !picker.has(model.id)).map(model => model.id)),
    pickerUnexpected: ids([...picker].filter(id => !expected.get(id)?.copilotPickerVisible)),
    hidden: ids(parsed.filter(model => !model.copilotPickerVisible).map(model => model.id)), changed,
  };
}

function importEntry(require, packageName, subpath = ".") {
  // Pi's peer packages expose import-only entry points. require.resolve would
  // select the require condition and reject otherwise valid public exports.
  const manifest = (require.resolve.paths(packageName) ?? []).map(root => join(root, packageName, "package.json")).find(existsSync);
  if (!manifest) throw new Error("Installed Pi peer package is unavailable.");
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  let entry = metadata.exports?.[subpath];
  if (!entry) {
    for (const [key, value] of Object.entries(metadata.exports ?? {})) {
      if (!key.includes("*")) continue;
      const [prefix, suffix] = key.split("*");
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
        const match = subpath.slice(prefix.length, suffix ? -suffix.length : undefined);
        const target = typeof value === "string" ? value : value.import ?? value.default;
        if (typeof target === "string") entry = target.replaceAll("*", match);
      }
    }
  }
  const target = typeof entry === "string" ? entry : entry?.import ?? entry?.default;
  if (typeof target !== "string" || !target.startsWith("./") || target.split(/[\\/]/u).includes("..")) throw new Error("Installed Pi peer has no supported public import export.");
  return pathToFileURL(join(dirname(manifest), target)).href;
}

export async function installedPi(manifest = findPiPackage()) {
  if (!manifest) throw new Error("Install the supported Pi peer packages, or set PI_COPILOT_TEST_PI_PACKAGE to its package.json.");
  const root = dirname(manifest), metadata = JSON.parse(readFileSync(manifest, "utf8"));
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(metadata.version);
  if (!version || Number(version[1]) < 1 || Number(version[1]) === 1 && Number(version[2]) < 10) {
    throw new Error("This helper requires Pi >=1.10.0.");
  }
  const agent = await import(pathToFileURL(join(root, metadata.main)).href);
  const require = createRequire(manifest);
  const ai = await import(importEntry(require, "@earendil-works/pi-ai"));
  const providers = await import(importEntry(require, "@earendil-works/pi-ai", "./providers/all"));
  return { agent, ai, native: providers.builtinProviders().find(provider => provider.id === "github-copilot") };
}

export async function inspectInstalled({ live = false } = {}, deps = {}) {
  const { agent, ai, native } = await (deps.installedPi ?? installedPi)();
  if (!native) throw new Error("Installed Pi has no native GitHub Copilot provider.");
  const config = createConfig();
  let clientId = DEFAULT_CLIENT_ID;
  if (existsSync(config.path)) {
    let settings;
    try { settings = JSON.parse(readFileSync(config.path, "utf8").replace(/^\uFEFF/u, "")); } catch { throw new Error("Public provider settings are invalid; correct them in Pi before checking."); }
    if (!settings || Array.isArray(settings) || Object.keys(settings).some(key => !["appId", "maxRetries"].includes(key))) throw new Error("Public provider settings contain unsupported fields.");
    clientId = settings.appId ?? DEFAULT_CLIENT_ID;
  }
  // Read via Pi's public API, then expose an immutable CredentialStore to the runtime.
  // No credential renewal, login, or credential/model-store write is permitted here.
  const credential = agent.readStoredCredential(PROVIDER_ID);
  if (!credential) throw new Error("No provider login is available. Run /login in Pi; this helper never logs in.");
  const oauth = createOAuth({ clientId });
  await oauth.toAuth(credential);
  const credentials = {
    read: async id => id === PROVIDER_ID ? credential : undefined,
    list: async () => [{ providerId: PROVIDER_ID, type: "oauth" }],
    modify: async () => { throw new Error("Read-only check cannot renew credentials. Refresh the login in Pi first."); },
    delete: async () => { throw new Error("Read-only check cannot delete credentials."); },
  };
  const warnings = [];
  const cached = createCatalog(native, oauth, { warn: message => warnings.push(message) });
  const runtime = await agent.ModelRuntime.create({ refreshOnCreate: false, credentials });
  try {
    runtime.registerNativeProvider(makeProvider(native, ai.createAssistantMessageEventStream, { auth: oauth, catalog: cached }));
    const refresh = await runtime.refresh({ providers: [PROVIDER_ID], allowNetwork: false });
    if (refresh.aborted || refresh.errors.size) throw new Error("Pi cache inspection failed; refresh the login/catalog in Pi first.");
    const exposed = { picker: runtime.getModels(PROVIDER_ID), all: runtime.getAllModels(PROVIDER_ID) };
    if (!live) return { source: "pi-cache", compatibility: "UNVERIFIED", liveChecked: false,
      picker: exposed.picker.map(modelSummary), all: exposed.all.map(modelSummary), warnings };
    let body;
    const fresh = createCatalog(native, oauth, { warn: message => warnings.push(message), fetch: async (...args) => {
      const response = await (deps.fetch ?? globalThis.fetch)(...args);
      if (response.ok) body = await response.clone().json();
      return response;
    } });
    await fresh.refreshModels({ credential, allowNetwork: true, force: true, signal: AbortSignal.timeout(15000),
      publish: async publication => { publication.update?.(); return true; } });
    if (!body || warnings.length) throw new Error("Live catalog check failed; cached data is not a live success.");
    return { ...compareCatalog(body, exposed, native), source: "live-copilot-vs-pi-cache", liveChecked: true };
  } finally { await runtime.settleCredentialWrites(); }
}

export async function main(args = process.argv.slice(2)) {
  if (args.includes("--help")) {
    console.log("Usage: node scripts/model-sync.mjs [check] [--live | --catalog FILE --exposed FILE]\nCache-only by default. --live sends only GET /models. No login, writes, or inference.");
    return;
  }
  if (args[0] === "check") args = args.slice(1);
  const options = {};
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--live") options.live = true;
    else if (["--catalog", "--exposed"].includes(flag) && args[index + 1] && !args[index + 1].startsWith("--")) options[flag.slice(2)] = args[++index];
    else throw new Error("Unknown or incomplete model-sync option. Use --help.");
  }
  if (Boolean(options.catalog) !== Boolean(options.exposed) || (options.live && options.catalog)) throw new Error("Use --catalog and --exposed together, without --live.");
  const result = options.catalog
    ? compareCatalog(JSON.parse(readFileSync(resolve(options.catalog), "utf8")), JSON.parse(readFileSync(resolve(options.exposed), "utf8")))
    : await inspectInstalled(options);
  console.log(JSON.stringify(result, null, 2));
  if (result.missing?.length || result.changed?.length || result.pickerMissing?.length || result.pickerUnexpected?.length || result.absentFromCatalog?.length) process.exitCode = 2;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { console.error("Model-sync check failed. Verify options, fixture shape, installed Pi, public app settings, login validity, and connectivity. No compatibility verdict was produced."); process.exitCode = 1; });
}
