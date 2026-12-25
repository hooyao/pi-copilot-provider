# AGENTS.md

This file is the project's constitution: durable architecture, contribution
rules, and acceptance standards. Keep procedures in skills, usage in README.md,
and change history in Git. Standard agents use this file and `.agents/skills/`
directly; keep a single instruction source and a single set of skills.

## Product and boundaries

This is a standalone Pi extension for direct GitHub Copilot access. Pi owns
native model transports, tool execution, credential storage and refresh locks,
and model-catalog storage. Reuse its public APIs; do not copy Pi internals or
introduce a bridge, proxy process, or a second credential store.
Standalone authentication uses Pi's public ModelRuntime and native credential
store. Never intercept Pi commands or modify the installed Pi, PATH, or shell profile.

Custom-app credentials are bound to their public OAuth app, GitHub issuer, and
fixed Copilot origin. Never send them to redirects or other audiences. Public
settings contain no credentials. Authentication failures must remain actionable
without revealing tokens, response bodies, or private account data.

## Model and transport contracts

- Copilot's authenticated catalog establishes exact IDs, supported endpoints,
  limits, and capabilities. Do not infer facts from model names or siblings.
  Picker visibility and explicit-ID inference are distinct capabilities.
- Catalogs belong to the current login. Preserve Pi's generation-checked
  publication and credential-bound cache isolation; stale asynchronous work
  must never publish into a new login.
- Preserve Pi's native request, tool, reasoning, image, usage, and response
  semantics. Keep upstream rejection observable instead of silently stripping
  fields to manufacture compatibility.
- Retry only within a finite budget before observable output. Interrupted
  streams must surface an error and must never execute partial tool calls.
- A model appearing in a catalog or an HTTP 200 is not client compatibility.
  Promised compatibility requires the real Pi client to execute the affected
  tools and subsequent turns successfully, using the client's own events and
  artifacts as evidence. Use real subagents when the changed path involves them.
  State explicitly when evidence is offline or live, unavailable, or inconclusive.

## Contributions and verification

- Repository files, code, comments, and commits are English. Chat follows the
  user's language. Preserve unrelated work and stage only intended public paths.
- Every code change must go through a feature branch and a GitHub pull request
  targeting main. Never push code changes directly to main or bypass the PR
  requirement for a release. Creating a PR does not authorize its merge.
- Credentials, local settings, sessions, logs, and captures stay outside commits
  and packages. Keep the repository and package allowlists intentional.
- Write tests from observable contracts, not implementation details. Include
  rejection and failure cases; prove important regression tests fail when their
  guarded behavior is broken. Default tests are offline and use synthetic data.
  Live authorization and billable inference require an explicitly requested run.
- Run `npm test` for pure logic and `npm run test:cli` for real Pi acceptance
  with isolated synthetic transport. Protocol changes need coverage for each
  affected API, including tool execution and the echoed second turn.
- Keep project-owned skills only in `.agents/skills/`. Use `copilot-model-sync`
  to reconcile model support and `ship-pr` to review and release. Maintenance
  procedures must not become status entries in this file.
- Release version equals package.json and the GitHub `vX.Y.Z` tag on the exact
  merged PR commit on main. Never move published tags or publish this private
  package to npm. External publication requires explicit intent.
