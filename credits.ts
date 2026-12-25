import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext, ReadonlyFooterDataProvider, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const PROVIDER = "pi-copilot-provider";
const number = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 20 });
const validNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** The backend's nano-AIU ledger is independent of Pi's catalog-priced dollar estimate. */
export function readCopilotUsage(data: unknown): number | undefined {
  const event = record(data);
  const ledger = record(event?.copilot_usage) ?? record(record(event?.response)?.copilot_usage);
  const value = ledger?.total_nano_aiu;
  return validNumber(value) && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
}

export function formatCopilotUsage(value: number | undefined): string {
  // VS Code claudeProxyService.ts: one billed Copilot credit is 1e9 nano-AIU.
  // https://github.com/microsoft/vscode/blob/f5b2b95fc58245ca7c5f0b3f99eca15ae33e18fe/src/vs/platform/agentHost/node/claude/claudeProxyService.ts#L75-L97
  let credits = "unavailable";
  if (value !== undefined) {
    if (Number.isSafeInteger(value)) {
      const nano = BigInt(value);
      const fraction = (nano % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
      credits = `${(nano / 1_000_000_000n).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
    } else {
      const converted = value / 1_000_000_000;
      credits = converted > 0 && converted < 1e-9 ? String(converted) : number(converted);
    }
  }
  return `Last request pi-copilot-provider credits used: ${credits}`;
}

type Totals = {
  input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
  cost?: number; reportedCost: boolean; latestCacheHitRate?: number;
};

/** Match native Pi's all-session scope, including tool, compaction and external usage. */
export function collectUsage(entries: readonly unknown[]): Totals {
  const totals: Totals = { reportedCost: true };
  const incomplete = new Set<string>();
  for (const candidate of entries) {
    const entry = record(candidate);
    const message = record(entry?.message);
    const assistant = entry?.type === "message" && message?.role === "assistant";
    const usage = record(entry?.type === "usage" || entry?.type === "branch_summary" || entry?.type === "compaction"
      ? entry.usage : assistant || (entry?.type === "message" && message?.role === "toolResult") ? message?.usage : undefined);
    if (!usage) continue;
    for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const value = usage[key];
      if (validNumber(value)) totals[key] = (totals[key] ?? 0) + value;
      else incomplete.add(key);
    }
    const cost = record(usage.cost);
    if (validNumber(cost?.total)) totals.cost = (totals.cost ?? 0) + cost.total;
    else incomplete.add("cost");
    totals.reportedCost &&= cost?.totalFromProvider === true;
    if (assistant) {
      const { input, cacheRead, cacheWrite } = usage;
      const prompt = validNumber(input) && validNumber(cacheRead) && validNumber(cacheWrite) ? input + cacheRead + cacheWrite : 0;
      totals.latestCacheHitRate = prompt > 0 && validNumber(cacheRead) ? cacheRead / prompt * 100 : undefined;
    }
  }
  for (const key of incomplete) delete totals[key as "input" | "output" | "cacheRead" | "cacheWrite" | "cost"];
  return totals;
}

function sanitize(text: string): string {
  return stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/ +/g, " ").trim();
}

function metricRows(parts: string[], width: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const part of parts) {
    const combined = row ? `${row} • ${part}` : part;
    if (row && visibleWidth(combined) > width) { rows.push(row); row = part; }
    else row = combined;
  }
  if (row) rows.push(row);
  return rows.flatMap(text => wrapTextWithAnsi(text, width));
}

function workingDirectory(cwd: string): string {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return cwd;
  const remainder = relative(resolve(home), resolve(cwd));
  return remainder === "" ? "~" : remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder)
    ? `~${sep}${remainder}` : cwd;
}

/** Wrap full labels rather than dropping cache, context, model or other extensions' statuses. */
export function renderCreditsFooter(
  ctx: ExtensionContext, footer: ReadonlyFooterDataProvider, theme: Theme,
  width: number, lastUsage: number | undefined, autoCompact: boolean | undefined,
): string[] {
  if (width < 1) return [];
  const wrap = (text: string) => wrapTextWithAnsi(text, width);
  const dim = (text: string) => theme.fg("dim", text);
  const branch = footer.getGitBranch();
  const name = ctx.sessionManager.getSessionName();
  const location = [workingDirectory(ctx.sessionManager.getCwd()), branch ? `(${branch})` : "", name ? `• ${name}` : ""]
    .filter(Boolean).map(sanitize).join(" ");
  const totals = collectUsage(ctx.sessionManager.getEntries());
  const count = (value: number | undefined) => value === undefined ? "unavailable" : number(value);
  const metrics = [
    `Session input tokens: ${count(totals.input)}`, `Session output tokens: ${count(totals.output)}`,
    `Session cache read tokens: ${count(totals.cacheRead)}`, `Session cache write tokens: ${count(totals.cacheWrite)}`,
  ];
  if (totals.latestCacheHitRate !== undefined) metrics.push(`Last response cache hit rate: ${totals.latestCacheHitRate.toFixed(1)}%`);
  // Zero-priced Copilot catalogs do not establish that a request was free.
  const knownCost = totals.cost !== undefined && (totals.reportedCost || totals.cost > 0);
  metrics.push(`${totals.reportedCost && knownCost ? "Reported cost" : "Catalog cost estimate"}: ${knownCost ? `$${totals.cost!.toFixed(3)}` : "unavailable"} (subscription)`);
  const context = ctx.getContextUsage();
  const window = context?.contextWindow ?? ctx.model?.contextWindow;
  const percent = context?.percent;
  const contextText = `Context estimate: ${validNumber(percent) ? `${percent.toFixed(1)}%` : "unknown"} of ${validNumber(window) && window > 0 ? `${number(window)} tokens` : "unknown capacity"}`;
  const contextColor = validNumber(percent) && percent > 90 ? "error" : validNumber(percent) && percent > 70 ? "warning" : "dim";
  const compaction = `Automatic compaction: ${autoCompact === undefined ? "unknown" : autoCompact ? "enabled" : "disabled"}`;
  const model = `Model: (${PROVIDER}) ${sanitize(ctx.model?.id ?? "no model")}${ctx.model?.reasoning ? ` • Thinking: ${sanitize(ctx.thinkingLevel ?? "off")}` : ""}`;
  const lines = [
    ...wrap(dim(location)), ...metricRows(metrics, width).map(dim),
    ...wrap(theme.fg(contextColor, `${contextText} • ${compaction}`)),
    ...wrap(dim(formatCopilotUsage(lastUsage))), ...wrap(dim(model)),
  ];
  if (process.env.PI_EXPERIMENTAL === "1") lines.push(...wrap(dim("Experimental features: enabled")));
  for (const [, status] of [...footer.getExtensionStatuses()].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(...wrap(dim(status.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim())));
  }
  return lines;
}

/** Own the footer only while this provider is active; return cleanup for an extension unload. */
export function installCreditsUi(pi: ExtensionAPI): () => void {
  let current: ExtensionContext | undefined;
  let active = false;
  let lastUsage: number | undefined;
  let pendingUsage: number | undefined;
  let requestRender: (() => void) | undefined;
  const refresh = (ctx: ExtensionContext) => {
    current = ctx;
    const enabled = ctx.mode === "tui" && ctx.model?.provider === PROVIDER;
    if (!enabled && active) {
      active = false;
      requestRender = undefined;
      ctx.ui.setFooter(undefined);
    } else if (enabled && !active) {
      active = true;
      ctx.ui.setFooter((tui, theme, footer) => {
        requestRender = () => tui.requestRender();
        const unsubscribe = footer.onBranchChange(requestRender);
        return {
          invalidate() {},
          render(width) {
            // Pi 1.10's native default is enabled when compaction.enabled is absent.
            return renderCreditsFooter(current!, footer, theme, width, lastUsage, pi.getSettings().compaction?.enabled ?? true);
          },
          dispose() { unsubscribe(); requestRender = undefined; },
        };
      });
    }
    requestRender?.();
  };
  const subscriptions = [
    pi.on("session_start", (_event, ctx) => { lastUsage = pendingUsage = undefined; refresh(ctx); }),
    pi.on("model_select", (_event, ctx) => { lastUsage = pendingUsage = undefined; refresh(ctx); }),
    pi.on("before_provider_request", (_event, ctx) => {
      if (ctx.model?.provider === PROVIDER) lastUsage = pendingUsage = undefined;
      refresh(ctx);
    }),
    pi.on("after_provider_response", (_event, ctx) => {
      if (ctx.model?.provider === PROVIDER) lastUsage = pendingUsage = undefined;
      refresh(ctx);
    }),
    pi.on("provider_stream_event", (event, ctx) => {
      if (event.provider !== PROVIDER || ctx.model?.provider !== PROVIDER) return;
      const value = readCopilotUsage(event.data);
      if (value !== undefined) pendingUsage = value; // The ledger is cumulative for this request, not a delta.
      refresh(ctx);
    }),
    pi.on("message_end", (event, ctx) => {
      if (event.message.role === "assistant" && event.message.provider === PROVIDER) {
        lastUsage = ["stop", "toolUse", "length"].includes(event.message.stopReason) ? pendingUsage : undefined;
        pendingUsage = undefined;
      }
      refresh(ctx);
    }),
    pi.on("session_compact", (_event, ctx) => { refresh(ctx); }),
    pi.on("session_tree", (_event, ctx) => { refresh(ctx); }),
    pi.on("session_info_changed", (_event, ctx) => { refresh(ctx); }),
    pi.on("thinking_level_select", (_event, ctx) => { refresh(ctx); }),
  ];
  const dispose = () => {
    for (const unsubscribe of subscriptions) unsubscribe();
    if (active && current) current.ui.setFooter(undefined);
    active = false;
    lastUsage = undefined;
    pendingUsage = undefined;
    requestRender = undefined;
  };
  subscriptions.push(pi.on("session_shutdown", dispose));
  return dispose;
}
