import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { makeProvider } from "./core.mjs";
import { createConfig, createConfiguredOAuth } from "./config.mjs";
import { installCreditsUi } from "./credits.ts";
import { createCatalog } from "./catalog.mjs";

export default async function piCopilotProvider(pi: ExtensionAPI) {
  const native = builtinProviders().find(provider => provider.id === "github-copilot");
  const config = createConfig();
  config.ensure();
  const auth = createConfiguredOAuth(config);
  const catalog = createCatalog(native, auth, { warn: (message: string) => console.error(message) });
  const provider = makeProvider(native, createAssistantMessageEventStream, {
    auth, catalog, retryPolicy: () => config.read().maxRetries,
  });
  // Extension registration receives only a cache-only Pi refresh before initial
  // model selection. Bootstrap with the public runtime and the same Pi stores.
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  runtime.registerNativeProvider(provider);
  await runtime.refresh({ providers: [provider.id], allowNetwork: false });
  if (process.env.PI_OFFLINE === undefined) await runtime.refresh({ providers: [provider.id], allowNetwork: true });
  pi.registerProvider(provider);
  installCreditsUi(pi);
}
