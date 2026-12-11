# Foundry

> Part of [inixiative](https://www.inixiative.com), technology for cooperation. See [all the projects](https://github.com/inixiative).

**Stop repeating yourself to your agents.**

Foundry is a local workspace for Claude Code and Codex. Save a correction alongside the work that prompted it. With hosted reminders, your agent gets the relevant project decisions before it plans the next task.

Aron Greenspan packaged a decade of work on SaaS apps into [reusable libraries](https://www.inixiative.com/building-blocks/). Then a coding agent built a second sign-in system beside the one his team already had. He built Foundry to help agents learn how you work.

[Try the demo](https://www.inixiative.com/foundry/demo/?pitch=repeat) · [Join the Oracle beta waitlist](https://www.inixiative.com/oracle/#waitlist)

## What it does today

1. **Record a correction.** Type `/feedback` followed by the correction. You can review it in your feedback inbox.
2. **Every agent you pay for, in one place.** Claude Code and Codex on your own subscriptions, a worker per thread, and every session captured. Agent apps such as Paseo and T3 Code that speak the Agent Client Protocol (ACP) can drive Foundry too.

## In progress

1. **Stop being a meat proxy.** Your agent, their agent and the people in one thread, hashing out the work. *(Hosting a shared thread works; the view for people who join is in progress.)*
2. **Stop checking a dozen apps.** Whatever comes in (a Slack DM, a review request, an email) reaches you already researched and in context. It's read as data, so it can't instruct your agent. *(In progress: Kingdom streams GitHub, Slack and Linear events; the Foundry inbox is not wired yet.)*
3. **Set up your repo.** Foundry reads your repo and builds the docs and Wardens. *(In progress.)*

The voice of your project.

## How it works

1. **You work with your own agent.** Threads run Claude Code or Codex on the logins already on your machine, from Foundry's viewer or an ACP app. No API key needed.
2. **Your project guides the next task.** On projects with hosted reminders, small agents called Wardens show your coding agent which parts of your docs apply to its request. The agent decides what to use. A fresh install runs without hosted reminders.
3. **Every session is kept.** Sessions land in your local [Archive](https://github.com/inixiative/archive).

## Install

Requires macOS (the daemon is a launchd agent), [Bun](https://bun.sh) 1.4.4 or later, and Claude Code logged in (`claude`). For a Codex worker, also `codex login`. The local Archive runs on Docker.

```bash
bunx @inixiative/foundry-acp setup
```

This installs Foundry and `foundry-acp` globally, runs the daemon from `~/.foundry/home` and prints the settings for Paseo and T3 Code. Then open http://localhost:4500. Details: [pointing a host at Foundry](docs/reference/FOUNDRY-ACP.md#10-pointing-a-host-at-foundry).

From source:

```bash
git clone https://github.com/inixiative/foundry.git
cd foundry
bun install
bun run setup
bun run start
```

## License

The core engine (`@inixiative/foundry-core`) and the ACP adapter (`@inixiative/foundry-acp`) are [MIT](./LICENSE-MIT). The Foundry app (`@inixiative/foundry`) is source-available under [BSL 1.1](./LICENSE-BSL): free to use, including inside your organization; not to sell or offer as a commercial service. It becomes MIT on 2030-04-06. See [LICENSE](./LICENSE).

---

## Under the hood

Foundry runs on your machine. It reaches Kingdom for identity, integrations and Signets, captures sessions into the local Archive, and runs native sessions through agent-session ([anatomy](docs/ANATOMY.md), [session archives](docs/session-archives.md), [Kingdom access](docs/kingdom-access.md), [subscription-only setup](docs/subscription-decisions.md), [native runtime authentication](docs/native-authentication.md)).

Underneath, Foundry is a framework for agent systems in which you set the context, permissions and routing each agent gets.

- **Context layers:** stackable context slices with staleness and caching. Agents see what you decide they should see.
- **Tool gate:** structural tool rules decide each native tool request (allow, ask or deny). Asks surface in the viewer, or go to the ACP host, for approval. Core's capability gate is the underlying primitive.
- **Secret scratch pad:** `$$value` secrets (and recognised tokens) are lifted before the model or transcript sees them and used by reference through `secret_scratch` and `secret_pipe`, powered by [`@inixiative/secret-scratch`](https://github.com/inixiative/secret-scratch).
- **Thread tree:** subagents are their own threads tied to their parent, stitched into Archive as one artifact.
- **Viewer:** where you run threads, answer approvals and change settings, in Kingdom's look.

## Structure

```
packages/
  core/     @inixiative/foundry-core   — engine primitives, zero external deps
  foundry/  @inixiative/foundry        — framework, providers, viewer, adapters
  acp/      @inixiative/foundry-acp    — ACP agent for host apps (Paseo, T3 Code, Zed)
```

Core is usable standalone. It includes context layers, agents, middleware, signals, thread, harness, tracing, and lightweight adapters (file, sqlite, http, markdown).

Foundry adds opinions: native Claude Code and Codex sessions via `@inixiative/agent-session`, API providers behind `apiTokens` (Anthropic, OpenAI, Gemini), the viewer, heavy-infra adapters (Postgres, MuninnDB), and the middleware roles (Wardens, thread state).

## Setup

Requires [Bun](https://bun.sh) 1.4.4 (the version in `packageManager`).

Run `bun run setup` to choose a worker and model. Setup creates `.foundry/settings.json` with one executor. On a fresh install, Foundry sends your message to the native session as you typed it. Context layers and sources are optional. Hosted reminders require separate setup for your project.

The default worker uses your Claude Code subscription. Log in with `claude` first. To run a Codex worker, use `codex login`. You can choose a worker for each thread.

For API-key providers, set `"apiTokens": true` in `.foundry/settings.json`. Setup writes the provider key to `.env.local`. See [subscription decisions](docs/subscription-decisions.md).

### Environment variables

```bash
# Only with "apiTokens": true — pick one provider
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...
GEMINI_API_KEY=AI...

# Optional
DATABASE_URL=postgresql://...   # Postgres memory tool (optional)
VIEWER_PORT=4500                # Dashboard port (default: 4500)
```

Local ports come from the `@inixiative/config` port registry (Foundry is block 5: viewer 4500, Postgres 5932, Redis 6879, MuninnDB 8975/8976; `bunx @inixiative/config ports foundry`).

## Running

```bash
bun run doctor       # Inspect existing setup without starting agents or making provider calls
bun run doctor --chorus  # Ask the running daemon for each chorus's Layer 1 and Layer 2 health; exit 1 if one is failing
bun run start        # Production — loads config, starts viewer + harness
bun run setup        # Reconfigure (additive — edit agents, layers, sources, projects)
bun run acp          # ACP agent on stdio (what hosts launch)
```

Send messages through the viewer chat or the API:

```bash
curl -X POST http://localhost:4500/api/messages \
  -H 'Content-Type: application/json' \
  -d '{"message": "What is the project structure?"}'
```

### Daemon

`bun run daemon:install` runs Foundry as a LaunchAgent. Before boot it starts the docker-compose services your `DATABASE_URL` and `MUNINN_URL` point at on this machine.

The daemon runs a release, not your working checkout: an exported commit with its own install under `.foundry/releases/<sha>`. With `"daemon": { "autoUpdate": "apply" }` in settings, it builds `origin/main` as a candidate (at startup and every `updateCheckSeconds`, default 300) and spins down to restart onto it: new messages are still accepted but wait ("waiting for restart"), and nothing new starts. Turns already running get a minute to finish on their own; a turn waiting on you (an approval or a question) is paused at once. Past that minute each turn still running is paused: stopped with its native session kept, and Foundry queues a continuation on its thread. Once they have stopped the daemon restarts; the continuations run first, picking up where each turn left off, then the waiting turns in the order they arrived, each thread resuming its native session. A runtime that can't stop a turn lets it run to its end. The header shows "Update ready: pausing N turns in m:ss unless they finish", with **Pause now**, **Restart now** once every turn is pausing (it names the turns that would be cut), and **Not now** (postpone this update; Settings › About offers **Update now**). An open viewer reloads itself when the restarted daemon is up. `drainTimeoutSeconds` (default 3600) is only a backstop. A turn a restart does cut off is settled on the next boot from the native session's own record (the Claude Code transcript or Codex rollout); one that record can't settle shows Continue and Retry on the thread. The update watcher ships with the release (the supervisor loads it from the booted release), so a change to how updates restart takes effect with the release itself. Update checks wait until the daemon has finished booting, so a slow boot on a loaded machine is never restarted mid-way. A candidate that boots becomes stable. One that fails to boot (it throws, or is still booting after `bootTimeoutSeconds`, default 3600; a stable boot that runs that long just relaunches) is marked failed and the daemon relaunches on stable; that commit is not tried again, the next commit on `main` is. A boot cut off before it finishes (a restart, a kill, a reboot) is tried again; only a third cut-off boot in a row marks the candidate failed, since a crash on boot repeats and an interruption doesn't. `"check"` only logs that `origin/main` moved. Release state is in `.foundry/releases/state.json`.

The daemon's port always answers. From its first moment the daemon serves a **status page** there (what it is doing: checking for an update, starting services, booting a release), and hands the port to the viewer as the viewer binds it, so an open tab shows the restart and returns to Foundry at the same address when it is up. While Foundry runs the same page is at `/status` (Settings › About links it), with the release it runs and its recent starts. A stable release that fails to boot twice in a row with the same error (it throws, exits, or dies within a minute of starting; a boot that only runs past its deadline still just relaunches) is **held** instead of relaunched for ever: the page shows the error and **Try again**, and the boot is also tried again when `settings.json` changes, when a new release is staged, and by itself after a minute, then 5, 15 and every 60 minutes, so a failure that clears on its own (a service still starting at login) recovers without you. `bun run daemon:stop` is the same hold, asked for: the page says Foundry is stopped and **Start Foundry** (or `bun run daemon:start`) brings it back, and an ACP host asking for Foundry is told it is stopped rather than starting it; `bun run daemon:uninstall` removes the LaunchAgent and frees the port, and installing again starts with no hold. These commands act on the installed daemon wherever you run them from. Why: on 2026-11-16 a repository file no release could boot on relaunched the daemon 1,600 times in five hours with nothing on the port to say so. Boots are recorded in `.foundry/releases/boots.jsonl`, a hold in `.foundry/releases/hold.json`.

A boot of stable that fails on changed settings sets them aside as `.foundry/settings.rejected-<ts>.json` and restores the last settings that booted.

## Testing

```bash
bun run check          # The full check: typecheck (5 targets) + lint + test
bun run test           # Core + Foundry tests
bun run test:core      # Core engine tests
bun run test:foundry   # Framework tests
bun run test:acp       # foundry-acp tests
bun run test:browser   # Viewer browser suite (needs `bunx playwright install chromium`)
bun run test:db        # Postgres tests (localhost:5932, the compose Postgres)
```

## Key concepts

Every part of Foundry, its name, where it lives and whether it is on: [the anatomy sheet](docs/ANATOMY.md).

### Context layers

```typescript
import { ContextLayer, ContextStack } from "@inixiative/foundry-core";

const system = new ContextLayer({ id: "system" });
await system.load(mySource);

const stack = new ContextStack();
stack.add(system);

const context = stack.assemble({ maxTokens: 8000 });
```

### Capability gate

```typescript
import { ActionQueue, CapabilityGate } from "@inixiative/foundry-core";

const queue = new ActionQueue();
const gate = new CapabilityGate({ defaults: "prompt", capabilities: { "file:read": "allow" } }, queue);

// This blocks until a human approves in the viewer
await gate.require("file:write", {
  agentId: "code-writer",
  threadId: "main",
  detail: "Writing to /src/index.ts",
});
```

### Harness (foundry-core)

Core's `Harness` sends a message through the agents you register on a thread: the default executor runs it, after any stages an explicit flow adds. Foundry threads run the executor directly by default.

```typescript
import { ContextStack, Executor, Harness, Thread } from "@inixiative/foundry-core";

const stack = new ContextStack();
const thread = new Thread("main", stack);
thread.register(new Executor({ id: "executor", stack, handler: async (context, message) => myAgent(context, message) }));

const harness = new Harness(thread);
harness.setDefaultExecutor("executor");

const result = await harness.send({ id: "m1", payload: "Fix the login bug" });
// result.trace — full execution trace with timing
// result.result.output — agent response
```

## Viewer

The viewer is a Preact dashboard served by Hono, with no build step (vanilla JS with htm tagged templates). It uses Kingdom's tokens and type.

- **Left rail:** Active threads (yours and shared), then Projects and the selected scope's threads.
- **Centre:** the thread's header band and tabs (Thread · Brief · Work · Loop), with the message box and pending approval cards.
- **Right panel:** Context · Participants · Permissions · Heralds · Pointers · Feedback; the inspector takes it over.
- **Board** (`b`): every thread by status, with filters. Status is colour, then shape: green working, orange needs you, red can't proceed.

Press `?` for every shortcut, or hold ⌥ while typing. `⌘K` opens the command palette.

## Acknowledgements

Big thanks to **[T3 Code](https://github.com/pingdotgg/t3code)** (Theo and the Ping team) and **[Paseo](https://github.com/getpaseo/paseo)**, open-source agent runners that helped shape the language Foundry uses and gave us a reference to check our work against. Thank you for working in the open.

Thanks to **UserEvidence** for supporting open-source software.

## Session archives

Foundry captures its durable sessions into this machine's local Archive (`bun run archive setup` starts it), which publishes onward to hosted Archives reached through Kingdom. See [setup and retrieval](docs/session-archives.md).

## Usage telemetry and context budgets

Claude cache reads/writes and original usage tags flow through sessions, providers,
traces, token tracking, and persisted analytics. Foundry defaults Claude Code to a
200k native compaction window with an 80% trigger (roughly 160k).
See [usage telemetry and native context budgets](docs/usage-and-context.md) for
configuration, counter semantics, and the limits of native compaction.
