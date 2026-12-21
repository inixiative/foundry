# Foundry System Documentation

> Agent infrastructure primitives for AI context management, evaluation, and improvement.

---

## Architecture Overview

Foundry is a **context management and orchestration layer** for AI agents. It manages what agents know, how they're composed, how they're evaluated, and how the system improves over time.

```
┌─────────────────────────────────────────────────────────────────────┐
│                            FOUNDRY                                    │
│                                                                       │
│  ┌───────────────┐  ┌──────────┐  ┌──────────┐  ┌───────────────┐  │
│  │ Agents        │  │ Providers│  │ Adapters │  │ Eval / Improve│  │
│  │               │  │          │  │          │  │               │  │
│  │ Context Stack │  │ Anthropic│  │ File     │  │ PR Fixtures   │  │
│  │ Thread        │  │ OpenAI   │  │ SQLite   │  │ Diff Scoring  │  │
│  │ Harness       │  │ Gemini   │  │ Postgres │  │ LLM Scoring   │  │
│  │               │  │          │  │          │  │ Regression    │  │
│  │ ActiveMemory  │  │ Runtime  │  │ HTTP     │  │ Trends        │  │
│  │               │  │ Adapters │  │ Markdown │  │               │  │
│  │ TokenTracker  │  │ Streaming│  │          │  │               │  │
│  │ Trace         │  │          │  │          │  │               │  │
│  └───────────────┘  └──────────┘  └──────────┘  └───────────────┘  │
│                                                                       │
│  ┌───────────────────────────────────────────────────────────────┐    │
│  │                    Viewer / Control Surface                    │    │
│  │  Thread Tree │ Conversation + Layer Bands │ Detail Drawer     │    │
│  │  Settings │ Analytics │ AI Assist │ Hotkeys │ Command Palette │    │
│  └───────────────────────────────────────────────────────────────┘    │
└─────────────────────────────────────────────────────────────────────┘
```

### Module Dependency Graph (Three-System Split)

```
┌── System 1: Core Agent Infrastructure ──┐
│  agents/ (core, zero deps)               │
│    ↓                                     │
│  providers/ (LLM + runtime adapters)     │
│    ↓                                     │
│  adapters/ (memory backends)             │
└──────────────────────────────────────────┘
          ↓
┌── System 2: Evaluation ─────────────────┐
│  eval/ (fixtures, scoring, improvement)  │
└──────────────────────────────────────────┘
          ↓
┌── System 3: Control Surface ────────────┐
│  viewer/ (UI, analytics, settings,       │
│           AI assist)                     │
└──────────────────────────────────────────┘
```

**No circular dependencies.** Each module only imports from modules above it.

---

## 1. Agents (`src/agents/`)

### Context Layer

The fundamental unit. A layer is an independently managed context cache.

```ts
const layer = new ContextLayer({
  id: "conventions",
  staleness: 60_000,   // ms before stale
  maxTokens: 4000,     // budget hint
  prompt: "Follow these project conventions strictly.",
  sources: [mySource],
});
```

**States:** `cold` → `warming` → `warm` → `stale`

Each layer carries:
- **Content** — the actual context text
- **Staleness** — automatic expiry timer
- **Prompt** — instruction explaining how this layer should be used
- **Sources** — `ContextSource[]` loaded in order on `warm()`

### Context Stack

Composes layers with token-budget assembly.

```ts
const stack = new ContextStack();
stack.addLayer(conventionsLayer);
stack.addLayer(memoryLayer);

// Token-budgeted assembly with prompt-layer pairing
const assembled = stack.assemble("You are a senior engineer.", layerFilter);
// Returns: { text, tokens, blocks: [{ role, id, content }] }
```

**Key feature: Prompt-Layer Pairing.** Each layer's prompt is included as a separate block, so the LLM knows *why* each piece of context exists.

### BaseAgent + AgentLLMConfig

Agents carry per-agent LLM configuration:

```ts
interface AgentLLMConfig {
  provider?: string;       // "anthropic", "openai", "gemini"
  model?: string;          // "claude-haiku-4-5-20251001"
  temperature?: number;    // 0 = deterministic
  maxTokens?: number;
  sources?: string[];      // layer IDs this agent can see
  maxDepth?: number;       // prevent infinite delegation
}
```

**Agent types:**
- `Executor` — takes context + payload, does work, returns full result

### Thread

The orchestrator. Owns the stack, manages agents, runs dispatch through middleware.

```ts
const thread = new Thread("main", stack, {
  description: "Primary agent thread",
  tags: ["production"],
});
thread.register(executor);
await thread.dispatch("executor", payload);
```

**Features:** middleware chain (always/conditional tiers), signal bus, dispatch log, fan-out (`thread.fan()`), metadata (description, tags, status).

### Harness

Entry point for external callers. Every message gets a full Trace.

```ts
const harness = new Harness(thread);
harness.setDefaultExecutor("executor");

const result = await harness.send({ id: "msg-1", payload: "build auth" });
// result.trace contains the full span tree
```

### Trace

Full span tree of a message's journey. Each span records: kind, status, duration, input/output, error, annotations, context hash, layer visibility.

**Span kinds:** `ingress`, `dispatch`, `execute`, `decide`, `middleware`, `writeback`, `egress`, `fan`

### Signal Bus

Typed pub/sub for side-channel information.

```ts
thread.signals.on("correction", async (signal) => {
  await memory.write(signal);
});
thread.signals.emit({ kind: "correction", content: "Use try/catch", source: "reviewer" });
```

### Token Tracker

Per-provider, per-model, per-agent cost accounting with budget enforcement.

- Tracks token usage (input/output) for every LLM call
- Aggregates costs by provider, model, and agent
- Enforces budget limits — agents are blocked when budget is exhausted
- Exposes data for the Analytics tab in the Viewer

### Other Primitives

- **CacheLifecycle** — rule-based lifecycle management with event queuing
- **MiddlewareChain** — composable pre/post dispatch hooks
- **InterventionLog** — manual operator overrides with correction signals
- **EventStream** — unified event bus (5K event history, push/pull); stores bounded JSON-safe copies (`boundedPlainCopy`), so every event serializes

---

## 2. Providers (`src/providers/`)

### LLM Providers

Zero SDK dependencies. Raw `fetch` to provider APIs.

```ts
interface LLMProvider {
  readonly id: string;
  complete(messages: LLMMessage[], opts?: CompletionOpts): Promise<CompletionResult>;
}
```

**Implementations:**
- `AnthropicProvider` — Anthropic Messages API (API key in header, system message extracted)
- `OpenAIProvider` — OpenAI Chat Completions
- `GeminiProvider` — Google Gemini (API key in `x-goog-api-key` header, not URL)

**Streaming:** All three providers support streaming via `AsyncGenerator<LLMStreamEvent>`, enabling token-by-token output for real-time UIs and progressive rendering.

### Bridge Functions

```ts
// Convert assembled context to LLM messages
const messages = assembledToMessages(assembled, "What should I build?");

// Separate system message for Anthropic/Gemini
const { system, turns } = splitSystemMessage(messages);
```

### Native sessions

Agent runtimes (Claude Code, Codex) run as persistent native sessions from `@inixiative/agent-session`, created per thread by a `SessionAdapter` (`packages/foundry/src/providers/session-adapter.ts`) and driven by `SessionBackedProvider`. Context reaches them as the executor's prompt, never through files or vendor hooks; tool calls are decided by the thread's tool gate (`packages/foundry/src/turns/tool-gate.ts`).

---

## 3. Adapters (`src/adapters/`)

Memory backends implementing `ContextSource` and `HydrationAdapter`.

| Adapter | Dependencies | Storage |
|---------|-------------|---------|
| `FileMemory` | None (built-in) | JSON files on disk |
| `SqliteMemory` | None (Bun built-in) | SQLite database |
| `MarkdownDocs` | None | Markdown file parsing |
| `HttpMemory` | None | Remote HTTP API |
| `PostgresMemory` | prisma (peer dep) | PostgreSQL + pgvector |

Each adapter provides:
- `.asSource(id)` — returns a `ContextSource` for use in layers
- `.asAdapter()` — returns a `HydrationAdapter` for ref-based hydration
- `.signalWriter()` — returns a handler for auto-persisting signals

---

## 4. Eval (`src/eval/`)

> **Moved to Oracle (April 2026).** Nothing in this section is in Foundry any more: `FixtureRunner`, `DiffScorer`, `LLMScorer`, `EvalStore` and `PRFixture` live in Oracle (`src/runner.ts`, `src/scorer.ts`, `src/store.ts`, `packages/core/src/types.ts`). Foundry's own Warden eval left with the primed pool (2026-11-21) and is parked in Oracle `migration/foundry-pool-evals/`; foundry-core `packages/core/src/feedback/warden-probes.ts` keeps the probe contract and scoring. The text below is kept as it stood.

PR-based evaluation system for self-improvement.

### Concept

Every merged PR is a complete training example:
- **Ticket** = input (what was requested)
- **Base commit** = context (what the repo looked like)
- **Squash diff** = golden output (what a human produced)

### PRFixture

```ts
interface PRFixture {
  id: string;
  pr: { owner, repo, number, title, url, mergedAt, mergeCommitSha };
  ticket: { number, title, body, labels, url } | null;
  baseSha: string;
  goldenDiff: string;
  files: PRFileChange[];
  meta: { filesChanged, additions, deletions, labels, complexity };
}
```

### Scorers

**DiffScorer** — heuristic, no LLM required:
- File overlap (did the agent touch the right files?)
- Volume match (additions/deletions ratio)
- Craft signals (debug artifacts, TODO/FIXME, hardcoded values)

**LLMScorer** — LLM-as-judge:
- Sends golden diff + agent output to LLM
- Returns structured rubric scores via JSON parsing

### Five Rubrics (0-100 each)

| Rubric | Measures |
|--------|----------|
| Completion | Did the agent address the full ticket? |
| Correctness | Does the output match the golden diff structurally? |
| Craft | Code quality, pattern adherence, naming |
| Efficiency | Quality ÷ tokens (same output, fewer tokens = higher) |
| Precision | Minimal diff, no drive-by refactors, no scope creep |

### FixtureRunner

```ts
const runner = new FixtureRunner({ provider, stack, scorer });
const result = await runner.run(fixture);        // single
const batch = await runner.runBatch(fixtures);    // batch with summary
const comparison = await runner.compare(fixtures, altStack);  // A/B test
```

### EvalStore (Persistence)

```ts
const store = new EvalStore(".foundry/eval");
const batchId = await store.save(batchResult, "baseline", "abc123");

// Regression tracking
const report = await store.compare(baselineId, candidateId);
// → { verdict: "improved", delta: { composite: +5 }, improved: [...], regressed: [...] }

// Trend analysis
const trends = await store.trends();
// → [{ rubric: "composite", direction: "improving", slope: 2.3, points: [...] }]

// Gap aggregation across batches
const gaps = await store.aggregateGaps();
const suggestions = await store.aggregateSuggestions();
```

---

## 5. Viewer (`src/viewer/`)

### Architecture

Preact + HTM + Signals UI (~5KB runtime, no build step).

### Thread workspace

Threads, Board, Watchtower, Scheduled, Settings and Analytics share the top row. The left heading switches between Attention, Open threads, Projects and Status. Browsing another project keeps the current conversation open. New thread starts with the project in view and asks where to create it.

The thread header shows the project, branch, status, sharing and warnings. The down chevron reveals participants and run controls. The tabs select what you read. **To** selects where the draft goes. Sending to `/btw` remains unavailable.

On the right, Graph opens a wide view with a route to the work loop. Plan shows a checklist and requests awaiting an answer. Context lists recorded additions by turn, with reference material and usage under a disclosure. Participants shows access. All panels opens the other tools and lets you pin them. Each side has a width chevron and a separate collapse control.

### Hotkeys

Focus lives in the message box (Aron 2026-11-02): when a view with a message box is showing, typing
goes to it, and clicking anything that isn't a place to type (a row, tab, card, panel, button)
leaves focus there (`composer-focus.js`). A place to type (Search, a settings field, a rename box,
an answer's note) or an open dialog holds focus while in use, then hands it back. So app commands
are ⌥ chords; their plain forms act only where no message box is shown. Hold ⌥ to see them.

| Key | Action |
|-----|--------|
| `⌥T` `⌥B` `⌥H` `⌥D` | Threads · Board · Watchtower · Scheduled |
| `⌥1` (or `⌘`) · `⌥G` | Thread · Graph (Back to thread returns to the conversation) |
| `⌥2`–`⌥0` (or `⌘`) | Right panel: Plan · Loop · Work · Context · Participants · Permissions · Heralds · Reminders · Feedback (the open tab's key folds it; Artifacts has no key) |
| `⌥[` `⌥⇧[` · `⌥]` `⌥⇧]` | Left list smaller · larger · right panel smaller · larger |
| `⌥↑` `⌥↓` | Step through the turn view |
| `⌥↵` `⌥⌫` · `⌥←` `⌥→` | Approve · reject the waiting card · previous · next card |
| `⌥,` `⌥.` | Left list · Attention · Open threads · Projects · Status |
| `⌥F` `⌥V` · `⌥⇧F` | Attach · voice · Search everything |
| `⌥/` `⌥N` · `⌥K` `⌘K` | Actions for this thread · new thread · command palette |
| `⌥?` | Help |
| `Esc` | Close what is open; you stay in the message box |

### Settings Panel

Full configuration UI with five tabs:

- **Agents** — prompt, provider, model, temperature, maxTokens
- **Layers** — prompt, staleness, maxTokens, source IDs
- **Providers** — enabled/disabled, base URL, model catalog with tier badges
- **Sources** — type, URI, enabled
- **Defaults** — global provider, model, temperature, maxTokens

**AI Assist:** Each section has an "AI Analyze" button. Each prompt editor has "AI improve." Suggestions appear as purple cards with one-click Apply.

### Analytics Tab

First-class cost tracking and usage analytics panel:

- **Stat cards** — total cost, total tokens, average cost per call, active providers
- **Budget gauge** — visual budget utilization with warning thresholds
- **Ranked models** — models sorted by cost/usage with per-model breakdowns
- **Ranked agents** — agents sorted by cost/usage with per-agent breakdowns
- **Thread costs** — cost attribution per thread
- **Call log** — full history of LLM calls with cost, tokens, latency, provider, model

### Server API

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/traces` | GET | Paginated trace summaries |
| `/api/traces/:id` | GET | Full trace with span tree |
| `/api/interventions` | GET | Intervention history |
| `/api/threads/:threadId/interventions` | POST | Submit a correction on that thread's signal bus |
| `/api/threads` | GET | Thread state, agents, layers |
| `/api/events` | GET | Event stream (filterable) |
| `/api/actions` | POST | Operator commands (pause, inspect, etc.) |
| `/api/settings` | GET/PUT | Full config read/write; GET and writes return `X-Config-Revision`, and a write sending it back is rejected with 409 if stale |
| `/api/settings/:section` | PATCH | Partial config update |
| `/api/settings/:section/:id` | DELETE | Remove config item |
| `/api/assist` | POST | AI config analysis |
| `/api/assist/prompt` | POST | AI prompt improvement |
| `/api/assist/agent-config` | POST | AI model suggestion |
| `/api/analytics` | GET | Aggregated cost/usage analytics |
| `/api/analytics/calls` | GET | Paginated LLM call log |
| `/api/analytics/budget` | GET | Budget status and utilization |
| `/api/machine/processes` | GET | Status → Processes: the daemon's process tree, each process named, with memory, CPU and age (read-only; nothing here stops a process) |
| `/api/messages/send` | POST | Accept a turn (202); its output arrives on `thread:<id>` |
| `/ws` | WebSocket | Data streams, scoped per panel (below) |

### Data streams (`/ws`)

A client opens only the streams it shows: `{ action: 'open', stream }` → `{ type: 'opened' }`, a
`{ category: 'data', action: 'snapshot', seq }`, then `append` frames (`seq` + 1 each) until
`{ action: 'close' }` or the socket closes. The seq is for gap detection only, numbered per
connection and stream (a result addressed to one tab must not leave a gap for the others); there is
no replay. The client ignores an append at or below its last seq and re-opens for a fresh snapshot
on a gap. A frame Bun drops (`ws.send` returns 0) closes the connection (`1013`), and after a
reconnect the client re-opens its streams and gets fresh snapshots. The upgrade is authorized like HTTP (a loopback host, or forwarded by a paired Kingdom); each
open re-checks the paired Kingdoms, and losing authorization from every paired Kingdom closes every socket.

| Stream | Snapshot | Appends |
|--------|----------|---------|
| `thread:<id>` | live turns (bounded) | turn state, text deltas, activity rows, journal/learning notices; the full result to the sending connection only |
| `threads`, `threads:<projectId>` | thread list for the scope | changed or removed threads |
| `prompts` | pending prompts | new and settled prompts |
| `events`, `events:<threadId>` | recent events (runtime-wide or the thread's) | new events (runtime errors always) |
| `flow:<threadId>` | the thread's recent turns as recorded flows (phase rows, sealed plan, spans, delivery, task lists), learning history, committed revisions, live review status; bounded, provider payloads reduced to counts | a changed turn, new learning outcomes, changed knowledge or review status; re-read at most every 250 ms after a journal notice or thread signal (an unreadable turn is retried, then sent as `unreadable`; quarantined learning is withheld with its reason) |

The viewer's graph panel (right rail → Graph, or `⌥G`) holds `flow:<threadId>` only while a flow
view is on screen: the thread graph (subagent threads under their parent), one turn's loop
(input → domain assessment → sealed plan → delivered layers → executor → guards → delivery
→ writeback), and the learning loop per domain across turns. Builders live in `packages/foundry/src/viewer/ui/flow-graph.js`;
task-list sources (the executor's `TodoWrite` / `update_plan` input) in `packages/foundry/src/viewer/turn-flow.ts`.

### ActionHandler

Operator commands executed via `/api/actions`:
- `thread:pause` / `thread:resume` / `thread:archive`
- `thread:inspect` — returns full thread state
- `layer:warm` / `layer:invalidate`
- `agent:dispatch` — manually trigger an agent
- `system:snapshot` — full system state dump

---

## 6. Database Schema (`prisma/schema.prisma`)

PostgreSQL with pgvector extension.

| Model | Purpose |
|-------|---------|
| `Entry` | Knowledge units (conventions, corrections, ADRs) with vector embeddings, the `postgres` memory tool's store |

The schema holds `Entry` only: the Postgres mirror of turns (`Trace`, `Span`, `Signal`, `Intervention`, `ThreadState`, `Message`) was dropped (#209). The local journal (`.foundry/sessions.sqlite`) is the record of every turn.

---

## 7. Project Stats

| Metric | Value |
|--------|-------|
| Production code | ~16,300 lines (69 source files) |
| Test code | ~8,000+ lines (29 test files) |
| Tests passing | 472+ |
| Agent primitives | 25+ |
| Lifecycle hooks | 16 hook points |
| Memory adapters | 5 |
| LLM providers | 3 |
| Runtime adapters | 3 |
| Eval rubrics | 5 |
| UI components | 13 |
| Circular dependencies | 0 |
| External runtime deps | 2 (hono, prisma) |

---

## 8. Running

```bash
# Install
bun install

# Tests
bun test tests/*.test.ts          # Unit tests (472+ tests)
bun test tests/db/                 # Database integration tests

# Viewer
bun run src/viewer/server.ts       # Open http://localhost:4500

# Typecheck
bun run --bun tsc --noEmit

# Database
docker compose up -d               # Start PostgreSQL
bun run db:push                    # Push schema
```
