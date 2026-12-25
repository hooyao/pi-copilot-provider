import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const packageName = "@earendil-works/pi-coding-agent";

/** Locate public installed package files without reading Pi settings or credentials. */
export function findPiPackage() {
  const configured = process.env.PI_COPILOT_TEST_PI_PACKAGE;
  if (configured) {
    const manifest = resolve(configured);
    if (!existsSync(manifest)) throw new Error("PI_COPILOT_TEST_PI_PACKAGE must point to an installed Pi package.json.");
    return manifest;
  }
  const require = createRequire(import.meta.url);
  for (const root of require.resolve.paths(packageName) ?? []) {
    const manifest = join(root, packageName, "package.json");
    if (existsSync(manifest)) return manifest;
  }
  const binaryDirectory = dirname(process.execPath);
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
  if (!manifest) throw new Error("Install Pi >=1.10.0 or set PI_COPILOT_TEST_PI_PACKAGE to its public package.json.");
  const metadata = JSON.parse(readFileSync(manifest, "utf8"));
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.exec(metadata.version);
  if (!version || Number(version[1]) < 1 || Number(version[1]) === 1 && Number(version[2]) < 10) {
    throw new Error("This helper requires Pi >=1.10.0.");
  }
  const entry = metadata.exports?.["."];
  const target = typeof entry === "string" ? entry : entry?.import ?? entry?.default ?? metadata.main;
  if (typeof target !== "string" || !target.startsWith("./") || target.split(/[\\/]/u).includes("..")) {
    throw new Error("Installed Pi has no supported public import entry.");
  }
  return { agent: await import(pathToFileURL(join(dirname(manifest), target)).href), require: createRequire(manifest) };
}
