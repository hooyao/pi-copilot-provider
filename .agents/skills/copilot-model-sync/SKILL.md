---
name: copilot-model-sync
description: Reconcile this standalone Pi provider with Copilot's current authenticated model catalog, verify exact-model native protocol and client behavior, and prepare a model-support release. Use for new or changed Copilot models and stale Pi model availability.
---

# Sync Copilot models for Pi

Work from this repository root. This provider uses a login-bound live catalog,
not a hand-maintained model list or a bridge. New IDs may need no code change;
the work is to identify real gaps in catalog parsing, Pi transport support, or
client behavior and verify them without guessing from model families.

## Inspect before changing support

1. Read `catalog.mjs`, `core.mjs`, `index.ts`, `oauth.mjs`, the installed supported
   Pi peer APIs, and relevant tests. Preserve exact IDs and native transport
   metadata. Keep account-specific observations out of public artifacts.
2. Start with a cache-only inspection:

   ```powershell
   node scripts/model-sync.mjs check
   ```

   It reads credentials through Pi's public API, uses an immutable credential
   store and Pi's model runtime, and never renews credentials, logs in, writes
   credentials/catalogs, or runs inference. Missing or near-expiry credentials
   can block the read; refresh through Pi's normal login/runtime before retrying.
3. When a live model check is within the user's scope, run:

   ```powershell
   node scripts/model-sync.mjs check --live
   ```

   This adds only authenticated `GET /models` at the fixed Copilot origin,
   reuses the production parser and headers, and compares live capabilities
   against what Pi currently exposes. It does not save the live catalog. Exit
   0 means the inspection succeeded without differences, 2 means catalog/cache
   differences need review, and 1 means no usable inspection was obtained.
   Every result remains `UNVERIFIED` for client compatibility.
4. Review missing IDs, capability changes, unsupported rows, picker mismatches,
   hidden models, and cached IDs absent from this account's live response.
   Refresh `/model` in Pi and recheck stale caches before editing. Account or
   picker absence alone does not prove global retirement. Hidden entries can
   remain valid for explicit-ID inference. Unsupported endpoints/capabilities
   require evidence, not speculative mappings or suffix removal.

## Adapt and verify the affected path

Use explicit supported endpoints to select `openai-responses`,
`openai-completions`, or `anthropic-messages`. Check exact-model limits,
reasoning choices, vision, strict tools, and preserved native metadata on the
axes actually changed. Do not copy a sibling profile or strip rejected fields
merely to obtain a 200. A rewrite needs evidence from the backend and a test
guarding that backend fact; recheck with realistic Pi request bytes when a
minimal request would omit the triggering tool or second-turn echo.

Create synthetic, credential-free fixtures and contract tests. To compare
fixtures without Pi, auth, or network:

```powershell
node scripts/model-sync.mjs check --catalog <catalog.json> --exposed <exposed.json>
npm test
```

The catalog fixture has Copilot's `{ "data": [...] }` shape. The exposed fixture
has `{ "picker": [Pi model objects], "all": [Pi model objects] }`. Keep fixtures
synthetic and outside tracked paths unless intentionally added to public tests.

For Responses changes, the existing isolated real-Pi harness supports an exact
ID with a synthetic online catalog:

```powershell
node tests/cli/cli-smoke.mjs --scenario tool-task --model <exact-id> --catalog-online
```

Use `--catalog-hidden` when changing explicit hidden-ID selection. Extend the
harness first for affected Chat Completions or Anthropic paths; its current
Responses fixture cannot prove those protocols. Validate Pi's own
`tool_execution_end` events, successful tool outputs, request echo on the next
turn, final completion, and actual files. A server response or text canary does
not establish that Pi dispatched a tool successfully.

Live billable inference is a separate, explicitly requested acceptance run.
Drive the real Pi CLI directly through this extension on a disposable multi-step
task using each affected exact ID and protocol. Preserve isolated private
evidence. Require actual tool execution and a subsequent turn; include reasoning
or images only when those paths changed. If subagent routing, namespaced tools,
or a subagent extension is affected, load the actual installed extension and
execute a real child task with its own tools, then inspect parent and child
events and results. A mock child, a claimed delegation, or an ordinary shell
task does not exercise that path. If the extension is unavailable, state that
path is unverified rather than manufacturing a pass.

Keep verdicts precise: catalog discovery, offline real-client acceptance, live
transport acceptance, and live client compatibility are different evidence.
Unavailable auth, endpoint support, tools, or evidence means **UNVERIFIED**, not
PASS. Fix observed failures, add a contract regression, and rerun the affected
path; do not require unrelated paid sweeps by default.

## Prepare the release

Update public documentation only for verified behavior and limitations. Bump
package.json in the intended change when a release is requested; keep a lockfile
consistent if present. Run the offline suite and affected real-Pi acceptance,
inspect the public diff, then use `ship-pr` for the requested review and release
scope. Do not publish simply because this inspection skill was invoked.
