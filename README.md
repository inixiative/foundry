# Foundry

> Part of [inixiative](https://www.inixiative.com), technology for cooperation. See [all the projects](https://github.com/inixiative).

**Local open-source workspace and harness for running multi-thread AI coding agents across your repositories, with git worktree isolation, structural tool gating, secret isolation, session capture to Archive, and ACP/MCP integration.**

When you run coding agents in separate terminal windows, transcripts scatter, you repeat the same project corrections on every new thread, and pasted credentials end up in model logs. Foundry runs locally on the agent subscriptions already on your machine (`claude`, `codex`, `muse`, `agy`, or `gemini`), keeps one worker per thread, and captures every session into your local [Archive](https://github.com/inixiative/archive). Connecting [Kingdom](https://github.com/inixiative) and [Oracle](https://www.inixiative.com/oracle/#waitlist) adds team integrations, shared threads, and hosted context reminders.

[Try the demo](https://www.inixiative.com/foundry/demo/?pitch=repeat) | [Oracle beta waitlist](https://www.inixiative.com/oracle/#waitlist) | [System anatomy](docs/ANATOMY.md) | [ACP host guide](docs/reference/FOUNDRY-ACP.md) | [Core API reference](docs/api/PRIMITIVES.md)

## Packages

| Package | Path | Version | License | Role |
| --- | --- | --- | --- | --- |
| `@inixiative/foundry-core` | `packages/core` | `0.5.27` | [MIT](./LICENSE-MIT) | Engine primitives: context layers, capability gate, middleware chain, signals, threads, harness, tracing, and lightweight adapters. |
| `@inixiative/foundry` | `packages/foundry` | `0.5.29` | [BSL 1.1](./LICENSE-BSL) | Local daemon, native session adapters, MCP tool bridge, structural tool gate, Preact viewer, Archive capture, and Kingdom client. |
| `@inixiative/foundry-acp` | `packages/acp` | `0.1.15` | [MIT](./LICENSE-MIT) | Stdio Agent Client Protocol (ACP) adapter so external hosts (Paseo, T3 Code, Zed) drive the local Foundry daemon. |

`@inixiative/foundry-core` is usable standalone with two direct runtime dependencies (`@inixiative/secret-scratch` and `uuidv7`) and an optional `@inixiative/archive` peer dependency.

## Install

Requires [Bun](https://bun.sh) 1.4.4, at least one logged-in agent CLI (`claude` by default; optionally `codex`, `muse`, `agy`, or `gemini`), and macOS if you want the LaunchAgent daemon (`launchd`). Local Archive capture runs on Docker.

Set up Foundry for your editor:

```bash
bunx @inixiative/foundry-acp setup
```

`foundry-acp setup` installs `@inixiative/foundry-acp` globally with Bun, installs and starts the macOS daemon from `~/.foundry/home`, and adds Foundry to T3 Code and Paseo when they are on this Mac (`--yes` accepts its questions, `--reinstall` replaces an existing daemon). `foundry-acp doctor` says what of that works. To hear a project's Wardens, run the longer command Kingdom shows on that project's page, in the project's folder: it also links the folder to its Chorus. Open `http://localhost:4500` for Foundry's own app; editors don't need it. Host details: [pointing a host at Foundry](docs/reference/FOUNDRY-ACP.md#10-pointing-a-host-at-foundry).

Or run from source:

```bash
git clone https://github.com/inixiative/foundry.git
cd foundry
bun install
bun run setup
bun run start
```

## How Foundry works

### Threads, worktrees, and native workers

Each thread is one line of work with its own context stack, append-only journal, worker choice, and git worktree assignment. You choose a subscription worker per thread or project default from six supported CLIs (`claude-code` runs `claude`, `codex` runs `codex`, `muse` runs `muse`, `agy` runs Antigravity's `agy`, `gemini-cli` runs `gemini`, and `grok` runs `grok`), using the logins already on your machine with no API key required.

- **Git worktree isolation:** Each thread gets its own git worktree using the project's worktree mode, so parallel threads never share a working directory. You can recreate a released worktree from the thread without destroying existing checkouts.
- **Subagent thread tree:** Subagents spawned by Claude Code or Codex become observed child nodes under the parent thread and are captured into Archive linked to that parent ([docs/THREAD-TREE.md](docs/THREAD-TREE.md)).
- **Inline corrections:** Type `/feedback <correction>` in any thread to record a correction alongside the exact turn that prompted it and review open items in the feedback inbox ([docs/FEEDBACK-LOOP.md](docs/FEEDBACK-LOOP.md)).

### Context layers (`@inixiative/foundry-core`)

Rather than concatenating static prompt strings on every call, `@inixiative/foundry-core` manages context in named `ContextLayer` caches with explicit staleness windows and structured block assembly:

```ts
import { ContextLayer, ContextStack, inlineSource } from '@inixiative/foundry-core';

const conventions = new ContextLayer({
  id: 'conventions',
  prompt: 'Follow these repository rules before editing code.',
  sources: [inlineSource('auth-rule', 'Reuse packages/auth for session verification.')],
  staleness: 60_000,
});

const stack = new ContextStack();
stack.addLayer(conventions);
await stack.warmAll();

const assembled = stack.assemble('You are working in acme-api.');
// assembled.blocks -> [{ role: 'system', ... }, { role: 'layer', id: 'conventions', ... }, { role: 'content', id: 'conventions', ... }]
// assembled.text   -> all blocks joined with blank lines
```

- **`sources`:** Accepts any `ContextSource`: `inlineSource`, `fileSource`, `.asSource(...)` on `FileMemory`, `SqliteMemory`, `HttpMemory`, or `MarkdownDocs`, or a custom adapter.
- **`staleness`:** Time in milliseconds before `checkStaleness()` marks a warm layer stale for refresh; `warmAll()` loads every cold or stale layer in parallel.
- **`assemble(agentPrompt?, filter?)`:** Returns ordered `blocks` (system prompt, per-layer prompt, and layer content) alongside joined `text`, letting middleware or agents slice the stack with a `LayerFilter`.

### Structural tool gate (`CapabilityGate`)

Runtime permission modes vary by CLI, and you or your host app can relax them per session. Foundry enforces structural tool rules (`allow`, `prompt`, `deny`, plus `protectedPaths`) on top of every permission mode, built on `CapabilityGate` and `ActionQueue`:

```ts
import { ActionQueue, CapabilityGate, type PermissionPolicy } from '@inixiative/foundry-core';

const policy: PermissionPolicy = {
  defaults: 'prompt',
  capabilities: {
    'file:read': 'allow',
    'file:delete': 'deny',
  },
  protectedPaths: ['.env', 'packages/auth/'],
};

const queue = new ActionQueue();
const gate = new CapabilityGate(policy, queue);

// Resolves immediately: 'file:read' is allowed
await gate.require('file:read', {
  agentId: 'executor',
  threadId: 'billing-auth',
  detail: 'Reading packages/auth/session.ts',
});

// Enqueues an approval request on `queue` and waits for a decision (throws CapabilityDeniedError if rejected)
await gate.require('file:write', {
  agentId: 'executor',
  threadId: 'billing-auth',
  detail: 'Editing packages/auth/session.ts',
  meta: { path: 'packages/auth/session.ts' },
});
```

- **`capabilities` and `defaults`:** Map built-in capabilities (`file:read`, `file:write`, `file:delete`, `exec:shell`, `net:api`, `browser:execute`, and custom `tool:<Name>` keys) to `allow`, `prompt`, or `deny`.
- **`protectedPaths`:** Forces `prompt` on `file:write` and `file:delete` whenever `meta.path` contains a listed path fragment, even if that capability is set to `allow`.
- **Viewer and ACP approval:** In the Foundry app, `prompt` requests surface simultaneously in the viewer and any connected ACP host; the first answer settles the request.

### Thread execution (`Harness`)

`Thread` holds the `ContextStack` and registered agents; `Harness` dispatches messages through the default executor and records a `Trace` for every turn. Continuing with `stack` from the context-layers example above:

```ts
import { Executor, Harness, Thread } from '@inixiative/foundry-core';

const thread = new Thread('billing-auth', stack);
thread.register(
  new Executor({
    id: 'executor',
    stack,
    handler: async (context, payload: string) => {
      return `Handled "${payload}" with ${context.length} chars of context`;
    },
  }),
);

const harness = new Harness(thread, { dedup: true });
harness.setDefaultExecutor('executor');

const { result, trace } = await harness.send({
  id: 'msg-1',
  payload: 'Fix session expiry on password reset',
});
// result.output -> 'Handled "Fix session expiry on password reset" with 97 chars of context'
// trace         -> execution spans, timing, and active layer metadata
```

- **`Executor`:** Receives the assembled context string and message payload; Foundry's app layer backs this handler with native CLI sessions (`ClaudeCodeSessionAdapter`, `CodexSessionAdapter`) or API providers.
- **`Harness.send`:** Runs registered stages, deduplicates repeated message IDs when `{ dedup: true }` is passed, and returns `{ result, trace, invokedAgents, activeLayers }`. For multi-stage pipelines, middleware, and signals, see [docs/api/PRIMITIVES.md](docs/api/PRIMITIVES.md).

### Secret scratch pad

Pasting an API key or token into an agent chat normally writes the secret into provider prompts and local session transcripts. Foundry uses [`@inixiative/secret-scratch`](https://github.com/inixiative/secret-scratch) to intercept `$$value` tokens (and recognized credential formats) before the model or transcript sees them, replacing each secret with an opaque reference (`†<message>.<n>`).

The agent then uses the secret through two local MCP tools without ever reading the raw value:

- **`secret_scratch`:** Writes the referenced secret to an `.env` key (`action: "env"`), writes a key file (`action: "write"`), lists pending references (`action: "list"`), or moves it into Foundry's local keychain (`action: "keep"`) for future threads and scheduled runs.
- **`secret_pipe`:** Pipes the secret to a shell command's stdin (for example, `gh secret set API_TOKEN`), discards stdout so the value cannot echo back into context, and returns only the exit code.

### MCP bridge, ACP hosts, and shared threads

- **Local MCP bridge:** Main threads on Claude Code, Codex, Antigravity, Gemini CLI, and Grok receive Foundry's local MCP tools: plans (`set_plan`, `get_plan`, `clear_plan`), execution loops (`set_loop`, `loop_round`, `stop_loop`), thread management (`fork_thread`, `rename_thread`, `set_status`, `set_artifact`, `foundry_threads`), schedules (`set_schedule`, `list_schedules`, `remove_schedule`), secrets (`secret_scratch`, `secret_pipe`), and conversation controls. Feedback threads also receive `feedback_inbox`, `feedback_item`, and `feedback_status`. Muse Code threads run without the MCP bridge because Muse sessions do not yet support session MCP.
- **ACP hosts (`foundry-acp`):** Runs as a stdio ACP agent (`bun run acp` or installed `foundry-acp`) so Paseo, T3 Code, and Zed drive the same daemon, thread tree, approvals, and Archive capture as the viewer. Pass `--permission-mode <default|acceptEdits|plan|bypassPermissions>` to set a default session mode for hosts that do not send one ([docs/reference/FOUNDRY-ACP.md](docs/reference/FOUNDRY-ACP.md)).
- **Shared threads:** Conversations wrap a main thread with floor modes, conch handoff, and per-member tool limits enforced through Kingdom ([docs/reference/CONVERSATIONS.md](docs/reference/CONVERSATIONS.md)).

### Archive capture, Kingdom, and Oracle

- **Local Archive capture:** Foundry keeps no archive database of its own. It writes durable session snapshots into this machine's local [Archive](https://github.com/inixiative/archive) (`bun run archive setup` starts it on Docker Compose), which syncs onward to hosted Archives through Kingdom ([docs/session-archives.md](docs/session-archives.md)).
- **Kingdom:** Pair Foundry with Kingdom (`bun run kingdom pair`) to manage identity, enrolled Signet credentials, shared-thread relay, subscription pools, and read access to external tools such as GitHub, Slack, Linear, Notion, Jira, Drive, and Confluence ([docs/kingdom-access.md](docs/kingdom-access.md)).
- **Oracle:** Optional hosted service connected through Kingdom that evaluates real sessions and adds project context reminders to the agent's messages. Open Foundry ships standalone with no hosted reminders, and repository checkouts carry no local reminder configuration.

### How the stack composes

1. `@inixiative/agent-session` launches native CLI sessions (`claude`, `codex`, `muse`, `agy`, `gemini`) and preserves full token and cache telemetry.
2. `@inixiative/secret-scratch` strips pasted `$$value` secrets from prompts and replaces them with opaque references before the model or transcript sees them.
3. `@inixiative/foundry-core` turns those inputs into cached `ContextLayer` stacks, `CapabilityGate` checks, and traced `Harness` runs.
4. `@inixiative/foundry` wires core into the local daemon, Preact viewer, MCP tool bridge, local `@inixiative/archive` capture, and `@inixiative/signet` Kingdom transport.
5. `@inixiative/foundry-acp` exposes that local daemon over stdio so any ACP host drives the same threads and approval queue.

## CLI, API, and configuration

```bash
bun run setup            # Interactive wizard for .foundry/settings.json (providers, layers, sources, projects)
bun run start            # Load settings and start the viewer + harness on port 4500
bun run dev              # Start with file watching
bun run doctor           # Check settings, paired Kingdom Signets, and local Archive without starting agents
bun run doctor --offline # Check local settings only (skip Kingdom, Archive, and Muse checks)
bun run acp              # Run the stdio ACP agent directly
bun run archive setup    # Start local Archive (Docker Compose) and verify reachability
bun run kingdom pair     # Pair this machine with Kingdom (also: status, disconnect, login, capacity, project)
```

Send a message to a running Foundry instance over HTTP:

```bash
curl -X POST http://localhost:4500/api/messages \
  -H 'Content-Type: application/json' \
  -d '{"message": "What is the project structure?"}'
```

`POST /api/messages` accepts `message` (or `payload` / `content`), an optional `threadId`, and an optional `delivery` (`"steer"` or `"queue"`).

### Environment variables and ports

Subscription workers run by default with no API keys. To enable API-key providers, set `"apiTokens": true` in `.foundry/settings.json` and add the provider key to `.env.local` (see [.env.local.example](./.env.local.example) and [docs/subscription-decisions.md](docs/subscription-decisions.md)):

```bash
# Required only when "apiTokens": true in .foundry/settings.json
ANTHROPIC_API_KEY=sk-ant-...
OPENAI_API_KEY=sk-...
GEMINI_API_KEY=AI...

# Optional local services
DATABASE_URL=postgresql://postgres:postgres@localhost:5932/foundry
MUNINN_URL=http://localhost:8975
VIEWER_PORT=4500
```

Ports follow the `@inixiative/config` port registry (`bunx @inixiative/config ports foundry`): viewer `4500`, Postgres `5932`, and MuninnDB `8975` (REST) / `8976` (Web UI). `docker-compose.yml` provisions Postgres (`pgvector/pgvector:pg17`) and MuninnDB locally.

### Usage telemetry and context budgets

Claude cache reads, cache writes, and original usage tags flow through sessions, traces, token tracking, and viewer analytics. Foundry configures Claude Code with a 200,000-token native auto-compaction window and an `0.8` trigger (~160k tokens) by default. See [docs/usage-and-context.md](docs/usage-and-context.md) for overrides, counter semantics, and standing instruction composition.

## Viewer and daemon

### Viewer

The viewer at `http://localhost:4500` is a Preact dashboard served by Hono with no frontend build step (vanilla JavaScript and `htm` tagged templates).

- **Workspace switch:** **Threads** (`t`), **Board** (`b`, attention board grouped by status color and shape: green working, orange waiting on you, red blocked), **Watchtower** (`h`, work by stage), and **Scheduled** (`d`).
- **Right panel:** **Plan**, **Loop**, **Artifacts**, **Work**, **Context**, **Participants**, **Permissions**, **Heralds**, **Reminders**, and **Feedback**. Selecting an activity event, span, turn trace, or layer opens the inspector in the same panel.
- **Shortcuts:** Press `?` for all hotkeys, or `⌘K` for the command palette.

### Daemon (macOS LaunchAgent)

```bash
bun run daemon:install    # Install LaunchAgent and start Foundry
bun run daemon:start      # Clear any hold and start or restart the daemon
bun run daemon:stop       # Hold the daemon on its status page
bun run daemon:status     # Show launchd PID, exit code, and hold state
bun run daemon:logs       # Tail ~/Library/Logs/foundry/foundry.out.log
bun run daemon:uninstall  # Remove LaunchAgent and free port 4500
```

The installed daemon executes an exported commit under `.foundry/releases/<sha>` rather than your working tree, and starts any local Postgres or MuninnDB compose services referenced by `DATABASE_URL` or `MUNINN_URL`.

- **Auto-updates:** On by default (`"apply"`), for both git checkouts (`origin/main`) and global `foundry-acp setup` npm installs (driven by the blessed `@inixiative/config/versions.json` feed via `@inixiative/daemon`). To opt out or only check without restarting, run `npx @inixiative/daemon set foundry autoUpdate off` (or `"check"`), or set `daemon.autoUpdate` in `.foundry/settings.json` when no unified daemon config exists:

```json
{
  "daemon": {
    "autoUpdate": "apply",
    "updateCheckSeconds": 300,
    "bootTimeoutSeconds": 3600
  }
}
```

  `updateCheckSeconds` (default `300`) sets how often the supervisor checks for a newer release to stage as a candidate, pausing active turns with automatic continuation on restart. `bootTimeoutSeconds` (default `3600`) sets how long a candidate has to finish booting before rolling back to the previous stable release.
- **Status page and boot hold:** Port `4500` serves a status page from startup (and at `/status` while running). If a stable release fails to boot twice in a row with the same error, the supervisor holds it with automatic backoff retries (1, 5, 15, then every 60 minutes) rather than crash-looping; if changed settings break boot, the daemon moves them to `.foundry/settings.rejected-<ts>.json` and restores the last booting configuration.

## Testing

```bash
bun run check          # Bounded full check: typecheck + lint + atlas:check + test
bun run typecheck      # Typecheck core, foundry, acp, scripts, and browser targets
bun run lint           # Biome check
bun run atlas:check    # Verify Atlas graph and 100% coverage
bun run test           # Core, foundry unit/gate, acp, and daemon tests
bun run test:core      # @inixiative/foundry-core tests
bun run test:foundry   # @inixiative/foundry unit tests
bun run test:acp       # @inixiative/foundry-acp tests
bun run test:browser   # Viewer Playwright suite (requires `bunx playwright install chromium`)
bun run test:db        # Postgres integration tests on localhost:5932
```

## Documentation

- [System anatomy (`docs/ANATOMY.md`)](docs/ANATOMY.md): Every Foundry concept, source location, and live status.
- [Headless ACP guide (`docs/reference/FOUNDRY-ACP.md`)](docs/reference/FOUNDRY-ACP.md): Pointing Paseo, T3 Code, and Zed at `foundry-acp`.
- [Shared conversations (`docs/reference/CONVERSATIONS.md`)](docs/reference/CONVERSATIONS.md): Multi-member threads, floor modes, conch handoff, and Kingdom boundaries.
- [Core primitives (`docs/api/PRIMITIVES.md`)](docs/api/PRIMITIVES.md) and [adapters (`docs/api/ADAPTERS.md`)](docs/api/ADAPTERS.md): Standalone `@inixiative/foundry-core` API reference.
- [Thread tree (`docs/THREAD-TREE.md`)](docs/THREAD-TREE.md) and [feedback loop (`docs/FEEDBACK-LOOP.md`)](docs/FEEDBACK-LOOP.md): Subagent stitching and `/feedback` lifecycle.
- [Session archives (`docs/session-archives.md`)](docs/session-archives.md): Local Archive setup and Kingdom sync.
- [Kingdom access (`docs/kingdom-access.md`)](docs/kingdom-access.md): Integration discovery and Signet grants.
- [Subscription decisions (`docs/subscription-decisions.md`)](docs/subscription-decisions.md) and [native authentication (`docs/native-authentication.md`)](docs/native-authentication.md): Worker login selection, API-token overrides, and launch credential binding.
- [Usage telemetry and context budgets (`docs/usage-and-context.md`)](docs/usage-and-context.md): Cache counters, native compaction, and instruction composition.
- [Scheduler (`docs/scheduler.md`)](docs/scheduler.md) and [execution environments (`docs/EXECUTION_ENVIRONMENTS.md`)](docs/EXECUTION_ENVIRONMENTS.md): Scheduled threads and tool execution adapters.

## Acknowledgements

Thanks to **[T3 Code](https://github.com/pingdotgg/t3code)** (Theo and the Ping team) and **[Paseo](https://github.com/getpaseo/paseo)**, open-source agent runners whose open design informed Foundry's ACP integration and UX vocabulary.

Thanks to **UserEvidence** for supporting open-source software.

## Contributing

Contributions are welcome. Read the [contributing guide](https://github.com/inixiative/.github/blob/main/CONTRIBUTING.md) before you open a pull request. Aron Greenspan and the inixiative project own inixiative. You keep ownership of what you contribute and give them full rights to use it under the contributor agreement.

## License

- `@inixiative/foundry-core` (`packages/core/`) and `@inixiative/foundry-acp` (`packages/acp/`) are licensed under [MIT](./LICENSE-MIT).
- `@inixiative/foundry` (`packages/foundry/`) is source-available under [BSL 1.1](./LICENSE-BSL): free to use, including internally inside your organization, not to offer as a commercial service. It converts to MIT on 2030-04-06. See [LICENSE](./LICENSE).
