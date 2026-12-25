import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createConfig, createConfiguredOAuth } from "./config.mjs";
import { makeProvider } from "./core.mjs";
import { loadPi, PiSetupError } from "./pi-package.mjs";
import { PROVIDER_ID } from "./oauth.mjs";

const usage = `Usage: node auth.mjs login [--no-browser] [--agent-dir PATH]
       node auth.mjs check [--json] [--no-refresh] [--agent-dir PATH]
Authenticates only pi-copilot-provider using Pi's native credential store.
No credentials are printed. No Pi command, shell profile, or installation is modified.`;
const clean = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
const guidance = {
  pi_not_found: "Install Pi >=1.10.0, or set PI_COPILOT_TEST_PI_PACKAGE to its public package.json.",
  pi_unsupported: "Install Pi >=1.10.0 and retry with the supported package.",
  pi_invalid: "Reinstall Pi >=1.10.0, or correct PI_COPILOT_TEST_PI_PACKAGE to its public package.json.",
  configuration_invalid: "Correct the public settings JSON: use optional appId and maxRetries only, then retry.",
  credentials_not_configured: "No login is configured. Run this entry with login.",
  invalid_state: "Check the public app settings and sign in again with this entry's login command.",
};

function parse(args) {
  if (args.includes("--help") || args.includes("-h")) return { help: true };
  const [kind, ...rest] = args;
  if (!["login", "check"].includes(kind)) return undefined;
  const command = { kind, noBrowser: false, json: false, refresh: true };
  const seen = new Set();
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (seen.has(flag)) return undefined;
    seen.add(flag);
    if (flag === "--agent-dir" && rest[index + 1] && !rest[index + 1].startsWith("--")) command.agentDir = rest[++index];
    else if (flag === "--no-browser" && kind === "login") command.noBrowser = true;
    else if (flag === "--json" && kind === "check") command.json = true;
    else if (flag === "--no-refresh" && kind === "check") command.refresh = false;
    else return undefined;
  }
  return command;
}

function openBrowser(url, warn) {
  const command = process.platform === "win32" ? "rundll32.exe" : process.platform === "darwin" ? "open" : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  try {
    const child = spawn(command, args, { stdio: "ignore", windowsHide: true, detached: true });
    child.on("error", () => warn("Could not open the browser. Open the printed GitHub URL manually.\n"));
    child.unref();
  } catch { warn("Could not open the browser. Open the printed GitHub URL manually.\n"); }
}

/** Explicit standalone authentication; Pi exclusively owns persistence and locks. */
export async function runAuthCli(args, deps = {}) {
  const out = deps.stdout ?? (value => process.stdout.write(value));
  const err = deps.stderr ?? (value => process.stderr.write(value));
  const command = parse(args);
  if (command?.help) { out(`${usage}\n`); return 0; }
  if (!command) { err(`${usage}\n`); return 2; }
  const config = createConfig({ agentDir: command.agentDir });
  const signal = deps.signal ?? new AbortController().signal;
  let runtime;
  let phase = "configuration";
  const advise = reason => err(`${guidance[reason]} Configuration: ${clean(config.path)}\n`);
  const status = result => {
    out(command.json ? `${JSON.stringify(result)}\n` : `${result.status}${result.reason ? ` (${result.reason})` : ""}\n`);
    if (result.reason) advise(result.reason);
    return result.status === "ready" ? 0 : result.status === "not_ready" ? 1 : 2;
  };
  try {
    config.read();
    phase = "installation";
    const { agent } = await (deps.loadPi ?? loadPi)();
    runtime = await agent.ModelRuntime.create({ authPath: join(dirname(config.path), "auth.json"), modelsPath: null,
      refreshOnCreate: false, allowModelNetwork: false, signal });
    const native = runtime.getProvider("github-copilot");
    const auth = createConfiguredOAuth(config, deps.oauthDeps);
    const provider = makeProvider(native, () => { throw new Error("This entry supports authentication only."); }, { auth });
    runtime.registerNativeProvider(provider);
    phase = "authentication";
    if (command.kind === "login") {
      await runtime.login(PROVIDER_ID, "oauth", { signal,
        prompt: async () => { throw new Error("This provider uses GitHub device authorization."); },
        notify(event) {
          if (event.type === "info") out(`${clean(event.message)}\n`);
          else if (event.type === "device_code") {
            const url = "https://github.com/login/device";
            out(`Open ${url} and enter code: ${clean(event.userCode)}\nWaiting for authentication...\n`);
            if (!command.noBrowser) (deps.openBrowser ?? openBrowser)(url, err);
          }
        },
      });
      await runtime.settleCredentialWrites();
      out("Logged in to pi-copilot-provider. Credentials saved by Pi.\n");
      return 0;
    }
    const checked = await runtime.checkAuth(PROVIDER_ID, { signal });
    if (!checked || command.refresh && !(await runtime.getAuth(PROVIDER_ID, { signal }))) {
      return status({ status: "not_ready", provider: PROVIDER_ID, reason: "credentials_not_configured" });
    }
    return status({ status: "ready", provider: PROVIDER_ID, authType: checked.type });
  } catch (error) {
    const setupReason = phase === "configuration" ? "configuration_invalid"
      : phase === "installation" ? error instanceof PiSetupError ? error.code : "pi_invalid" : undefined;
    if (setupReason) {
      if (command.kind === "check") return status({ status: "invalid", provider: PROVIDER_ID, reason: setupReason });
      advise(setupReason);
      return 1;
    }
    if (command.kind === "check") return status({ status: "invalid", provider: PROVIDER_ID, reason: "invalid_state" });
    const message = signal.aborted || error?.name === "AbortError" ? "Sign-in cancelled."
      : error?.name === "CredentialSynchronizationError" ? "Sign-in was saved, but Pi could not synchronize local state. Check status before signing in again."
      : "Sign-in failed. Check GitHub availability, the public OAuth app and its Device Flow settings, then retry.";
    err(`${message} Configuration: ${clean(config.path)}\n`);
    return 1;
  } finally {
    if (runtime) await runtime.settleCredentialWrites();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try { process.exitCode = await runAuthCli(process.argv.slice(2), { signal: controller.signal }); }
  catch { console.error("Authentication could not finish. Check Pi installation and public provider settings, then retry."); process.exitCode = 2; }
  finally { process.removeListener("SIGINT", cancel); process.removeListener("SIGTERM", cancel); }
}
