import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { pathToFileURL } from "node:url";

const packageName = "@earendil-works/pi-coding-agent";
const setupMessages = {
  pi_not_found: "Install Pi >=1.10.0 or set PI_COPILOT_TEST_PI_PACKAGE to its public package.json.",
  pi_unsupported: "This helper requires Pi >=1.10.0. Install Pi >=1.10.0 and retry.",
  pi_invalid: "Installed Pi has no usable public import entry or package metadata. Reinstall Pi >=1.10.0 and retry.",
};
export class PiSetupError extends Error {
  constructor(code) {
    super(setupMessages[code] ?? setupMessages.pi_invalid);
    this.code = Object.hasOwn(setupMessages, code) ? code : "pi_invalid";
  }
}

/** Locate public installed package files without reading Pi settings or credentials. */
export function findPiPackage(options = {}) {
  const env = options.env ?? process.env;
  const configured = env.PI_COPILOT_TEST_PI_PACKAGE;
  if (configured) {
    const manifest = resolve(configured);
    if (!existsSync(manifest)) throw new PiSetupError("pi_not_found");
    return manifest;
  }
  const require = createRequire(import.meta.url);
  for (const root of options.modulePaths ?? require.resolve.paths(packageName) ?? []) {
    const manifest = join(root, packageName, "package.json");
    if (existsSync(manifest)) return manifest;
  }
  if ((options.platform ?? process.platform) === "win32") {
    const appData = env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    const manifest = join(appData, "npm", "node_modules", packageName, "package.json");
    if (existsSync(manifest)) return manifest;
  }
  const binaryDirectory = dirname(options.execPath ?? process.execPath);
  const prefix = dirname(binaryDirectory);
  for (const root of [join(binaryDirectory, "node_modules"), join(prefix, "lib", "node_modules"),
    join(prefix, "node_modules"), "/usr/local/lib/node_modules", "/usr/lib/node_modules"]) {
    const manifest = join(root, packageName, "package.json");
    if (existsSync(manifest)) return manifest;
  }
  return undefined;
}

/** Load Pi's public agent entry without accessing settings or credentials. */
export async function loadPi(manifest = findPiPackage()) {
  if (!manifest || !existsSync(manifest)) throw new PiSetupError("pi_not_found");
  let metadata;
  try { metadata = JSON.parse(readFileSync(manifest, "utf8")); } catch { throw new PiSetupError("pi_invalid"); }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw new PiSetupError("pi_invalid");
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(metadata.version);
  if (!version || Number(version[1]) < 1 || Number(version[1]) === 1 && Number(version[2]) < 10) {
    throw new PiSetupError("pi_unsupported");
  }
  const hasExports = Object.hasOwn(metadata, "exports");
  const entry = typeof metadata.exports === "string" ? metadata.exports : metadata.exports?.["."] ?? metadata.exports;
  const target = hasExports ? typeof entry === "string" ? entry : entry?.import ?? entry?.default : metadata.main ?? "index.js";
  if (typeof target !== "string" || !target || isAbsolute(target) || win32.isAbsolute(target) || /^[A-Za-z][A-Za-z\d+.-]*:/u.test(target)
    || target.split(/[\\/]/u).includes("..") || hasExports && !target.startsWith("./")) {
    throw new PiSetupError("pi_invalid");
  }
  try { return { agent: await import(pathToFileURL(join(dirname(manifest), target)).href), require: createRequire(manifest) }; }
  catch { throw new PiSetupError("pi_invalid"); }
}
