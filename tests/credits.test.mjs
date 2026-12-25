import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { findPiPackage } from "../pi-package.mjs";

// Contract tests use the installed Pi layout functions and synthetic session data only.
const piPackage = findPiPackage();
const enabled = { skip: !piPackage && "Install Pi 1.10.0 or newer, or set PI_COPILOT_TEST_PI_PACKAGE to test its native footer." };
let readCopilotUsage, formatCopilotUsage, collectUsage, renderCreditsFooter, installCreditsUi, visibleWidth;
if (piPackage) {
  const requirePi = createRequire(piPackage);
  const tuiUrl = pathToFileURL(requirePi.resolve("@earendil-works/pi-tui")).href;
  ({ visibleWidth } = await import(tuiUrl));
  const { createJiti } = requirePi("jiti");
  const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
    "@earendil-works/pi-tui": requirePi.resolve("@earendil-works/pi-tui"),
  } });
  ({ readCopilotUsage, formatCopilotUsage, collectUsage, renderCreditsFooter, installCreditsUi } =
    await jiti.import(fileURLToPath(new URL("../credits.ts", import.meta.url))));
}

const usage = (extra = {}) => ({ input: 1200, output: 34, cacheRead: 300, cacheWrite: 500,
  cost: { total: 0.012, totalFromProvider: false }, ...extra });
const assistant = (extra = {}) => ({ type: "message", message: { role: "assistant", usage: usage(extra) } });
const theme = { fg: (_color, text) => text };

function fixture(provider = "pi-copilot-provider") {
  const handlers = new Map(), changes = [], branches = new Set();
  let component, renders = 0, entries = [assistant()];
  const footer = {
    getGitBranch: () => "feature/clear-labels",
    getExtensionStatuses: () => new Map([["z-status", "Other extension status"], ["a-status", "Status first"]]),
    getAvailableProviderCount: () => 2,
    onBranchChange: fn => { branches.add(fn); return () => branches.delete(fn); },
  };
  const ctx = { mode: "tui", model: { id: "synthetic-model", provider, reasoning: true, contextWindow: 200000 },
    thinkingLevel: "high", sessionManager: {
      getCwd: () => "/synthetic-project", getSessionName: () => "Synthetic session", getEntries: () => entries,
    }, getContextUsage: () => ({ tokens: 1234, percent: 0.617, contextWindow: 200000 }),
    ui: { setFooter(factory) {
      changes.push(factory); component?.dispose?.();
      component = factory?.({ requestRender: () => renders++ }, theme, footer);
    } },
  };
  const pi = { getSettings: () => ({ compaction: { enabled: true } }), on(event, fn) {
    const callbacks = handlers.get(event) ?? new Set(); callbacks.add(fn); handlers.set(event, callbacks);
    return () => callbacks.delete(fn);
  } };
  const emit = async (event, data = {}) => {
    for (const fn of [...(handlers.get(event) ?? [])]) await fn({ type: event, ...data }, ctx);
  };
  return { ctx, pi, footer, emit, changes, branches, handlers, setEntries: value => { entries = value; },
    text: (width = 120) => component?.render(width).join("\n"), component: () => component, renders: () => renders };
}

test("only a finite backend ledger establishes Copilot consumption, including explicitly reported zero", enabled, () => {
  assert.equal(readCopilotUsage({ type: "message_delta", copilot_usage: { total_nano_aiu: 125000000 } }), 125000000);
  assert.equal(readCopilotUsage({ copilot_usage: { total_nano_aiu: 0 } }), 0);
  assert.equal(readCopilotUsage({ response: { copilot_usage: { total_nano_aiu: 123 } } }), 123);
  for (const value of [undefined, null, "0", -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(readCopilotUsage({ copilot_usage: { total_nano_aiu: value } }), undefined);
  }
  assert.equal(readCopilotUsage({ usage: { cost: { total: 5 }, totalTokens: 1000 } }), undefined);
  assert.equal(formatCopilotUsage(undefined), "Last request pi-copilot-provider credits used: unavailable");
  assert.equal(formatCopilotUsage(0), "Last request pi-copilot-provider credits used: 0");
  assert.equal(formatCopilotUsage(125000000), "Last request pi-copilot-provider credits used: 0.125");
  assert.equal(formatCopilotUsage(1_000_000_000), "Last request pi-copilot-provider credits used: 1");
  assert.equal(formatCopilotUsage(1), "Last request pi-copilot-provider credits used: 0.000000001");
  assert.equal(formatCopilotUsage(Number.MAX_SAFE_INTEGER), "Last request pi-copilot-provider credits used: 9,007,199.254740991");
});

test("session totals preserve all native usage sources and the latest response cache rate", enabled, () => {
  const entries = [assistant(), { type: "usage", usage: usage() },
    { type: "message", message: { role: "toolResult", usage: usage() } },
    { type: "branch_summary", usage: usage() }, { type: "compaction", usage: usage() },
    assistant({ input: 100, cacheRead: 900, cacheWrite: 0 })];
  const got = collectUsage(entries);
  assert.equal(got.input, 6100); assert.equal(got.output, 204);
  assert.equal(got.cacheRead, 2400); assert.equal(got.cacheWrite, 2500);
  assert.equal(got.latestCacheHitRate, 90);
  assert.ok(Math.abs(got.cost - 0.072) < 1e-12); assert.equal(got.reportedCost, false);
  assert.equal(collectUsage([]).input, undefined);
  assert.equal(collectUsage([assistant({ input: undefined })]).input, undefined);
  assert.equal(collectUsage([assistant(), assistant({ input: undefined })]).input, undefined);
});

test("the custom footer labels tokens, cache, cost, context and thinking while preserving native information", enabled, () => {
  const f = fixture();
  const text = renderCreditsFooter(f.ctx, f.footer, theme, 120, 125000000, true).join("\n");
  for (const label of ["Session input tokens: 1,200", "Session output tokens: 34", "Session cache read tokens: 300",
    "Session cache write tokens: 500", "Last response cache hit rate: 15.0%", "Catalog cost estimate: $0.012 (subscription)",
    "Context estimate: 0.6% of 200,000 tokens", "Automatic compaction: enabled", "Thinking: high",
    "Last request pi-copilot-provider credits used: 0.125", "synthetic-model", "feature/clear-labels", "Synthetic session", "Other extension status"]) {
    assert.ok(text.includes(label), label);
  }
  assert.ok(text.indexOf("Status first") < text.indexOf("Other extension status"));
  assert.doesNotMatch(text, /↑|↓|\bCH\d|\bR\d|\bW\d|\(sub\)|\(auto\)/);
});

test("narrow terminals wrap every metric and status without inventing shortened labels", enabled, () => {
  const f = fixture();
  for (const width of [1, 10, 24, 40, 80]) {
    const lines = renderCreditsFooter(f.ctx, f.footer, theme, width, 125000000, false);
    assert.ok(lines.every(line => visibleWidth(line) <= width), `width ${width}`);
    const joined = lines.join("").replace(/\s/g, "");
    for (const label of ["Session cache write tokens: 500", "Other extension status", "Automatic compaction: disabled",
      "Last request pi-copilot-provider credits used: 0.125"]) assert.ok(joined.includes(label.replace(/\s/g, "")), label);
  }
  assert.deepEqual(renderCreditsFooter(f.ctx, f.footer, theme, 0, undefined, undefined), []);
});

test("missing context and zero-priced catalogs remain unknown while provider-reported zero cost is retained", enabled, () => {
  const f = fixture(); f.ctx.getContextUsage = () => ({ tokens: null, percent: null, contextWindow: 200000 });
  f.setEntries([assistant({ cost: { total: 0 } })]);
  let text = renderCreditsFooter(f.ctx, f.footer, theme, 120, undefined, undefined).join("\n");
  assert.match(text, /Context estimate: unknown of 200,000 tokens/);
  assert.match(text, /Catalog cost estimate: unavailable/); assert.match(text, /Automatic compaction: unknown/);
  f.setEntries([assistant({ cost: { total: 0, totalFromProvider: true } })]);
  text = renderCreditsFooter(f.ctx, f.footer, theme, 120, 0, true).join("\n");
  assert.match(text, /Reported cost: \$0\.000/);
});

test("repeated cumulative ledgers replace last-request usage and a new or resumed request clears stale usage", enabled, async () => {
  const f = fixture(); const dispose = installCreditsUi(f.pi);
  await f.emit("session_start");
  await f.emit("before_provider_request"); await f.emit("after_provider_response", { status: 200 });
  for (const value of [100, 100, 250]) await f.emit("provider_stream_event", {
    provider: "pi-copilot-provider", data: { copilot_usage: { total_nano_aiu: value } },
  });
  assert.match(f.text(), /Last request pi-copilot-provider credits used: unavailable/);
  await f.emit("message_end", { message: { role: "assistant", provider: "pi-copilot-provider", stopReason: "stop" } });
  assert.match(f.text(), /Last request pi-copilot-provider credits used: 0\.00000025/);
  assert.doesNotMatch(f.text(), /0\.00000045/);
  await f.emit("provider_stream_event", { provider: "other", data: { copilot_usage: { total_nano_aiu: 999 } } });
  assert.match(f.text(), /0\.00000025/);
  await f.emit("before_provider_request"); assert.match(f.text(), /Last request pi-copilot-provider credits used: unavailable/);
  await f.emit("provider_stream_event", { provider: "pi-copilot-provider", data: { copilot_usage: { total_nano_aiu: 0 } } });
  await f.emit("message_end", { message: { role: "assistant", provider: "pi-copilot-provider", stopReason: "toolUse" } });
  assert.match(f.text(), /Last request pi-copilot-provider credits used: 0/);
  await f.emit("session_start"); assert.match(f.text(), /Last request pi-copilot-provider credits used: unavailable/);
  dispose();
});

test("failed and aborted requests never display a partial ledger as a final charge", enabled, async () => {
  const f = fixture(); const dispose = installCreditsUi(f.pi); await f.emit("session_start");
  for (const stopReason of ["error", "aborted", "pending", "deferred"]) {
    await f.emit("before_provider_request");
    await f.emit("provider_stream_event", { provider: "pi-copilot-provider", data: { copilot_usage: { total_nano_aiu: 123000000 } } });
    await f.emit("message_end", { message: { role: "assistant", provider: "pi-copilot-provider", stopReason } });
    assert.match(f.text(), /Last request pi-copilot-provider credits used: unavailable/);
  }
  dispose();
});

test("other providers retain their footer and switching away or unloading restores native Pi", enabled, async () => {
  const f = fixture("other"); const dispose = installCreditsUi(f.pi);
  await f.emit("session_start"); assert.equal(f.changes.length, 0);
  f.ctx.model.provider = "pi-copilot-provider"; await f.emit("model_select", { model: f.ctx.model });
  assert.equal(typeof f.changes.at(-1), "function"); assert.equal(f.branches.size, 1);
  f.ctx.model.provider = "other"; await f.emit("model_select", { model: f.ctx.model });
  assert.equal(f.changes.at(-1), undefined); assert.equal(f.branches.size, 0);
  const changes = f.changes.length; dispose(); assert.equal(f.changes.length, changes);
  assert.ok([...f.handlers.values()].every(callbacks => callbacks.size === 0));
  const active = fixture(); installCreditsUi(active.pi); await active.emit("session_start");
  await active.emit("session_shutdown"); assert.equal(active.changes.at(-1), undefined);
  assert.equal(active.branches.size, 0);
});

test("noninteractive modes do not change a footer or produce UI output", enabled, async () => {
  for (const mode of ["print", "json", "rpc"]) {
    const f = fixture(); f.ctx.mode = mode;
    const dispose = installCreditsUi(f.pi); await f.emit("session_start");
    await f.emit("before_provider_request"); assert.equal(f.changes.length, 0); dispose();
  }
});
