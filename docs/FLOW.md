# Foundry Harness — Data Flow & Request Lifecycle

> Northstar document. This is how data and requests move through the Foundry harness.
> Every design decision traces back to two constraints: **token budget** and **latency**.
> Every architectural choice answers one question: **how does the system get smarter after each interaction?**
>
> **How it is built today (2026-12-21).** This document mixes the design with what exists; [What exists vs what needs building](#what-exists-vs-what-needs-building) is the ledger. In short: the Artificer is a native Claude Code or Codex session run through agent-session. Standing context reaches it through the system prompt (`--append-system-prompt-file`) plus per-turn deltas (`packages/foundry/src/providers/session-delivery.ts`; see [Delivery](#delivery-what-a-native-session-receives-each-turn)). Foundry observes tool calls on the native event stream, not through Claude Code hooks, and its structural tool gate (`packages/foundry/src/turns/tool-gate.ts`) answers the CLI's permission requests. Wardens are a chorus, and they run only on the project's hosted Chorus, reached through Kingdom (R-2026-12-21-06): at each trigger point Foundry makes one `chorus.*` call, their advice is appended to the user's message ("The <domain> Warden chimed in:"), a call that is not answered in its deadline is recorded and the turn goes on, and only structural rules deny. There is no `.foundry-context.md`, no PostToolUse hook, and no MCP push. The Herald is not wired: the Herald class moved to the private chorus repo, packages/heralds/reference/ (2026-11-18, R-2026-11-18-27), and was deleted there on 2026-12-21; the `chorus.heralds` settings, `ask_herald` and the heralds skill stay as placeholders.

---

## Why This Exists

Every time an AI agent starts a task, it re-learns what you already taught it. Your conventions, your architecture decisions, your taste — none of it persists reliably. You correct the same mistake on Tuesday that you corrected on Monday.

This is the **re-alignment tax**: the continuous cost of steering AI agents back to what "good" means in your specific context. The tax scales with team size, codebase complexity, and agent autonomy. Today, teams pay it through hand-maintained CLAUDE.md files, scattered system prompts, and vibes.

Three layers exist in AI-assisted work:
- **Model** — frozen weights. You can't change them. Gains are plateauing.
- **Harness** — the tool that wields the model. General-purpose. Doesn't know your org.
- **Corpus** — the context that shapes output. This is the only layer where teams have direct control AND where improvements compound.

Foundry treats corpus as the parameters to optimize. The mechanism is signal infrastructure: **capture** every interaction, **classify** it (correction, convention, taste, ADR, security), **route** it to durable forms, **verify** the change improves output, **prevent regression**. One interaction produces many downstream artifacts — a correction becomes a memory entry, a convention proposal, a guard pattern, a fixture candidate. The system gets smarter after every interaction, not just when someone edits a config.

The goal is not more autonomy. It's **horizon alignment** — making the agent's output converge toward the project's standards, conventions, and accumulated taste. Autonomy without alignment is just faster drift.

---

## The Core Model

Foundry is a nervous system wrapped around an **Artificer** — a native Claude Code (or, as a setting, Codex) session running as the executor under the harness.

Claude Code does what it's already good at — tool use, file access, codebase reasoning. Foundry adds what it doesn't have: persistent memory, project conventions, multi-thread awareness, correctness checking, and an observation loop that makes everything smarter over time.

### The four roles in the flow

The harness has four roles, defined by *where they show up* in the message lifecycle. Each role can be one agent or many — that's an implementation decision, not an architecture one.

```
MESSAGE ARRIVES (user or system)
       │
       ▼
┌─ 1. DOMAIN ADVISING ─────────────────────────────────────────────┐
│                                                                    │
│  One call to the project's hosted Chorus: each Warden checks the   │
│  message against its region and points at what already exists.     │
│                                                                    │
│  → merged into the turn (system prompt + per-turn delta)           │
└────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─ 2. EXECUTION ───────────────────────────────────────────────────┐
│                                                                    │
│  The real agent does the real work. Full tool access, real          │
│  codebase reasoning. This is the expensive model.                  │
│                                                                    │
│  If it discovers a gap mid-work → pulls context from Foundry       │
│  via the MCP bridge (on demand).                                   │
└────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─ 3. CORRECTNESS CHECKING ────────────────────────────────────────┐
│                                                                    │
│  When the turn's tool activity ends, the chorus guards it once,    │
│  over every write, edit and command of the turn, in order.         │
│  A turn of reads and searches only is not guarded.                 │
│                                                                    │
│  Findings → signals for reconciliation; the session sees them on   │
│  a later turn at best (no push path is built).                     │
└────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─ 4. SIGNAL RECONCILIATION & SYSTEM LEARNING ─────────────────────┐
│                                                                    │
│  Consume ALL signals from every role. Classify by type             │
│  (correction, convention, taste, ADR, security). Reconcile         │
│  into the thread-state layer (one coherent view, one writer).      │
│                                                                    │
│  Post-execution: memory entries, convention proposals → feeds      │
│  the corpus pipeline.                                              │
│                                                                    │
│  Every execution is a training step. This is the gradient.         │
└────────────────────────────────────────────────────────────────────┘
```

### Roles → agents (current naming)

These are the agents we've named so far. Each implements one or more roles. The roles are the architecture; the agents are one way to fill them.

| Role | Agent(s) | Notes |
|------|----------|-------|
| **Domain advising** | Wardens (formerly called Domain Librarians): a project's region Wardens, one per concept region, on its hosted Chorus. Foundry holds none | Each holds its region's knowledge. Advise mode: "does this moment touch something in my region, and where is it written?" |
| **Domain advising** (cross-thread) | Herald | Design: watch all threads, detect convergence, divergence, resource conflicts. **Not wired**: the Herald class moved to the private chorus repo, packages/heralds/reference/ (2026-11-18, R-2026-11-18-27), and was deleted there on 2026-12-21; the `chorus.heralds` settings, `ask_herald` and the heralds skill stay as placeholders. |
| **Execution** | Artificer (the native Claude Code or Codex session running under the harness) | The real work. Full tool access, capable model. |
| **Correctness checking** | Wardens (guard mode) | Same agents as advising, different mode. Guard mode, once per turn: "did what the agent did this turn violate anything in my domain?" |
| **Signal reconciliation** | Librarian (singular — distinct from the plural Wardens) | Sole writer to thread-state. Classifies signals, reconciles, feeds writeback. |

A role can compose many subagents — the Librarian might delegate security checking to three specialized subagents. The flow doesn't change. What matters is that after a tool call, *something* checks conventions, *something* checks security, and the results flow into *one* reconciliation point.

### Wardens — the shared pattern

A Warden holds one concept region of a project: the catalog of what exists there and where it is written. It advises when asked and guards when a turn acted; both answers are a pointer or `NO_COMMENT`. What a Warden is, the regions, the charter, the layers that classify and the models they run on are the hosted Chorus's (chorus repo), never Foundry's: Foundry asks and delivers. Domain ids are learned only from answers. When a project has Wardens, and how to turn them on: [usage-and-context.md](usage-and-context.md#chorus-projectsidchorus).

### When a Warden weighs in: trigger points and NO_COMMENT

**Wardens point; the main thread decides** (Aron, 2026-10-17: "All they're trying to do is point… The wardens do not make any sort of decision"). An answer is `NO_COMMENT` or a pointer in one of four shapes, at most three names, which `parseWardenPointer` (`packages/foundry/src/agents/warden-pointer.ts`) reads for the journal and the viewer:

- **ranked**: `Look over here: <name> (<where>) — <why it is the likely one>`, then up to two `Less likely: <name> (<where>) — <what tells it apart>`;
- **all of these**: `All of these: Each applies; read every one.`, then two or three names, when the moment touches several systems at once;
- **choose one**: `Choose one: Related systems; pick the one whose job matches.`, then two or three close siblings;
- **class**: `Look over here: <the class> (<where>)`.

**The reception charter** (`CHORUS_RECEPTION`) is the main thread's counterpart, fixed in Foundry: a thread a Chorus has served holds it once as the standing layer `chorus-reception` (`chorus.reception: false` leaves it out, e.g. for an Oracle baseline; a thread no Chorus served never gets it, and one that did keeps it while its Chorus is briefly away, so a session's standing context does not flap). It says a chime is a pointer to verify, not advice; follow a ranked pointer's top first; read every member of an all-of set; pick from a choose-one set and say which and why in the plan; set a wrong chime aside in one line; silence is not evidence that nothing exists. It also carries the acknowledgement rule (Aron, 2026-10-17): a pointer at a system the instruction, ticket or spec contradicts needs the instruction to name that system and say to replace or bypass it; otherwise the main thread asks one short question naming it and its doc section before building ("This doesn't match what we have (X, doc §); confirm?"); when acknowledged, it proceeds and uses the system as the comparison, stating the material difference in its plan. The chime text itself stays a pointer. The inixiative org states the same rule in `~/code/inixiative/CLAUDE.md`, which the ladder's `org` node composes. Whether the main thread follows it is measured by Oracle's replays (the Reception and Early conflict detection gauges), not here.

**Trigger points.** The chorus is asked at a named trigger point, with one operation per trigger so each is its own grant and meter (R-2026-11-18-20). One moment is one call to the whole chorus, whatever its size: there is no routing and no pre-filter in Foundry, and `NO_COMMENT` is the cheap default. `packages/foundry/src/agents/chorus-moment.ts` builds the call and reads the answer; `packages/foundry/src/agents/warden-triggers.ts` names the points.

| Trigger point | Operation | When |
|---|---|---|
| `user-message` | `chorus.advise` | every user message |
| `consumed` | `chorus.consumed` | the main thread takes in a work item (`chorus.consumed` in settings, off by default) |
| `check-in` | `chorus.checkIn` | an agent or a native subagent asks with `foundry_check_in`, never on a timer |
| `agent-action` | `chorus.guard` | once per turn, when the turn's tool activity ends, over its writes, edits and commands in order |
| `subagent-spawn` | `chorus.brief` | the agent hands a task to a subagent |
| `milestone` | `chorus.milestone` | a call that lands work (open or merge a pull request, publish, mark the thread done, change a standing rule file) |
| `hand-back` | `chorus.handBack` | the message a turn that did work handed back |

**A call that brings nothing back is recorded once, on the call** (`UnansweredChorusCall`), never as a row per Warden: `not-sent` (refused, with Chorus's or Kingdom's code; no Signet; unreachable), `timeout`, or `error` (an answer off the contract). The turn goes on. Each operation's deadline is the contract's (`chorusOperationTimeoutMs`); Foundry adds none of its own.

#### Catching up

Aron: "wardens should try and inject in the delta of messages after their last injection". A Warden that did not answer a user message (the call went unanswered, or its host held no session for it, timed out or failed) is asked on what it missed with the next one. Each Warden Foundry has heard from has a cursor, the last user message it answered with a chime or `NO_COMMENT`, and one more cursor is the chorus's as a whole, for Wardens not heard from yet (`WardenCatchUp`, `packages/foundry/src/agents/warden-catch-up.ts`). The next `chorus.advise` carries the messages since as `earlier`, oldest first. When every known Warden missed the same messages it stays one call to the whole chorus. When they differ, the whole-chorus call carries the longer of the largest group's messages and the chorus's own, so the roster as it is now is always asked and a region added to it is heard, and each smaller group is one more call naming its Wardens, whose answers are read from that call. At most five messages with the current one and about 4k tokens of them (`CATCH_UP_MAX_MESSAGES`, `CATCH_UP_MAX_CHARS`); older misses are one count. An answer moves its Warden's cursor only when its call carried every message since that cursor, so a call sent with less (a Retry of one Warden on its message alone, a whole-chorus call built for other Wardens) never skips a message: the Warden is caught up with the next one. A Retry does not read again a Warden that has answered that message since, and one Retry of a message with several unanswered calls reads each Warden once: a Warden another of those calls names is read from that call, never from the whole chorus's too. A Retry of a turn waits for the one before it to settle (`busy`), so it is planned from every answer that one journals. A Warden that catches up is not shown as degraded; a Warden an answer no longer lists has left the roster and is forgotten. The cursors are rebuilt from the thread's journalled advice rows on restore. Only `user-message` catches up.

**One guard per turn** (Aron, 2026-10-15). Tool calls are journalled as they happen; the guard is not asked per call. The runtime holds the turn's guardable calls (`GUARDED_TOOLS`: writes, edits and shell commands; reads never enter the moment) on the live dispatch and, when the executor's dispatch returns, makes one `chorus.guard` call over them (`postAction`), not awaited: the chorus never holds the hand-back, and its outcome reconciles the turn's pending guard entry. One `guard-request` row and one `guard-outcome` row, holding every Warden's check, wrap the turn (`wraps: turn:<id>`, `activity.calls` in order). `guard: "per-call"` in settings restores a guard per tool call. An observed subagent's turn is guarded the same way when its turn ends (`subagent_turn`), on the subagent's node (Aron, 2026-11-02: subagents call the Wardens). A turn the Claude CLI starts itself (`claude-wake`: a background task or monitor waking the session) is a live turn too (`TurnService.observeNativeTurn`, `packages/foundry/src/turns/native-turns.ts`): its calls are held on it and guarded once when it ends, after every call it made (native signals are emitted in order per thread), and it is handed back like any turn when it completed; one that failed or whose session ended is guarded and not handed back. A call with no live dispatch to belong to is guarded on its own, visibly uncorrelated.

**The handoff brief.** Every turn that would get injection calls the Wardens, subagents included (Aron, 2026-11-02). A native subagent's turn starts from the text its parent writes into one tool call: the `Agent` (or `Task`) call that spawns it, or a `SendMessage` that hands it more work (`packages/foundry/src/turns/handoff-brief.ts`, `HANDOFF_TOOLS`). On Claude that call is briefed before it runs: the thread's tool gate is wrapped by `withChorusAtCall`, which, at the `pre-use` stage of a call the structural rules allow, asks `ThreadRuntime.briefHandoff`. That makes one `chorus.brief` call over the task text (`FlowOrchestrator.brief`, `handoffText`), journals an `advice` row on the parent with `trigger: subagent-spawn` wrapping `handoff-call:<tool call id>` (`handoff.before: true`), and returns the text with the check-in note, the reception charter and "The <domain> Warden chimed in on the handoff to <description>:" chimes appended (`withAfterMessageNotes`, as a main thread's message carries them). The gate answers with `updatedInput`, so the subagent reads them; the session's own permission mode still decides whether the call runs. Nothing is queued for the parent, and the subagent's `task_started` for that call is not briefed again. A brief past `CHORUS_AT_CALL_DEADLINE_MS` (3 minutes) lets the call run with the check-in note only, and what it says rides the parent's next turn. A `SendMessage` is a subagent's turn only when its `to` names one of the thread's own subagents (its Agent `name` or task id, matched as Claude normalises them); the resumed subagent's `task_started` is then not briefed again. A withdrawn call (an interrupt) stops waiting and its brief rides the parent's next turn. A call a subagent makes is journalled on that subagent's node. Codex and Muse have no pre-use stage: their subagents are briefed at `task_started` (`packages/foundry/src/turns/subagents.ts`, `onSpawn` → `subagent_spawn`), and the brief rides the parent's next user message, not the subagent's context. Open: a message steered into a running turn (CORE-001, `TurnService.steerQueued`) reaches the agent without a Warden call.

**Milestones and the hand-back** (Aron, 2026-11-16). Why: the #261 retrospective found the rules were in context all along and skipped at the very step they govern (a merge without the audit, a publish without the check). Asking only at the user's message points too early, so the chorus is also asked where those steps happen. A **milestone** (the trigger, not the plan's milestone markers) is a call that lands work: `milestoneOf` (`packages/foundry/src/turns/milestones.ts`) recognises a shell command that opens or merges a pull request (`gh pr create`, `gh pr merge`, global flags such as `-R` allowed), publishes (`npm`/`bun`/`pnpm`/`yarn publish`, `changeset publish`, `train --lane`), a `set_status` of `done`, and a write or edit to a standing rule file (`docs/rules/**/*.md`, `CLAUDE.md`, `AGENTS.md` and their `.local.md`). A shell line is split into its commands and read with quoted text and heredoc bodies removed, so a commit message or an `echo` that names a command is not one; `--help` and `--dry-run` are not milestones; a chain that opens and merges is a merge. On Claude a milestone is asked at the call's `pre-use`, through the same `withChorusAtCall` wrapper as the handoff brief (`ThreadRuntime.adviseMilestone`), and what Wardens say is returned as the gate decision's `context`, which agent-session (0.15) sends as the hook's `additionalContext`: the model reads it beside the call, and the call itself is unchanged and never blocked. The `advice` row wraps `milestone-call:<tool call id>` (`milestone.before: true`). Past `CHORUS_AT_CALL_DEADLINE_MS`, or when the call is withdrawn, the call runs without it and the advice rides the next turn; either way the call's observation is not asked again. Codex and Muse have no pre-use stage: there the milestone is asked when the call is observed, worded as done ("has just merged a pull request"), and rides the next turn; a call that failed or was refused (`ok: false`) is not asked. A subagent's milestone is asked too, journalled on its node. Not detected yet: a Codex file edit (agent-session does not project Codex `fileChange` items, so the guard misses them as well; TRACKING.md) and a rule file written by a shell command. The **hand-back** is asked once when a wrapped thread with Wardens ends a turn that did work (a write, an edit, a command), over the message it handed back (clipped), not awaited; a turn that only talked or read is not asked, since its milestones were asked at the call. The row wraps `hand-back:<turn id>` and what is said rides the next turn as "on your last hand-back" notes. There is no automatic extra pass before the person sees it.

**The `consumed` trigger** (Aron, 2026-10-17). When the main thread reads a ticket or spec file, or fetches a Linear issue or document or a Notion page, the item is a moment: `workItemOf` (`packages/foundry/src/agents/work-items.ts`) matches the call against the project's `chorus.consumed` (`tools`, globs on the tool name, case-insensitive; `paths`, globs on a read file's project-relative path, prose files only by default; `maxChars`, default 12,000, the item clipped with a marker), and `FlowOrchestrator.consume` asks the chorus once (`chorus.consumed`). A file's text is the file on disk (an observation's output may be a bounded summary); it is asked once per path and content, so chunked reads of one file are one item. A fetch's text is the call's output, asked once per tool and id. The decision is journalled as an `advice` row with `trigger: consumed` wrapping `<tool>:<path or id>` (silence included), and what Wardens said rides with the next turn as "The <domain> Warden chimed in on the work item <name>:" notes. Subagents' reads are not asked: their notes would reach the parent, never the subagent doing the work. A Codex main thread reads files through shell commands, so its file work items don't fire; fetches do. Settings changes reach new threads. **What it adds, plainly:** no push path reaches a running turn, so a ticket read and built in the same turn gets its pointer when the turn ends, the same moment the per-turn guard fires over the writes. The trigger adds a new moment for turns that take a work item in without writing: plan-first turns, turns that end in a question, read-only turns. A ticket pasted into the message is covered by `user-message`. An in-turn path (the `foundry` MCP pull channel is the natural base) is deferred.

Next trigger points, each its own operation: `agent-question` (answer on the user's behalf when confident and backed by a recorded ruling), and a `hand-back` pass that holds the final message before it lands (one extra pass at most; today's `hand-back` only rides the next turn).

**NO_COMMENT is the expected answer.** It adds nothing to the thread: no note, no "Domain decisions" line, nothing in the shared thread state. It is still journalled as the Warden's decision (`no-comment`), so the silence rate is measurable.

**A degraded chorus is shown, and can be asked again** (FEAT-008, Aron 2026-11-01: "timeout is fine, alert a degraded state in the thread w/ retry cta's in the thread"). Each `advice` and `guard-outcome` row records `degraded` (every Warden an answered call reported kept quiet: timed out, failed, or not sent) and `unanswered` (the calls that brought nothing back); `packages/foundry/src/agents/chorus-degraded.ts`. The thread shows it in one place, the strip above the composer, for the newest degraded turn while it is open: how many Wardens went unheard, or "the Wardens were not heard: <reason>" for an unanswered call, with Retry and Dismiss; the turn's inspection lists every Warden asked. Retry asks an unanswered call again exactly as it was sent, and a degraded Warden again on the row's recorded `moment` (a guard: its recorded calls, rebuilt from the journal), journalled as a row with `retryOf`; what they say rides with the next turn as "chimed in on your earlier message (asked again)", like a handoff brief. Silence is unchanged: nothing reaches a running turn. Retry needs the thread live, a hosted Chorus serving the project (with none, nothing is asked and the notice stays open) and the raw rows (they age out with `journal.rawMiddlewareDays`).

### Why correctness checking matters more as sessions grow

As context fills, agents become more random — instruction-following decays, earlier context gets diluted, the model starts drifting from conventions it was following at message 5. Wardens don't degrade with session length because each call compares the moment against its region's knowledge, which is stable and compact regardless of how large the session context has grown.

The guards are the mechanism that keeps the session aligned as context pressure mounts. This is the "horizon alignment over autonomy" principle in practice — not making the agent more autonomous, but keeping it aligned with project standards even as its context degrades.

When debugging:
- A wrong pointer, or a missed one? → **the region** on its Chorus (Oracle works on regions that underperform)
- No pointers at all? → the project's chorus status and the strip's reason
- Incoherent thread state? → **Reconciliation** (bad signal merge)
- Duplicate work across threads? → **Cross-thread awareness** (didn't detect convergence)

---

## Design Principles

1. **Don't reinvent Claude Code.** It already has tool use, file discovery, and codebase reasoning. Wrap it, don't replace it.
2. **Middleware = LLM-backed decision slices.** Each middleware consumes a warm cache + the message and produces a decision. That's an LLM call, not a boolean check. The warm cache is the *input* to the call, not a substitute for it.
3. **Cheap models for decisions, capable models for work.** Domain advising and correctness checking run on the hosted Chorus's cheap models. The executor session uses whatever the native CLI is running (Opus 5.5 or Fable 5.2 for heavy work).
4. **Pull over push.** Don't frontload every possible context. Inject what the middleware predicts is needed, let the session pull the rest via MCP.
5. **Trigger points, not blanket evaluation.** The chorus is asked at each trigger point, and `NO_COMMENT` is the expected answer; guards run once per turn, only when the turn wrote, edited or ran a command.
6. **Backpropagation is the whole point.** Every execution updates caches, memory, and maps. The system improves after every interaction, not just when someone edits a config.
7. **Grep is always available.** When a summary says "this might be relevant" but isn't sure, programmatic search resolves it without an LLM call.

---

## Model Routing

| Flow role | Model Tier | Examples | Why |
|-----------|-----------|----------|-----|
| Domain advising | Chorus's | The hosted Chorus chooses its layers' models | Small context, structured output |
| Execution | Capable | Whatever the native CLI runs (Opus 5.6, Fable 5.2) | The real work |
| On-demand context (MCP) | None | Programmatic; `foundry_conventions` and `foundry_check_in` ask the hosted Chorus | Cache lookup + formatting |
| Correctness checking | Chorus's | The hosted Chorus chooses its layers' models | Narrow slice, yes/no + pointer |
| Signal reconciliation | None | Programmatic | Reducer logic |

---

## Guards and thread state

### Guard tiers

One `chorus.guard` call at most per turn, over the turn's whole tool activity. What reaches it is `GUARDED_TOOLS` (`packages/foundry/src/agents/warden-triggers.ts`): file writes and edits (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `file_write`) and shell commands (`Bash`, `bash`). So a turn that wrote, edited or ran a command is guarded once by the whole chorus, over those calls in order, and a turn of reads and searches only is not guarded.

### The thread-state layer makes this work

Every middleware predicate needs what the thread already knows — what's in context, recent activity, active flags. If each middleware reconstructed this from dispatch logs, every turn would pay for it.

The solution: one of the warm caches IS the thread summary. A thread-state layer (~200-500 tokens, always warm) that the writeback loop keeps current:

```
Thread State Layer:
{
  "recentActivity": ["edited auth/middleware.ts", "read auth/service.ts"],
  "inContext": ["auth-conventions", "security-patterns"],
  "flags": ["security-concern-active"]
}
```

Every predicate becomes a cache read:
- **"Need thread awareness?"** → check `recentActivity` for cross-module patterns

No LLM calls, no dispatch log scanning. The awareness layer IS the state. This is why awareness layers must be first-class primitives — they're not a dashboard feature, they're the mechanism that keeps every predicate a cache read.

### One writer, many readers

Multiple Wardens and guards (and, once wired, the Herald) run in parallel — all producing signals. But only **one entity writes the thread-state layer**: the Librarian.

```
Parallel agents (readers + signal emitters):
  Warden (region auth) ──→ "pointed at the session middleware"
  Warden (region locks) ─→ NO_COMMENT
  Warden (region ui) ────→ "cross-module edit detected"
  Herald (not wired) ──→ "thread B editing same file"
  Tool observation ─────→ "edited auth/middleware.ts"
           │
           ▼
Librarian (sole writer):
  Consumes all signals → reconciles into one coherent state
  Writes → thread-state layer
```

Why sole writer matters:
- **Coherence** — the layer is always a consistent snapshot, never a race between parallel writers
- **Reconciliation** — when a Warden says "cross-module," the Librarian adds it to the one state: `{ flags: ["cross-module"] }`, not last-write-wins.
- **Predicates stay simple** — every Warden reads one coherent state

The Librarian is mostly a programmatic reducer: append-only for activity, union for flags. It only needs a Fast LLM call when signals genuinely conflict and need reconciliation — which is rare in a focused session.

### Session Store vs Thread-State Layer

These are two different data structures serving two different purposes. They are connected but not the same thing.

```
SESSION STORE (append-only event log, grows with session):
  [event] dispatched: executor on auth/middleware.ts
  [event] tool_call: file_write auth/middleware.ts
  [event] sentinel: convention guard clean
  [event] sentinel: security guard flagged SQL injection
  [event] signal: correction emitted
  [event] dispatched: executor on auth/service.ts
  ... (hundreds of events over a session)

THREAD-STATE LAYER (materialized view, always compact ~200-500 tokens):
  {
    "recentActivity": ["edited auth/middleware.ts", "read auth/service.ts"],
    "inContext": ["auth-conventions", "security-patterns"],
    "flags": ["security-concern-active"]
  }
```

| | Session Store | Thread-State Layer |
|---|---|---|
| **Pattern** | Append-only log | Materialized view |
| **Size** | Grows with session | Fixed ~200-500 tokens |
| **Writer** | Everyone appends events | Librarian only (rewrite) |
| **Readers** | Replay/restart (`Thread.fromSession()` is design only; not built) | Middleware predicates (0ms reads) |
| **Persistence** | Must survive crashes | Reconstructable from store |
| **Compaction** | Can be trimmed/archived | Always current, never compacted |

**The Librarian connects them.** It reads from the Session Store (the raw event stream) and rewrites the Thread-State Layer (the compact view). Each reconciliation is itself an event appended to the store — so the store contains the full history of how the thread-state evolved.

**The Thread-State Layer is derivable.** If you lose it, the Librarian replays the Session Store and rebuilds it. But you'd never want to — it's always warm, always current. That's the whole point.

**Thread restart = store replay (design only; `Thread.fromSession` is not built).** `Thread.fromSession(store, sessionId)` would replay the store to reconstruct warm caches, thread-state, and dispatch history. Same hydration pattern as layers, applied to the whole thread. User closes terminal, comes back tomorrow → thread resumes, not cold-starts.

---

## The Four Communication Channels

Every interaction between Foundry and the executor session flows through one of four channels:

```mermaid
flowchart LR
    subgraph FOUNDRY ["Foundry Harness"]
        CTX["Domain Advising"]
        CHK["Correctness Checking"]
        REC["Signal Reconciliation\n+ System Learning"]
        CACHES[("Warm Caches\nMemory\nDocs\nConventions\nMap")]
    end

    subgraph SESSION ["Artificer (native session)"]
        EXEC["Execution\n(real session with tools)"]
    end

    CTX -- "① PRE-MESSAGE\nsystem prompt +\nper-turn delta" --> EXEC
    EXEC -- "② MID-SESSION\nMCP tool calls\n(on-demand pull)" --> CTX
    CTX -- "② MID-SESSION\nlate advice steer" --> EXEC
    EXEC -- "③ POST-ACTION\nnative event stream\n(tool observations)" --> CHK
    CHK -- "④ FEEDBACK\nsignal bus → next turn\n(no push built)" --> EXEC
    CHK --> REC
    REC --> CACHES
    CACHES --> CTX
    CACHES --> CHK

    style FOUNDRY fill:#1a1a2e,stroke:#4a4a8a,color:#fff
    style SESSION fill:#0f3460,stroke:#e94560,color:#fff
```

| Channel | Flow roles | Direction | Mechanism | When | Latency |
|---------|-----------|-----------|-----------|------|---------|
| ① Pre-message | Domain advising | Foundry → Session | System prompt at session start (`--append-system-prompt-file`) plus changed layers and Warden notes with the user message (`packages/foundry/src/providers/session-delivery.ts`) | Before session starts or on new message | One `chorus.advise` call; the turn starts when it answers or its deadline passes |
| ② Mid-session | Check-ins and on-demand context | Session ↔ Foundry | Native steer and MCP tools | New activity or an explicit question | Asynchronous by default for automatic checks |
| ③ Post-action | Correctness checking | Session → Foundry | Tool calls observed on the native event stream; the tool gate answers permission requests before a call runs | After matching tool calls | Async capture |
| ④ Feedback | Correctness checking → execution | Foundry → Session | Signals reconciled by the Librarian; reach the session on a later turn at best. **No MCP push is built.** | When guards flag something | Next turn |

---

## Loop 1: Pre-Message — Domain Advising

When a message arrives, domain advising runs to contextualize it before the executor sees it.

```mermaid
flowchart TB
    MSG[/"Message arrives\n(user or system)"/]

    subgraph MW_LAYER ["HOSTED CHORUS (one chorus.advise call through Kingdom)"]
        direction TB
        W1["Region Warden:\nNO_COMMENT, or a pointer\n(name, where, why)"]
        W2["Region Warden (the next region):\nNO_COMMENT or a pointer"]
    end

    MERGE["Seal the plan: each chime,\nin answer order"]
    INJECT["Deliver: system prompt at start,\nchanged layers + Warden notes per turn"]
    SESSION["Artificer (native session)\nstarts / continues with context"]

    MSG --> MW_LAYER
    MW_LAYER --> MERGE
    MERGE --> INJECT
    INJECT --> SESSION

    style MW_LAYER fill:#1a1a2e,stroke:#4a4a8a,color:#fff
    style SESSION fill:#0f3460,stroke:#e94560,color:#fff
```

The call carries the user message whole, the thread's state and, for Wardens that missed some, the user messages since they last answered. Foundry waits for the answer up to the operation's deadline, then composes the plan and hydrates any layer it asks for.

### Delivery: what a native session receives each turn

**An unwrapped thread receives nothing from Foundry.** A fresh install configures one executor with no instructions and no layers or Wardens (`defaultAgents`, `packages/foundry/src/viewer/config.ts`). Such a thread keeps thread-state off its stack, so the session gets the user's message as typed: no standing part, no per-turn text (`wrapsThread`, `packages/foundry/src/agents/thread-runtime.ts`). The first configured layer or Warden wraps it from the next turn, and the parts below apply.

A wrapped thread's context has three parts, and each reaches a native session (Claude Code, Codex) differently:

| Part | Examples | Delivered |
|---|---|---|
| Stable | composed instructions (`instructions` layer), the executor's own prompt | once, in the session's base context; an edited instruction file is a new hash (below) |
| Slowly changing | memory, a document layer that changes while the thread runs | in the base context when the session starts, then as a delta whenever a layer's hash changes |
| Per turn | the decisions block (`decoration:decisions`): domains omitted by budget | with the user message, only on a turn that has one |
| Warden notes | each Warden that chimed in: `The <domain> Warden chimed in:` and its points; a NO_COMMENT adds nothing | every turn, appended to the end of the user's message (`placement: "after-message"`) |
| Thread-state | the Librarian's layer (recent activity, flags; not the ledger or timestamps) | every turn, with the per-turn text; never in the base (`perTurn`), so the system prompt stays byte-stable |

**The guarantee.** A session holds every standing part (each warm layer with its prompt, plus the executor's instructions as one `agent` part) at its current hash, and the latest version in its context is the current one. Each part is labelled `## Context: <id>`, in the system prompt and in a delta. The mechanics:

- **Session start.** On Claude the provider starts the session with every standing part as its system prompt (`--append-system-prompt`; from the next agent-session release, `--append-system-prompt-file`, a private file, so a base past Linux's 128 KiB argument limit still starts), which Claude re-sends and caches on every request. Codex has no system prompt, so its first delivered turn carries every part in its message, and so does a retry when that first send failed. The turn's report says `started`, and the delivery ledger is reset to what the session then holds.
- **Resume.** A session that resumed a native conversation may already hold older versions of some parts as messages. When that conversation is the one the thread's ledger describes (a relaunch in this process: a host launch change, a cwd move), the ledger is honored and only parts whose latest delivered version is not current are sent. A resume from another process (a daemon restart) has no such record: its first turn sends every part once, so the latest version in context is the current one.
- **Later turns.** The executor passes the ledger (`SessionDelivery.held`). The provider sends only the parts whose hash the session does not hold, each headed "current version; it replaces any earlier version", plus the per-turn text. The report lists what was `sent`, and `commitDelivery` records exactly that.
- **Compaction** (`session_compacted`) clears the ledger. What lived only in the conversation is sent again. A Claude system prompt survives compaction, so parts it holds at an unchanged hash are not re-sent. Without a system prompt, everything is sent again. A compaction while a turn runs leaves that turn's sent parts out of the ledger. The ledger is cleared even when no pre-message plan has succeeded yet, since a turn delivers without one.
- **Reset, resume, relaunch.** Any new native session process (a new thread, a daemon restart that resumes the binding, a host launch change) starts again from the current layers. It reports `started`, and the ledger follows.
- **One session per thread.** A thread that moves to another cwd (ACP `session/load`, a worktree switch) retires its session in the old cwd before one starts in the new; with unsettled work there, the move is refused and nothing is sent. Two processes never resume one conversation, and the ledger describes the one session that runs.
- **No retraction.** A layer that stops being included (a per-dispatch filter, a layer gone cold) stays in what the session already holds. In a message it lasts until compaction summarizes it; in the system prompt (the parts a Claude session started with) it lasts until the session restarts, because a system prompt survives compaction.
- **Layer change.** A changed layer (a settings edit, an edited CLAUDE.md, MEMORY.md or role file) is a new hash, and it is delivered once as a delta. Before each turn the executor re-warms every layer that went stale: a composed slot goes stale as soon as a file it read changes, any layer once its staleness window passes. A stale standing layer that has not re-warmed keeps its last content; it never drops out.

The provider (`packages/foundry/src/providers/session-delivery.ts`) decides what to send, the Librarian's ledger is the record, and the turn's `DeliveryRecord.session` and `InjectionArtifact.sessionDelivery` show what was delivered. `providerMessages` stays what the executor handed the provider. Stateless API providers still receive every warm layer on every turn.

**Measured** (`scripts/measure-warm-cache.ts`: Claude subscription, 10 turns, a 49KB composed instruction stack, a learning update before turn 5). Re-sending everything every turn (the old delivery) wrote 194k to 215k cache tokens and reached the 160k compaction threshold by turn 7. Delivering once with deltas wrote 11k to 43k tokens, most of it on the first turn, and context grew about 1k tokens a turn.

---

## Loop 2: Mid-Session Bridge (MCP)

The Artificer (native session) has an MCP server, `foundry`, that connects it back to Foundry (`packages/foundry/src/mcp/server.ts:305-650`). When the agent discovers it needs context that wasn't frontloaded, it pulls.

```mermaid
flowchart LR
    subgraph SESSION ["Artificer (native session)"]
        AGENT["Agent working..."]
        GAP["Hits knowledge gap"]
        MCP_CALL["Calls MCP tool"]
        CONTINUE["Continues with\nnew context"]
    end

    subgraph FOUNDRY ["Foundry MCP Server"]
        RESOLVE["Resolve query against\nwarm caches"]
        FAST_LLM["Fast LLM: format\nrelevant slice"]
        RESPONSE["Return context slice"]
    end

    AGENT --> GAP
    GAP --> MCP_CALL
    MCP_CALL --> RESOLVE
    RESOLVE --> FAST_LLM
    FAST_LLM --> RESPONSE
    RESPONSE --> CONTINUE

    style SESSION fill:#0f3460,stroke:#e94560,color:#fff
    style FOUNDRY fill:#1a1a2e,stroke:#4a4a8a,color:#fff
```

### MCP Tool Surface

The tools use the calling thread's project. The native bridge exposes the check-in tool only for runtimes that track admission.

```
foundry_device()
  → this session's enrolled device and bound checkout; nothing else is disclosed

foundry_check_in(moment)
  → ask for documentation pointers about a new concern in this turn

foundry_query(topic, detail?)
  → search the thread's current context layers for a topic

foundry_conventions(domain)
  → one domain's title and summary from the project's hosted Chorus
    (`chorus.conventions`, R-2026-11-19-03); says so when no Chorus serves the project

foundry_memory(query | id)
  → search the thread's retained memory records, or get one by id, with provenance

foundry_access(action: "integrations" | "describe" | "read", ...)
  → read project-authorized Kingdom integrations through their Signets
    (registered only when a Kingdom access tool is configured)

foundry_threads()
  → summaries of other live threads in the same project

foundry_signal(kind, content)
  → report an observation; disabled on the read-only native grant until signal
    writes are journaled with call provenance
```

### Check in during a turn

A project can supply a short `chorus.vocabulary` in the agent briefing. Use the project's terms before planning. Follow pointers already received. Ask a focused question when new work crosses a boundary or the assignment is drifting. For example, “The inquiry list includes flat owning parties. Where is the permission rule for these records defined?”

```mermaid
flowchart LR
    A["Agent asks foundry_check_in"] --> C["chorus.checkIn<br/>its question and its work since it last asked"]
    B["Subagent asks foundry_check_in"] --> C
    C --> W["One round with the project Wardens"]
    W --> D["Return pointers in the tool result"]
```

The agent decides when to ask; nothing asks for it on a timer. Foundry binds the question to the admitted turn. It includes the earlier ask and confirmed changes to it, current plan items and a bounded window of tool names, affected paths and selected inputs. The check-in excludes raw tool output, secret tools and the check-in call itself. The normal end-of-turn guard keeps its own evidence.

Set these keys under the project's `chorus` settings, on this machine.

| Setting | Effect |
|---|---|
| `delivery: "steer"` | Default. Start working without waiting on slow Wardens and steer new pointers into the running turn as they arrive. If steering is unavailable or refused, queue them for the next turn. |
| `delivery: "next-turn"` | Queue pointers for the next ordinary turn. |
| `delivery: "wait"` | Wait for turn-start Wardens before running. |
| `vocabulary` | Up to 4000 characters of project terms and short meanings or a reference to the project's vocabulary file. |

The Librarian remembers the last 200 distinct pointer identities in the live executor context. The identity includes the Warden, target and location, preserving ranked and sibling sets. Changed wording alone does not resend the same pointer. A queued note has no receipt. An uncertain native write is held out of repeat pushes for the turn. Explicit pulls can ask again. Compaction drops receipts and a fresh session keeps only its own. A receipt establishes delivery, never whether the agent understood or followed the pointer.

**Native subagents** drift furthest, because they see only the task their parent wrote. A delegated task gets the handoff brief, and every spawned Claude subagent of a thread with a chorus is also told how and when to check in (`SUBAGENT_CHECK_IN_NOTE`, `packages/foundry/src/agents/chorus-reception.ts`) with the project's vocabulary, whether or not a Warden spoke. Its own `foundry_check_in` asks about its own task, messages and tool activity, not its parent's (`packages/foundry/src/agents/subagent-check-ins.ts`). The thread's tool gate names the subagent behind each call, and Claude names the call in the MCP request (`_meta["claudecode/toolUseId"]`), so a background subagent can still ask after its parent's turn ended. A subagent that reaches its first file edit without having asked gets one reminder beside that call. It never waits and is never blocked.

What this does not cover:

- Codex and Muse have no pre-use stage. Their subagents get no note or reminder, and a check-in from one counts as the parent's.
- The reminder follows file-editing tools and shell commands that visibly write files (`shellWrites`, `packages/foundry/src/turns/milestones.ts`). A program that writes files on its own is not seen.
- The reminder is context for the edit that triggered it, so the model reads it with that edit's result and corrects afterwards.
- A subagent has no steer handle of its own. Work outside its task goes back to the parent.

---

## Loop 3: Post-Action — Correctness Checking

Foundry observes the Artificer's tool calls on the native event stream (agent-session's normalized events; no Claude Code hook is involved), holds the turn's guardable calls, and when the turn's tool activity ends asks the chorus once over them through `FlowOrchestrator.postAction` (`packages/foundry/src/agents/flow-orchestrator.ts`), not once per call. Separately, the structural tool gate (`packages/foundry/src/turns/tool-gate.ts`) answers the CLI's permission request before a call runs; that is the only thing that denies.

```mermaid
flowchart TB
    TOOL["Artificer makes\na tool call"]
    HOOK["Tool call observed\non the native event stream"]
    CAPTURE["Foundry captures:\ntool name, input, output,\nfiles affected, session state"]

    subgraph GUARDS ["HOSTED CHORUS (one chorus.guard call, once per turn)"]
        direction TB
        G1["Region Warden:\nfinding or NO_COMMENT"]
        G2["Region Warden (the next region):\nfinding or NO_COMMENT"]
    end

    FINDINGS{"Any findings?"}
    SIGNAL["Emit signal:\ndeferred for writeback"]
    NOTHING["No action needed"]

    TOOL --> HOOK
    HOOK --> CAPTURE
    CAPTURE --> GATE{"Turn ended: did it write,\nedit or run a command?\n(GUARDED_TOOLS)"}
    GATE -->|"yes"| GUARDS
    GATE -->|"reads only"| NOTHING
    GUARDS --> FINDINGS
    FINDINGS -->|"advisory\n(a pointer)"| SIGNAL
    FINDINGS -->|"all clear"| NOTHING

    style GUARDS fill:#2e1a1a,stroke:#8a4a4a,color:#fff
    style SIGNAL fill:#1a2e1a,stroke:#4a8a4a,color:#fff
```

### Same Wardens, two modes

There's no separate "guard" agent type. The same Wardens that advise pre-message also guard post-action.

| | Advise mode (pre-message) | Guard mode (post-action) |
|---|---|---|
| **Runs when** | At each trigger point: every user message, a subagent handoff, a consumed work item, a mid-turn check-in, a milestone, a hand-back | Once when the turn's tool activity ends, if it wrote, edited or ran a command |
| **Input** | The moment + thread state | The turn's tool activity + thread state |
| **Output** | Context to inject | Finding (or all-clear) |
| **Urgency** | Bounded by a deadline: an unanswered call is recorded and the turn proceeds | Non-blocking (async) |
| **Gating** | None: every Warden is asked | Tool call type (writes, edits, commands) |

Guard mode fires once per turn and is trigger-gated: a turn of reads and searches only is not guarded. A turn that makes 50 tool calls, 15 of them file writes, asks the chorus once, over those 15 writes in order, not 15 times (`guard: "per-call"` in settings restores a guard per call).

**Why the guard layer matters:** As a session grows and the context window fills, agents become more random. Wardens don't degrade with session length: at message 50 a Warden compares against the same region knowledge it had at message 1. The guards are the mechanism that keeps the session aligned as context pressure mounts.

When a Warden in guard mode finds something:

- **Every finding is advisory**: a Warden points and never gives a verdict.
- **All findings today** → emitted as signals to the Librarian. The session doesn't see them immediately; they feed into writeback and inform later advise-mode decisions.
- A guard never blocks a tool call. Only the structural tool rules deny (CLAUDE.md, "Wardens are a chorus").

---

## Loop 4: Writeback — Signal Reconciliation + System Learning

After the session completes (or periodically during long sessions), Foundry processes all accumulated signals and observations to improve its state. This is where the gradient gets applied to the corpus.

```mermaid
flowchart TB
    subgraph INPUTS ["Accumulated During Session"]
        direction LR
        OBS["Tool call\nobservations"]
        SIGS["Signals from\nguards & session"]
        MCP_SIGS["Signals emitted\nvia MCP"]
        RESULT["Session\nfinal output"]
    end

    subgraph WRITEBACK ["WRITEBACK PIPELINE (async, non-blocking)"]
        direction TB

        MAP_UP["Rebuild map sections\nfor changed domains\n(Fast LLM)"]
        MEM_WRITE["Write new memory entries\nfrom observations\n(programmatic + Fast LLM)"]
        CONV_PROP["Propose convention changes\nif patterns detected\n(queue for human review)"]
        PERSIST["Persist trace, messages,\nsignals to storage\n(I/O)"]
    end

    subgraph RESULT_STATE ["UPDATED STATE"]
        direction LR
        WARMER["Warmer caches\n(more accurate maps)"]
        SMARTER["Smarter memory\n(new entries reconciled)"]
        SAFER["Refined guards\n(new patterns learned)"]
        READY["Ready for next message\n(the system improved)"]
    end

    INPUTS --> WRITEBACK
    WRITEBACK --> RESULT_STATE

    style INPUTS fill:#1a1a2e,stroke:#4a4a8a,color:#fff
    style WRITEBACK fill:#1a2e1a,stroke:#4a8a4a,color:#fff
    style RESULT_STATE fill:#0f3460,stroke:#4a8a4a,color:#fff
```

### What writeback concretely updates

| What | How | Trigger |
|------|-----|---------|
| **Doc map** | If a layer's content changed (agent edited a file that's a layer source), rebuild that map section | File-change observation |
| **Memory entries** | New observations become memory entries: "auth module uses middleware pattern X" | Guards + session signals |
| **Convention proposals** | If the same correction appears 3+ times, propose it as a formal convention | Signal frequency threshold |
| **Guard caches** | New security patterns, new architecture boundaries discovered during session | Guard findings + session observations |
| **Thread summaries** | Update this thread's summary so other threads' middleware can see what happened | Session completion |

### Why writeback matters

Without writeback, every session starts from the same baseline. With writeback:
- The doc map gets more accurate (middleware makes better frontloading decisions)
- Memory accumulates (the MCP returns richer results)
- Guards learn new patterns (fewer false negatives over time)

This is the gradient descent on corpus from the vision doc — every execution is a training step.

---

## Thread Lifecycle

How a Foundry thread (wrapping an Artificer) moves through its lifecycle.

```mermaid
stateDiagram-v2
    direction LR

    [*] --> Bootstrap: create thread

    state Bootstrap {
        direction TB
        Config: Load project config
        Layers: Build + warm layer caches
        Agents: Start the Librarian
        MCP: Start MCP server
        Session: Start Artificer (native session)\nwith composed system prompt

        Config --> Layers
        Layers --> Agents
        Agents --> MCP
        MCP --> Session
    }

    Bootstrap --> Active: all systems ready

    state Active {
        direction TB
        state "Message Loop" as ML {
            direction LR
            Pre: Pre-message\nmiddleware
            Exec: Session\nexecution
            Post: Post-action\nobservation
            Write: Writeback

            Pre --> Exec
            Exec --> Post
            Post --> Write
            Write --> Pre: next\nmessage
        }
    }

    Active --> Stale: layer staleness\ntimer fires
    Stale --> Active: background re-warm


    Active --> [*]: thread archived
```

### Cold start vs steady state

**Cold start (~2-5s):**
- Build all layer caches (parallel I/O)
- Start MCP server
- Start Artificer (native session through agent-session) with the composed system prompt
- The first message waits for the hosted Chorus, or its deadline

**Steady state:**
- Caches are warm
- Each moment is one call to the hosted Chorus
- Session is already running
- MCP server is ready for pulls
- Guards are watching the tool stream

---

## Complete Decision Reference

Every branching point in the system, who decides, and how. Every Warden is a project's region Warden, one per concept region.

| Decision | Flow role | Agent | Model | Input | Speed |
|----------|----------|-------|-------|-------|-------|
| Does this moment touch my region, and where is it written? | Domain advising | Each region Warden, on the hosted Chorus | Chorus's | Moment + region knowledge | under the operation's deadline |
| Sibling threads relevant? | Domain advising | Herald (not wired) | Fast LLM | Message + thread summaries | — |
| Session needs context mid-work? | Execution (MCP) | `foundry` MCP server | Programmatic | Query + the thread's context layers | ~200ms |
| Did the turn's writes, edits or commands cross my region? | Correctness checking | Each region Warden, on the hosted Chorus | Chorus's | The turn's tool activity + region knowledge | async |
| Is this turn guarded? | Correctness checking | ThreadRuntime | Programmatic | The turn's tool call types against `GUARDED_TOOLS` | 0ms |
| Push finding or defer? | Correctness checking | Librarian | Not built (everything defers) | Finding severity | — |
| Reconcile signals into thread state | Signal reconciliation | Librarian | Programmatic | All signals | ~0ms |
| Layer stale? | System learning | Staleness timer | Programmatic | `lastWarmed + staleness` | 0ms |
| Convention promotion? | System learning | Librarian → human review | Human | Signal frequency + confidence | Async |

---

## Failure Modes

| Flow role | Failure | Impact | Recovery |
|-----------|---------|--------|----------|
| Domain advising | The Chorus call is refused, unreachable or late | No chimes on that moment | Recorded once on the call; the turn proceeds; the strip says why with Retry; a user message is caught up on with the next one |
| Domain advising | Layer fails to warm | The layer is missing from the turn | Recorded as a shortfall; the turn goes on and a late warm lands for a later turn |
| Execution | Artificer (native session) crashes | Work interrupted | Foundry has full observation log; can restart session with context rebuilt from Session Store |
| Execution (MCP) | MCP server unavailable | Session can't pull on-demand context | Session falls back to the native CLI's tools (grep, file read); degraded but functional |
| Correctness checking | The guard call is unanswered | No check exists for that turn | Recorded on the call, never as an all-clear; Retry asks it again as it was sent |
| System learning | Token budget exceeded | Can't fit all matched layers | Drop the lowest-priority layers; map always survives; MCP fills gaps on demand |
| System learning | Memory backend down | No persistent memory | Thread-local observations still available; file-based caches still warm; memory writes queue for retry |

---

## What Exists vs What Needs Building

### Built
- Context layers with warm/stale lifecycle; context stack with budget-aware assembly; **ContextStackView** for middleware (`ctx.stack.hasLayer()`, `ctx.stack.getContent()`).
- Middleware chain with tiered execution (`useWhen()`, `packages/core/src/middleware.ts:78`).
- **Message idempotency** — `BoundedSet` dedup at harness ingress (`packages/core/src/harness.ts`).
- Signal bus with typed pub/sub; trace system with full span tree.
- **Native sessions** — the Artificer is a persistent native Claude Code or Codex session run through `@inixiative/agent-session` (`packages/foundry/src/providers/session-adapter.ts`). Standing context goes in the system prompt, changes as per-turn deltas ([Delivery](#delivery-what-a-native-session-receives-each-turn)).
- **Turn service** — per-thread queue, `queued` turn status, stop (`packages/foundry/src/turns/turn-service.ts`).
- **Tool gate** — structural `toolRules` decide each tool request through core's `permissionLevel` (`packages/foundry/src/turns/tool-gate.ts`); asks go to the ActionQueue; Claude permission prompts and Codex approvals both route to it.
- **MCP server** — the context tools (`foundry_device`, `foundry_check_in`, `foundry_query`, `foundry_conventions`, `foundry_memory`, `foundry_access`, `foundry_threads`, `foundry_signal`, the last refused on the native grant), the thread's own record (`set_plan` — outcomes may name a `group`, and the person may tick them in the Plan tab with no milestone — `get_plan`, `clear_plan`, `set_loop`, `loop_round`, `stop_loop`, `rename_thread`, `set_status`, `set_artifact`), its schedules (`set_schedule`, `remove_schedule`, `list_schedules`, [scheduler.md](scheduler.md)), `fork_thread`, the secret scratch pad and the keychain (`secret_scratch`, `secret_pipe`; `keep` moves a pad secret into the machine's keychain, used by name), plus the conversation tools when they are registered (`send_to_member` and `pass_conch` on a Kingdom-paired Foundry, `kingdom_post` with a Kingdom access source; [CONVERSATIONS.md](reference/CONVERSATIONS.md)). `packages/foundry/src/mcp/server.ts`
- **ACP agent** — `packages/acp` (foundry-acp) lets ACP hosts drive Foundry threads ([FOUNDRY-ACP.md](reference/FOUNDRY-ACP.md)).
- **Librarian** — sole writer to the thread-state layer. `packages/foundry/src/agents/librarian.ts`
- **Thread-state layer** — compact materialized view, updated by the Librarian.
- **Hosted Wardens** — one `chorus.*` call per trigger point through Kingdom's relay (`packages/foundry/src/agents/chorus-moment.ts`, `packages/foundry/src/providers/chorus-remotes.ts`), its answers delivered as chimes, findings and journal rows. No Warden runs in Foundry (R-2026-12-21-03).
- **One guard per turn** — a turn's tool observations are held on its dispatch and reach `FlowOrchestrator.postAction` once when the turn's tool activity ends (`guard: per-turn`; `per-call` restores a guard per call).
- **Handoff brief** — a Claude handoff (`Agent`/`Task`/`SendMessage`) is briefed at its call, before it runs, and the chimes ride into the subagent's text (`packages/foundry/src/turns/handoff-brief.ts`); a Codex or Muse subagent is briefed at `task_started` and the brief rides the parent's next turn.

### Not built
- **Herald wiring** — the Herald class moved to the private chorus repo, packages/heralds/reference/ (2026-11-18, R-2026-11-18-27), and was deleted there on 2026-12-21; the `chorus.heralds` settings, `ask_herald` and the heralds skill stay as placeholders.
- **`Thread.fromSession`** store replay.
- **Writeback pipeline** — post-execution signal processing into the corpus pipeline (Oracle `docs/VISION.md` §7): map rebuilds, memory entries, convention proposals queued for review.
- **Feedback lifecycle, beyond its first slice** — Oracle recurrence and committed rungs (design in Oracle `docs/foundry/FEEDBACK-LOOP.md`; what is built: [FEEDBACK-LOOP.md](FEEDBACK-LOOP.md)). The first slice (capture, tuning, routing, role-file changes, the Feedback view) is built in `packages/foundry/src/feedback/`.

---

## How Writeback Connects to the Corpus Pipeline

The writeback pipeline (Loop 4) feeds into the three-stage corpus compilation pipeline described in the vision doc (Oracle `docs/VISION.md`):

```
Loop 4 outputs:                    Corpus pipeline:
                                   
  Memory entries ────────────────→ Fluid memory (raw signals)
  Convention proposals ──────────→ Fluid → Formal (after human review)
  Map rebuilds ──────────────────→ Compiled corpus (routing accuracy)
  Guard findings ────────────────→ Fluid → Formal (regions, written by Oracle)
```

**Fluid** — raw signals, corrections, observations. High volume, unstructured. This is where writeback outputs land. The Librarian classifies them.

**Formal** — conventions docs, ADRs, skill definitions. Structured, versioned, attributed. Signals promoted here after batched human review (Oracle `docs/VISION.md` §8). Each entry traces back to the signal that created it.

**Compiled** — the effective context the session receives. Assembled from formal docs, deduplicated, optimized for token efficiency. Immutable snapshots with content hashes for reproducibility.

Every execution is a training step on the corpus. Writeback is the gradient. The corpus pipeline is where the gradient gets applied.

---

*This document is the logical skeleton for Foundry's harness architecture. Implementation PRs should reference specific sections. If a PR can't point to a section here, either the PR is wrong or this document needs updating first.*
