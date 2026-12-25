# Offline real Pi CLI acceptance

This standalone harness launches the installed **real Pi CLI** in JSON mode with
the `pi-copilot-provider` extension. It uses disposable settings, dummy OAuth auth,
an isolated working directory, and synthetic OpenAI Responses SSE. It never
starts or contacts the bridge and never reads installed credentials or settings.
The preload intercepts every fetch and blocks ordinary Node socket transports;
unexpected requests fail instead of reaching the network. No npm dependencies
or installation are required.

## Run

Requires Node 22.19+ and an installed Pi 1.10.0 or newer with its JavaScript CLI entry.
Local and conventional global package locations are detected automatically.
For a custom location, set `PI_COPILOT_TEST_PI_PACKAGE` to Pi's package manifest
or supply the CLI path with `--pi` or `PI_SMOKE_CLI`; do not point `--pi` at a
shell wrapper or binary. Run from the checkout root:

```powershell
npm run test:cli:self
npm run test:cli
```

For one case or a specific installed CLI:

```powershell
node tests/cli/cli-smoke.mjs --scenario tool-task
$piCli = Join-Path (npm root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
node tests/cli/cli-smoke.mjs --pi $piCli
```

`--scenario <name>` selects one case; the default is `all`. `--model <id>` selects
an exact Copilot ID using OpenAI Responses (default `gpt-6.1-sol`).
Ordinary product cases seed a synthetic, login-bound catalog in the isolated Pi
model store and use `--offline`; no bundled model registration is needed.
`--catalog-online` instead starts without a cache and allows the intercepted
`GET /models` response to establish the model before CLI selection. Socket
blocking remains active. For the two required new IDs:

```powershell
node tests/cli/cli-smoke.mjs --scenario tool-task --model gpt-6.3-astra --catalog-online
node tests/cli/cli-smoke.mjs --scenario tool-task --model mai-code-2.1 --catalog-online
node tests/cli/cli-smoke.mjs --scenario tool-task --model gpt-5.6-luna-utility --catalog-online --catalog-hidden
node tests/cli/cli-smoke.mjs --scenario tool-task --offline-flag-only
node tests/cli/cli-smoke.mjs --scenario refresh-rotation --catalog-online
```

`--max-attempts <2..12>` sets the accepted total budget for the exhausted-retry
case (default four). A case has a 30-second deadline and prints PASS or FAIL.
Failures cause a nonzero harness exit. All evidence remains in the printed
temporary directory: per-case request captures, real Pi JSONL output, stderr,
file output, manifests, and a combined `results.json`.

## Contract and evidence

Given a sequence of complete server tool calls, Pi must execute separate
`read`, `write`, `edit`, and `read` calls successfully, echo their results into
the next native request, write `81` and `16031` to `answer.txt`, and report those
contents. The verdict requires Pi's own `tool_execution_end` events, successful
tool results, final assistant completion, and the actual file. A server 200 or
a final text canary alone cannot pass this case. The initial native request must
include the original file-tool argument schemas.

Every inference request must target `https://api.githubcopilot.com` directly,
use the dummy custom OAuth access token as Bearer, and carry
`Copilot-Integration-Id: copilot-developer-cli`.
The startup catalog uses the same fixed origin and custom-app identity. Its
synthetic response supplies an explicit endpoint and model capabilities, not a
model inferred from a sibling ID.
`--catalog-hidden` adds a visible Chat Completions model and makes the requested
Responses model hidden. The real CLI falls back to a synthesized picker-external
ID; the provider must resolve the exact hidden catalog entry and still execute
the task on `/responses`. No ID suffix is stripped or mapped to another model.

Before any output, a single 503 must recover with one retry and repeated 503s
must stop within the finite total request budget. EOF and transport failures
after partial text or incomplete tool arguments must produce an explicit final
client error explaining the interruption, preserve partial text, issue exactly
one request, and never execute a partial tool. A client tool-dispatch shape
error is a failure, even when no tool executed. A 401
must expose authentication guidance; quota rejection must expose its reason.
Pi's automatic outer retry stays enabled in disposable settings and its
`auto_retry_start` events are checked, so provider exhaustion and stream
interruption cannot silently start another agent run.

`refresh-rotation` uses the production default public application ID without
an application override. Three fresh Pi CLI processes share only their
disposable auth directory: the first renews a near-expiry credential, the
second reuses the persisted new pair, and the third renews again using the
rotated refresh token. The mock OAuth endpoint checks `client_id`,
`grant_type=refresh_token`, the current refresh token, and the absence of a
client secret. The test checks Pi's persisted access/refresh values and both
expiry times. Refresh captures redact credentials, and verdicts never print
token values. Five negative verdict checks reject mismatched application/grant/
refresh tokens, a client secret, and stale access-token reuse.
With `--catalog-online`, credentials instead expire before bootstrap. The first
startup must renew once, persist the pair and use the renewed access token for
catalog discovery and inference. The next fresh process reuses both credentials
and catalog; a third process renews once more and keeps the login-bound cache.
`--offline-flag-only` supplies `--offline` without setting `PI_OFFLINE` in the
child environment, so the real CLI must apply offline mode before loading the
extension. Its catalog request count must remain zero.

The self-test uses a disposable reference provider, drives the same real Pi
file task, and confirms that altered Bearer identity, integration identity,
missing client tool execution, outer retry, and silent incomplete completion
are rejected. It also sends wrong write arguments through the real CLI and
checks that the resulting edit failure is rejected. Self-test success validates
the harness only; product acceptance requires a separate extension run.

This is offline client execution and transport-contract acceptance. It does
not verify live GitHub authorization or rotation, account-specific
model availability, the interactive UI, or every native wire protocol. Those
require separately authorized tests. Captures contain only synthetic prompts,
test-file contents, and the documented dummy token.
Ordinary cases pair a dummy credential with an explicit disposable
`pi-copilot-provider.json` application ID. `refresh-rotation` instead exercises
the extension's production default public application ID without an override.
