# pi-copilot-provider

A standalone extension for **Pi 1.10.0 or newer** (`@earendil-works/pi-coding-agent`). It adds
**pi-copilot-provider** with provider ID `pi-copilot-provider` beside the built-in
`github-copilot` provider. It uses Copilot's authenticated model catalog and Pi's native transports,
including tools, thinking levels, image input, token/cache usage, and model metadata.
It does not require a running bridge or copy Pi's implementation.
The peer dependencies retain 1.10.0 as the minimum and allow later minor and major releases.

## Use

Install the package with Pi, then restart Pi:

```powershell
pi install git:github.com/hooyao/pi-copilot-provider
```

For a local checkout, clone into `pi-copilot-provider` and load its entry:

```powershell
git clone https://github.com/hooyao/pi-copilot-provider.git
Set-Location pi-copilot-provider
pi -e ./index.ts
```

Run `/login`, select **pi-copilot-provider**, and complete GitHub's device
authorization. Select a `pi-copilot-provider` model with `/model`, or start headless:

```powershell
pi --provider pi-copilot-provider --model gpt-6.1-sol --print "Explain the files in this project."
```

For a checkout loaded directly, add `-e ./index.ts` to the headless command.

### Standalone authentication

Pi 1.10's native `pi auth` commands return before loading extensions, including
when `-e` is supplied. Use `/login` inside Pi or this package's independent
authentication entry. It does not replace or intercept `pi`.

From a local checkout:

```powershell
node ./auth.mjs login
node ./auth.mjs check --json
```

After the user-wide Git install above, invoke the entry in Pi's installed checkout:

```powershell
$providerAuth = Join-Path $HOME '.pi/agent/git/github.com/hooyao/pi-copilot-provider/auth.mjs'
node $providerAuth login --no-browser
node $providerAuth check --json --no-refresh
```

On Linux or macOS:

```sh
node "$HOME/.pi/agent/git/github.com/hooyao/pi-copilot-provider/auth.mjs" login --no-browser
```

Adjust the checkout path for a custom Pi agent directory. Project-scoped Git
installs are under `.pi/git/github.com/hooyao/pi-copilot-provider` in that project.
Both commands accept `--agent-dir PATH`; otherwise they use
`PI_CODING_AGENT_DIR` or `~/.pi/agent`, as the extension does. Pi's public installed
package is discovered automatically; a custom package location can be supplied
with `PI_COPILOT_TEST_PI_PACKAGE` pointing to its public `package.json`.

`login` prints the public configuration path and GitHub device URL/user code,
then waits for authorization. `--no-browser` leaves browser opening to you.
Pi owns credential persistence, locking, and renewal; this command adds no
credential store. `check` returns `ready`, `not_ready`, or `invalid` with exit
codes 0, 1, or 2. `--json` prints only status, provider, auth type, and failure
reason.
Local installation or settings failures have distinct safe reason codes and
recovery guidance on stderr, keeping JSON stdout machine-readable.
Default checks renew near-expiry OAuth credentials through Pi;
`--no-refresh` only checks whether credentials are configured, without renewal
or a network request. Checks never request models or run inference, and do not
establish account-specific model access. Credentials are never printed.
This entry supports only this provider's login and check operations.

Setup creates an empty **public settings file** only when it is missing:
`<Pi agent directory>/pi-copilot-provider.json` (normally
`~/.pi/agent/pi-copilot-provider.json`; `--agent-dir` or `PI_CODING_AGENT_DIR` changes
the directory). The login screen shows its **full absolute path beside the
GitHub device code**. Existing contents are never overwritten.

To use your own public OAuth app, enable **Device Flow** in its GitHub settings
and edit that file:

```json
{ "appId": "YOUR_PUBLIC_OAUTH_APP_ID" }
```

`{}` uses the public **pi-copilot-provider** app,
`Ov23liJaRejZAdLHtik4`, maintained in the single `DEFAULT_CLIENT_ID` constant in
`oauth.mjs`. Its rotating access/refresh token responses are preserved in Pi's
OAuth storage. There is no app-ID prompt or client-ID environment
override. No client secret or token belongs in this file. Invalid JSON/settings
stop authentication and report the file path. Sign in again after changing the
app ID: credentials are bound to the issuing app, GitHub issuer, and fixed CAPI
audience. Changes are re-read on each authentication operation.

In the interactive UI, the provider's footer spells out session input/output
tokens, cache reads/writes, context usage, model/thinking, and estimated versus
reported cost. It retains other extensions' status lines and wraps long labels.
**Last request pi-copilot-provider credits used** comes only from the backend's reported
`copilot_usage.total_nano_aiu` on a completed response, using **one credit =
1,000,000,000 nano-AIU**. Missing or interrupted usage is shown as unavailable;
the UI does not estimate credits or claim to know your remaining balance.

## Authentication and recovery

- Device authorization requests `read:user` using GitHub's form device flow.
  The GitHub access token goes directly to `https://api.githubcopilot.com` with
  `Authorization: Bearer` and `Copilot-Integration-Id: copilot-developer-cli`.
  There is no `/copilot_internal/v2/token` exchange.
- Pi's OAuth storage owns persistence and the refresh lock. Pi renews
  tokens with less than five minutes left. Rotating refresh tokens and their
  expiry are stored; an omitted replacement removes the old refresh token.
  Renewal never requires a model-list request.
- Network failures, transient HTTP responses, and incomplete streams can be
  repeated **only before any output event**. There are at most two retries by
  default (three total attempts). Native SDK retries are disabled. `Retry-After`
  seconds/dates and `retry-after-ms` are honored, with a 60-second maximum wait;
  a longer requested wait stops without sending another request.
  Pi's default `retry.provider.maxRetries: 0` disables native retries and does
  not disable this provider's recovery. To explicitly disable custom recovery,
  set `"maxRetries": 0` in `pi-copilot-provider.json` (valid range: 0–3). An explicit
  custom limit wins over Pi's limit; otherwise a positive Pi limit is honored
  up to three retries. The two budgets are never multiplied.
- Once output starts, an incomplete response is a terminal error. The request
  is never replayed automatically, and the final error contains no executable
  tool calls. Review partial text before asking Pi to continue. Both raw SSE
  completion and Pi's native tool/response parsers guard premature EOF.
- Errors identify the failing stage and suggest app configuration, sign-in,
  model, subscription, or connection actions. OAuth response bodies and native
  exception text are never copied into user-facing errors. Terminal errors
  avoid Pi's outer automatic retry classifier to prevent stacked retries.

## Limits

The model picker follows `GET https://api.githubcopilot.com/models` for your login.
It includes picker-visible streaming chat models with an explicitly returned
HTTP endpoint supported by Pi (Responses, Chat Completions or Anthropic Messages).
New IDs such as `gpt-6.3-astra` and `mai-code-2.1` use that returned endpoint,
context/output limits, vision flag and supported thinking levels. The provider
does not infer compatibility from a model's name or add sibling IDs. Pi's native
tools and extension tools, including subagent tools when installed, use the same
transport; no separate agent execution is implemented by this provider.

The live catalog replaces Pi's bundled availability; stale bundled IDs are not
added to it. Hidden endpoint-backed chat models are retained in Pi's all-model
catalog. Models without a supported endpoint, image-generation models and
embedding models are excluded. Model availability does not guarantee your account
will accept inference. No account policy is changed.
For an explicit hidden model, pass the bare exact ID with `--model` and a separate
`--thinking` argument. Pi can synthesize picker-external CLI metadata; this
provider re-resolves the exact full-catalog entry before dispatch. Unknown IDs
and literal IDs containing thinking suffixes are rejected before inference.

Startup loads the catalog through Pi's public model runtime before initial model
selection. Pi's `models-store.json` stores the last successful catalog, bound to
the OAuth app, issuer, endpoint and login by a one-way identifier. A new login or
app cannot reuse another login's catalog. The identifier survives token rotation
for new logins; older credentials safely require discovery after rotation.
Checks within five minutes reuse the matching cache. `--offline` / `PI_OFFLINE`
restore only a matching cached catalog without requesting models. A failed
refresh warns and keeps a matching cache; without one, the picker stays empty.
Reconnect and open `/model` to refresh. OAuth renewal does not request the catalog.
New model dollar rates absent from Pi are unknown; zero-valued schema placeholders
do not establish free usage. The footer shows their cost estimate as unavailable
and continues displaying backend-reported Copilot credits.

HTTP authorization rejection requires `/login`; the provider cannot safely persist
a forced rotation through the native streaming interface. It never rotates an
ephemeral token on a CAPI rejection. A failed/ambiguous refresh is submitted at
most once per process. If a refresh response was lost, sign in again before
restarting Pi, since its preserved on-disk credential may contain the old token.
Pi stores OAuth credentials under the `pi-copilot-provider` key in its own
`auth.json` in the Pi agent directory; this extension does not add credential
encryption or another credential file. Public app settings belong in
`pi-copilot-provider.json`, separate from credential storage.

Live GitHub authorization and live CAPI acceptance require your account. The
included checks use dummy credentials and simulated HTTP responses; they do not
prove your subscription or organization's app policy permits access.

## Checks

```powershell
npm test
npm run test:cli:self
npm run test:cli
```

Run these commands from the checkout root. Native SDK and footer tests discover
local and conventional global Pi installations automatically; without Pi, those
tests are explicitly skipped. For a custom global package location, point the
tests at its public package manifest:

```powershell
$env:PI_COPILOT_TEST_PI_PACKAGE = Join-Path (npm root -g) '@earendil-works/pi-coding-agent/package.json'
npm test
```

Tests cover authoritative catalog discovery, login-bound caching, endpoint and
thinking metadata, OAuth binding/rotation/cancellation/redaction, retries and waits,
standalone login and status through Pi's native credential store,
raw SSE completion, partial text/tool failures, and the actual installed Pi SDK's
tool payload plus second-turn echo on all three chat APIs. The real CLI harness
checks separate file-tool execution, retries, interrupted text/tool streams,
authentication/quota errors, and access/refresh rotation across fresh Pi
processes. See [the CLI acceptance guide](tests/cli/README.md) for the contract,
isolation, and evidence. No real credentials, login, model probing, or service
process are used.
