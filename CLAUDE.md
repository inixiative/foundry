# Foundry

Foundry is a local harness around native coding agents (Claude Code by default). It adds project context, checks from Wardens, a record of every turn and shared threads. People use it from its own viewer or from an ACP host (Zed, Paseo, T3 Code).

This file holds the rules and the map. How each part works is in `docs/`; when a behavior changes, change its doc, not this file.

## Packages

| Path | Package | What goes there |
|---|---|---|
| `packages/core` | `@inixiative/foundry-core` | Engine primitives (Thread, Harness, ContextLayer/Stack, middleware, signals, capability gate) and the model registry. Data and pure functions: no behavioral opinions, agent implementations or providers. |
| `packages/foundry` | `@inixiative/foundry` | Everything with an opinion: daemon, turns, Wardens, Librarian, providers, MCP bridge, viewer. |
| `packages/acp` | `@inixiative/foundry-acp` | The stdio ACP agent. It drives threads through the running daemon and never runs a turn itself. |

- If code decides *how* to use a primitive, it belongs in `packages/foundry`.
- `packages/acp` reaches Foundry only through `@inixiative/foundry/client` (and `/daemon` for its `setup` command), plus foundry-core for shared types and constants.
- Native CLI sessions are launched by `@inixiative/agent-session`. The Chorus client lives in `@inixiative/integrations`. Fix a gap there, not with a copy here.
- Oracle (evals) is its own repo and depends only on foundry-core.

## Commands

```bash
bun run check             # typecheck, lint, atlas, tests: run before pushing
bun run typecheck         # core, foundry, acp, scripts, browser
bun run test              # core, foundry, acp and daemon tests; CLI recordings replayed, no network
bun run test:acp          # also test:core, test:foundry
bun run test:browser      # viewer suite; needs `bunx playwright install chromium`
bun run test:live         # runs against this machine's logins and re-records the cassettes
bun run start             # daemon and viewer on port 4500 (`dev` watches)
bun run acp               # the ACP agent on stdio
bun run doctor            # check settings, Kingdom pairing and Archive
```

Run `test:live` whenever a CLI, `@inixiative/agent-session` or a transport changes, and treat drift as a bug to review ([live-testing.md](docs/live-testing.md)).

## Finding code

Every source file carries an `@atlas` block (`@kind`, `@partOf`, `@uses`). Search by concept before grepping: `bunx atlas query --partOf feature:wardens`, or `bunx atlas graph --json`. Concepts and the docs behind them are in `.atlas/concepts.ts`.

When you add or move a file, run `bunx atlas stamp <path> --write` and keep the block true. `bun run check` fails below 100% coverage.

## The parts

| Part | What it does |
|---|---|
| **Artificer** | The native session that does the work. Code calls it the `executor`. |
| **Warden** | Knows one concept region of a project. It advises on messages and guards finished turns, in one class (`agents/warden.ts`). |
| **Librarian** | Sole writer of thread state. It reconciles the signals others emit. |
| **FlowOrchestrator** | Wires Wardens and the Librarian into each turn (`agents/flow-orchestrator.ts`). |
| **Herald** | Cross-thread awareness. Not built: `ask_herald` and the `chorus.heralds` settings are placeholders. |

A project's set of Wardens is its **chorus**. Every term, with its source file, is in [ANATOMY.md](docs/ANATOMY.md).

## Rules

**Harness**
- Wrap the native agent; don't rebuild what it does. Compaction is Claude Code's own (`providers/claude-context-budget.ts`): add no summarizer.
- Middleware runs in Foundry's harness, never in vendor hooks, so every ACP host gets the same turn path.
- A fresh install's threads are unwrapped: no layers, Wardens or thread state, only the standing session briefing. Everything else is opt-in.
- Write nothing into the user's repo or home to teach an agent Foundry's tools. The how is in `packages/foundry/src/plugin/skills`; the when is in the session briefing (`agents/chorus-reception.ts`).
- Each context layer is its own small cache with its own budget and source, not a slice of one shared window. Only new or changed layers are sent.

**Wardens**
- Wardens are generated from a project's regions. Never write a Warden subclass, or a Warden in settings.
- Regions, the Warden brief and the project's `chorus` settings come from its Chorus working copy (`~/.chorus/projects/<owner>/<repo>/`). Foundry only reads it.
- Nothing in a checkout reaches a Warden: no `CLAUDE.md`, `AGENTS.md`, role file or personal brief.
- Wardens point; the main thread decides. They never block, and `NO_COMMENT` is the expected answer. Only the structural tool gate (`turns/tool-gate.ts`) can deny a call.
- Every Warden is asked at every trigger point that reaches it. Add no router or pre-filter.
- All classification goes through `packages/foundry/src/classify`. Charters are committed files there, never settings.
- A user's message never waits for a Warden host to start. If the host isn't serving, the call is skipped, never run cold somewhere else.
- A project's Wardens run in one of three places: this machine's project host, a dev-mode Chorus, or a hosted Chorus through Kingdom. Keep all three behaving the same ([subscription-decisions.md](docs/subscription-decisions.md)).

**Models**
- Cheap models decide, capable models work. Wardens run on Haiku 5.5; the one built-in exception is the second stage, Sonnet 5.5 at low effort, asked only after a first-stage yes.
- Subscription logins are the default. API-key providers need `apiTokens: true`; never add a paid fallback or a silent model substitution.
- Decisions run on the Claude login, whatever worker the thread uses.

**Outside parties**
- A member's post is data from an outside party, always labelled as such.
- Kingdom decides what a member may do. Never infer it from a stored grant row; when unsure, ask or refuse.
- Agents use secrets by reference and never read them.

**Code**
- Remove unused systems entirely: no compatibility shims, re-exports of removed types or `_unused` variables.
- Before any run that measures Wardens or Foundry, use the `experiment` skill, or `probe` for a quick check.

## Settings and data

- Runtime settings are in `.foundry/settings.json`, edited through the viewer and applied live where possible. Agents declared there are executors only.
- The journal, `.foundry/sessions.sqlite`, is the record of every turn. Settings changes are logged in `.foundry/audit.jsonl`.
- Postgres is optional, only for the `postgres` memory tool.

## Where to read more

| Working on | Read |
|---|---|
| Any unfamiliar term | [ANATOMY.md](docs/ANATOMY.md) |
| A turn end to end, triggers, check-ins, MCP tools | [FLOW.md](docs/FLOW.md) |
| ACP hosts | [FOUNDRY-ACP.md](docs/reference/FOUNDRY-ACP.md) |
| Warden hosts, logins, workers, models | [subscription-decisions.md](docs/subscription-decisions.md), [native-authentication.md](docs/native-authentication.md) |
| Instructions, thread roles, chorus settings, compaction | [usage-and-context.md](docs/usage-and-context.md) |
| Subagents, audit log, Archive capture | [THREAD-TREE.md](docs/THREAD-TREE.md), [session-archives.md](docs/session-archives.md) |
| Shared threads and members | [CONVERSATIONS.md](docs/reference/CONVERSATIONS.md) |
| `/feedback` and `/correction` | [FEEDBACK-LOOP.md](docs/FEEDBACK-LOOP.md) |
| Schedules | [scheduler.md](docs/scheduler.md) |
| Kingdom access | [kingdom-access.md](docs/kingdom-access.md) |
