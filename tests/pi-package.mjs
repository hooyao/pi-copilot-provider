import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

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
