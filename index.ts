import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { makeProvider } from "./core.mjs";
import { createConfig, createConfiguredOAuth } from "./config.mjs";
import { installCreditsUi } from "./credits.ts";

export default function piCopilotProvider(pi: ExtensionAPI) {
  const native = builtinProviders().find(provider => provider.id === "github-copilot");
  const config = createConfig();
  config.ensure();
  pi.registerProvider(makeProvider(native, createAssistantMessageEventStream, {
    auth: createConfiguredOAuth(config), retryPolicy: () => config.read().maxRetries,
  }));
  installCreditsUi(pi);
}
