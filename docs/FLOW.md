# Foundry Harness — Data Flow & Request Lifecycle

> Northstar document. This is how data and requests move through the Foundry harness.
> Every design decision traces back to two constraints: **token budget** and **latency**.
> Every architectural choice answers one question: **how does the system get smarter after each interaction?**
>
> **How it is built today (2026-10-12).** This document mixes the design with what exists; [What exists vs what needs building](#what-exists-vs-what-needs-building) is the ledger. In short: the Artificer is a native Claude Code or Codex session run through agent-session. Standing context reaches it through the system prompt (`--append-system-prompt-file`, `packages/foundry/src/providers/native-launch.ts:144`) plus per-turn deltas (`packages/foundry/src/providers/session-delivery.ts`; see [Delivery](#delivery-what-a-native-session-receives-each-turn)). Foundry observes tool calls on the native event stream, not through Claude Code hooks, and its structural tool gate (`packages/foundry/src/turns/tool-gate.ts`) answers the CLI's permission requests. Wardens are a chorus: their advice is appended to the user's message ("The <domain> Warden chimed in:"), advice runs under a deadline (`adviseTimeoutMs`) and a Warden that times out is skipped, and only structural rules deny. (Exception being fixed: the Warden cache warm before a turn has no deadline yet.) There is no `.foundry-context.md`, no PostToolUse hook, and no MCP push. The Herald is not wired: the Herald class moved to the private chorus repo, packages/heralds/reference/ (2026-11-18, R-2026-11-18-27), and was deleted there on 2026-12-21; the `chorus.heralds` settings, `ask_herald` and the heralds skill stay as placeholders.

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
│  Each domain checks its warm cache against the message.            │
│  Docs: which docs to hydrate. Conventions: which rules apply.      │
│  Security: any security context. Memory: have we seen this before. │
│  Cross-thread: any sibling threads relevant or conflicting.        │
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
│  When the turn's tool activity ends, domain agents guard it once,  │
│  over every write, edit and command of the turn, in order.         │
│  Trigger-gated: a Warden is asked when one of its guardTriggers    │
│  names a call of the turn; memory on any activity (see Guard tiers)│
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
| **Domain advising** | Wardens (formerly called Domain Librarians): a project's region Wardens, one per concept region (the repository's Chorus working copy's `regions`, its chorus enabled). The hand-named Docs/Convention/Security/Architecture/Memory roster was retired 2026-10-17 | Each holds its region's knowledge. Advise mode: "does this moment touch something in my region, and where is it written?" |
| **Domain advising** (cross-thread) | Herald | Design: watch all threads, detect convergence, divergence, resource conflicts. **Not wired**: the Herald class moved to the private chorus repo, packages/heralds/reference/ (2026-11-18, R-2026-11-18-27), and was deleted there on 2026-12-21; the `chorus.heralds` settings, `ask_herald` and the heralds skill stay as placeholders. |
| **Execution** | Artificer (the native Claude Code or Codex session running under the harness) | The real work. Full tool access, capable model. |
| **Correctness checking** | Wardens (guard mode) | Same agents as advising, different mode. Guard mode, once per turn: "did what the agent did this turn violate anything in my domain?" |
| **Signal reconciliation** | Librarian (singular — distinct from the plural Wardens) | Sole writer to thread-state. Classifies signals, reconciles, trigger-gates guards, feeds writeback. |

A role can compose many subagents — the Librarian might delegate security checking to three specialized subagents. The flow doesn't change. What matters is that after a tool call, *something* checks conventions, *something* checks security, and the results flow into *one* reconciliation point.

### Wardens — the shared pattern

Each Warden maintains knowledge, advises when asked, and guards when triggered. The domains below are the original design's examples; since 2026-10-17 the only Wardens are a project's region Wardens, whose domains are its concept regions ([usage-and-context.md](usage-and-context.md#chorus-projectsidchorus)):

| Domain | Warm Cache | Advise (on message) | Guard (once per turn, over its tool calls) |
|--------|-----------|--------------------|--------------------|
| **Docs** | Doc map + full content | "Which docs does this message need?" | "Did this edit invalidate any docs?" |
| **Convention** | Naming/pattern rules | "Which conventions apply here?" | "Does this edit violate conventions?" |
| **Security** | Security patterns, OWASP | "Any security context to inject?" | "Does this change introduce a vuln?" |
| **Architecture** | Module boundaries, deps | "Cross-module work?" | "Does this respect boundaries?" |
| **Memory** | Past decisions, failures | "Have we seen this before?" | "This pattern failed last time" |

Memory is meant to be special in guard mode: **programmatic pattern matching** against known failure modes (grep + structured memory, not LLM reasoning), so it could run on every tool call for free. **Not built:** every guard is an LLM call; the unused programmatic-guard hook and the rule-compile strategies were removed on 2026-11-19.

### When a Warden weighs in: the charter, trigger points and NO_COMMENT

**The Warden charter** (`WARDEN_CHARTER`, `packages/foundry/src/classify/charters/point.warden.ts` in `@inixiative/foundry/classify`) is how every Warden works. It is one fixed meta-instruction set, part of Foundry, never settings, and never edited per project. It heads the system message of every Warden call, above that Warden's own composed instructions. It sets scope discipline (your region only), `NO_COMMENT` as the default answer, and the pointer shapes below. Its wording is iterated against real sessions with the charter eval (below), never hand-tuned per Warden. One wording ships: the classifier charter region Wardens run under ([usage-and-context.md](usage-and-context.md#chorus-projectsidchorus)). The hand-named roster's advise-style charter ("Name the rule, then say what to do instead") was retired with the roster on 2026-10-17 (Aron: "We're just doing the region wardens"): region Wardens anticipated 23% of corrections to the roster's 3% (finding `2026-10-15-region-wardens-vs-roster`), and two charters with opposite rules invited confusion.

**The charter points; the main thread decides** (Aron, 2026-10-17: "All they're trying to do is point… The wardens do not make any sort of decision"). Its first principle: an instruction to build something new is a reason to look. Whatever the moment says to build, even "write a new X" or "don't use X", the Warden matches the job against its region and points at the system that does it; if none does, `NO_COMMENT`. Why: over-specified tickets ("add a table", "write a lock") contradict systems that already exist, and an agent that follows them literally builds a parallel one; "don't use X" still points, because X is the comparison the main thread needs ("what is the material difference"). A Warden judges only whether the moment touches its region and which system is most likely. Its answer is `NO_COMMENT` or a pointer in one of four shapes, at most three names, each remark one snippet (advice) or one advisory finding (guard), in order:

- **ranked** (pointer `one`): `Look over here: <name> (<where>) — <why it is the likely one>`, then up to two `Less likely: <name> (<where>) — <what tells it apart>`;
- **all of these** (pointer `all`, Aron 2026-10-18: "A and B and A are always options"): `All of these: Each applies; read every one.`, then two or three `<name> (<where>) — <the part of the moment it touches>`, when the moment touches several systems at once;
- **choose one** (pointer `any`, on by default): `Choose one: Related systems; pick the one whose job matches.`, then two or three `<name> (<where>) — <its distinguishing job>`, sent when close siblings can't be told apart (sibling confusion was 22% in the probe evals, Oracle `docs/WARDEN-EXPERIMENTS.md`): a set that holds the right one beats a confident wrong pick, and it scores on the pointer ladder's candidates rung;
- **class**: `Look over here: <the class> (<where>)`, a ranked pointer at the class level.

Turning `any` off (`pointer: { any: false }` on a stage) removes the choose-one paragraph from the charter as well as making the parser refuse that shape, so a Warden is never invited to answer in a shape that is then counted as malformed. `parseWardenPointer` reads the remarks into `{ shape, pointer, where, why, level, candidates, unparsed }`, counting what fits no line. No field says whether to use anything; the guard protocol (`GUARD_RESPONSE_PROTOCOL`) is advisory-only with no suggested fix, and its validator refuses a `critical` severity or a `suggestion`. Every advice trigger's `NO_COMMENT` bar is the same: the moment touches nothing in the region, whatever it says to build or not to use.

**Stages** (`@inixiative/foundry/classify`, Aron 2026-10-18: "it's the same thing in Oracle as it is in Foundry"). A Warden's answer is one classification run of at most three stages, the same code live, in Foundry's evals and in Oracle's experiments. Each stage names who answers (`model`, `effort`; omitted, the decision model's), the region doc it reads (`doc`, default `knowledge.md`), its outcomes (`binary` yes / NO_COMMENT, or `ternary` with unsure), its `reason` (`none`, the live default; `inline`, the why with every decision; `followup`, "why?" asked after a yes or unsure through the stage's provider, its own exchange resent inline, never after a no, and carried to the next stage like an inline why), its `task` (`recognise`, which only names the regions the moment is in, one `<region id>: <why>` line each, under the recognise charter; or `point`, under the Warden charter) and, but for the last, which outcomes it `escalate`s, with its why unless `carryWhy` is false. The default is the two-layer chain (Aron, 2026-11-02; `DEFAULT_STAGES`): Layer 1 on the decision model (Haiku 5.5, low) points with its why `inline` and escalates each yes, without that why (`carryWhy: false`), within a quarter of the deadline (`deadline: 0.25`); Layer 2, Sonnet 5.5 low, points on the same `knowledge.md`, so Sonnet runs only on a Layer 1 yes. Why: Oracle finding `2026-11-01-l2-nowhy`: 93/114 recall and 34.5/1350 false yes on template's dev cells, against the 92 / 37 bar; asking Haiku for its why lifted its recall, and not passing it kept Sonnet's false yeses down. Layer 2 needs a stage host, which only subscription decisions start: with API-token decisions the default is the single stage (`defaultStages`). The charter is chosen by task and role and stays Foundry's, with the sections the stage's modes add (`classify/charters/<prompt>/modes/<mode>/`: additive by default, an `overrides` dagger only where a mode must replace a section it contradicts); the response protocol is generated from the stage (`responseProtocol`: the default is exactly the advice and guard protocols above), and every answer is read strictly under it (`readStageAnswer`): a malformed answer is counted on the stage's trace, never guessed. An escalated outcome reaches the next stage as an "An earlier stage" section carrying its tag and why; an unsure is to be treated as no until the stage's own doc shows otherwise. Each stage gets its share of the trigger's deadline (`deadline`, default an even split), capped by what the run has left; the last stage gets all that is left. The guard has no trigger deadline today, so a staged guard's stages each run on their provider's own call timeout. A later stage that times out, fails or answers out of shape leaves the previous stage's outcome, with the fallback journalled; a final unsure, and a recogniser's yes, reach the thread as nothing. Only a pointing stage's yes is delivered. Each later stage keeps its own session key (`<thread>:aux:domain:<d>:stage:<n>`) and, on another model or effort, its own decision host: with project hosts that is the stage's own per-project lane, a second host on that model ([subscription decisions, Routing](subscription-decisions.md#project-warden-host)). A project sets its stages per role (`chorus.wardens.stages`; [usage-and-context.md](usage-and-context.md#chorus-projectsidchorus)); Heralds have the socket (`chorus.heralds`, region `role: "herald"`) and are not built.

**The reception charter** (`CHORUS_RECEPTION`) is the main thread's counterpart, fixed in Foundry: a thread whose project runs a chorus holds it once as the standing layer `chorus-reception` (`chorus.reception: false` leaves it out, e.g. for an Oracle baseline; a thread with no Wardens never gets it). It says a chime is a pointer to verify, not advice; follow a ranked pointer's top first; read every member of an all-of set; pick from a choose-one set and say which and why in the plan; set a wrong chime aside in one line; silence is not evidence that nothing exists. It also carries the acknowledgement rule (Aron, 2026-10-17): a pointer at a system the instruction, ticket or spec contradicts needs the instruction to name that system and say to replace or bypass it; otherwise the main thread asks one short question naming it and its doc section before building ("This doesn't match what we have (X, doc §); confirm?"); when acknowledged, it proceeds and uses the system as the comparison, stating the material difference in its plan. The chime text itself stays a pointer. The inixiative org states the same rule in `~/code/inixiative/CLAUDE.md`, which the ladder's `org` node composes. Whether the main thread follows it is measured by Oracle's replays (the Reception and Early conflict detection gauges), not here. A replay's `chorus` arm (built for plan runs) gets exactly what a live thread delivers on the first message: `scripts/evals/chorus-advise.ts` builds the project's thread headless the way the daemon does (its decision hosts, region Wardens, FlowOrchestrator and harness), sends the message once with the executor's call captured, and writes `chorus.json`: the reception charter as the system-prompt append, each Warden's decision with its exact input (`requests.jsonl`) and token cost, and the first prompt a fresh live session receives (the per-turn context and thread state, as `# System Context`, then the message with its chimes appended as the executor sends it). `--prime` warms the Wardens' keys first, as a later live turn finds them. Guard and `consumed` notes ride a later turn, so a one-turn plan run never sees them.

**Trigger points.** A Warden is asked at a named trigger point. Every Warden the point reaches is asked, every time: there is no routing and no pre-filter (Aron, 2026-10-15, and R-2026-11-19-04, which removed the local-model pre-filter: "We're on Haiku"). Deciding what to say stays the Warden's job under the charter, and `NO_COMMENT` is the cheap default.

| Trigger point | Phase | Who is asked | The charter asks |
|---|---|---|---|
| `user-message` | advice | every Warden, on every user message | what does the user usually add here, in your domain, so they need not say it perfectly every time? |
| `consumed` | advice | every Warden, when the main thread takes in a work item (`chorus.consumed`, off by default) | what in your domain will this work touch, whatever it says to build? |
| `check-in` | advice | every Warden, on an agent question or new activity during the running turn | which existing systems or documents apply to the work in progress? |
| `agent-action` | guard | once per turn, when the turn's tool activity ends: every Warden whose `guardTriggers` name a call of the turn, over the whole turn's writes, edits and commands in order | does what the agent did this turn go against your domain? |
| `subagent-spawn` | brief (advice protocol) | every Warden, when the agent hands a task to a subagent | what must the subagent know, from your domain, that the task text leaves out? |
| `milestone` | advice | every Warden, at a milestone call (open or merge a pull request, publish, mark the thread done, change a standing rule file) | what in your domain must be true before this lands? |
| `hand-back` | advice | every Warden, over the message the turn handed back | does this hand-back skip something your domain requires? |

**Catch-up on the user's messages** (Aron: "wardens should try and inject in the delta of messages after their last injection"). A Warden that did not answer a user message (skipped unsent because its project host was starting or held no warm spare for it, timed out, failed or never admitted) is asked on what it missed with the next one: each Warden's cursor is the last user message it answered, a chime or `NO_COMMENT`, and its next `user-message` advice carries the messages since, oldest first, under "Messages since you last answered" before "## Message" (`WardenCatchUp`, `packages/foundry/src/agents/warden-catch-up.ts`; `AdviseOpts.earlier`). At most five messages with the current one and about 4k tokens of them (`CATCH_UP_MAX_MESSAGES`, `CATCH_UP_MAX_CHARS`); older misses are one counted line. A Warden first asked at a message starts there; a Retry that answers moves its cursor; a not-held skip is not shown as degraded, since the next message carries it. The cursor is rebuilt from the thread's journalled advice rows on restore. Only `user-message` catches up; the turn never waits for a Warden's host ([subscription decisions](subscription-decisions.md#project-warden-host)).

**One guard per turn** (Aron, 2026-10-15). Tool calls are journalled as they happen (the native journal, the review's per-dispatch tool bucket); the guard is not asked per call. The runtime holds the turn's guardable calls (those some Warden's `guardTriggers` name; reads never enter the moment) on the live dispatch and, when the executor's dispatch returns, fires one `postAction` over them, not awaited: the chorus never holds the hand-back, and its outcome reconciles the turn's pending guard entry. One `guard-request` row per asked Warden and one `guard-outcome` row wrap the turn (`wraps: turn:<id>`, `activity.calls` in order). `guard: "per-call"` in settings restores a guard per tool call. An observed subagent's turn is guarded the same way when its turn ends (`subagent_turn`), on the subagent's node, in every decision runtime (Aron, 2026-11-02: subagents call the Wardens). A turn the Claude CLI starts itself (`claude-wake`: a background task or monitor waking the session) is a live turn too (`TurnService.observeNativeTurn`, `packages/foundry/src/turns/native-turns.ts`): its calls are held on it and guarded once when it ends, after every call it made (native signals are emitted in order per thread), and it is handed back like any turn when it completed; one that failed or whose session ended is guarded and not handed back. A call with no live dispatch to belong to is guarded on its own, visibly uncorrelated.

**The handoff brief.** Every turn that would get injection calls the Wardens, subagents included (Aron, 2026-11-02). A native subagent's turn starts from the text its parent writes into one tool call: the `Agent` (or `Task`) call that spawns it, or a `SendMessage` that hands it more work (`packages/foundry/src/turns/handoff-brief.ts`, `HANDOFF_TOOLS`). On Claude that call is briefed before it runs: the thread's tool gate is wrapped by `withChorusAtCall`, which, at the `pre-use` stage of a call the structural rules allow, asks `ThreadRuntime.briefHandoff`. That runs `FlowOrchestrator.brief` once over the task text (`handoffText`), the same advise path a main-thread message takes (so whichever decision runtime serves a thread's advice serves it), journals an `advice` row on the parent with `trigger: subagent-spawn` wrapping `handoff-call:<tool call id>` (`handoff.before: true`), and returns the text with the reception charter and "The <domain> Warden chimed in on the handoff to <description>:" chimes appended (`withAfterMessageNotes`, as a main thread's message carries them). The gate answers with `updatedInput`, so the subagent reads them; the session's own permission mode still decides whether the call runs. Nothing is queued for the parent, and the subagent's `task_started` for that call is not briefed again. A brief past `CHORUS_AT_CALL_DEADLINE_MS` (45 s) lets the call run as written, and what it says rides the parent's next turn. A `SendMessage` is a subagent's turn only when its `to` names one of the thread's own subagents (its Agent `name` or task id, matched as Claude normalises them); the resumed subagent's `task_started` is then not briefed again. A withdrawn call (an interrupt) stops waiting and its brief rides the parent's next turn. A call a subagent makes is journalled on that subagent's node. Codex and Muse have no pre-use stage: their subagents are briefed at `task_started` (`packages/foundry/src/turns/subagents.ts`, `onSpawn` → `subagent_spawn`), and the brief rides the parent's next user message, not the subagent's context. Open: a message steered into a running turn (CORE-001, `TurnService.steerQueued`) reaches the agent without a Warden call.

**Milestones and the hand-back** (Aron, 2026-11-16). Why: the #261 retrospective found the rules were in context all along and skipped at the very step they govern (a merge without the audit, a publish without the check). Asking only at the user's message points too early, so the chorus is also asked where those steps happen. A **milestone** (the trigger, not the plan's milestone markers) is a call that lands work: `milestoneOf` (`packages/foundry/src/turns/milestones.ts`) recognises a shell command that opens or merges a pull request (`gh pr create`, `gh pr merge`, global flags such as `-R` allowed), publishes (`npm`/`bun`/`pnpm`/`yarn publish`, `changeset publish`, `train --lane`), a `set_status` of `done`, and a write or edit to a standing rule file (`docs/rules/**/*.md`, `CLAUDE.md`, `AGENTS.md` and their `.local.md`). A shell line is split into its commands and read with quoted text and heredoc bodies removed, so a commit message or an `echo` that names a command is not one; `--help` and `--dry-run` are not milestones; a chain that opens and merges is a merge. On Claude a milestone is asked at the call's `pre-use`, through the same `withChorusAtCall` wrapper as the handoff brief (`ThreadRuntime.adviseMilestone`), and what Wardens say is returned as the gate decision's `context`, which agent-session (0.15) sends as the hook's `additionalContext`: the model reads it beside the call, and the call itself is unchanged and never blocked. The `advice` row wraps `milestone-call:<tool call id>` (`milestone.before: true`). Past `CHORUS_AT_CALL_DEADLINE_MS`, or when the call is withdrawn, the call runs without it and the advice rides the next turn; either way the call's observation is not asked again. Codex and Muse have no pre-use stage: there the milestone is asked when the call is observed, worded as done ("has just merged a pull request"), and rides the next turn; a call that failed or was refused (`ok: false`) is not asked. A subagent's milestone is asked too, journalled on its node. Not detected yet: a Codex file edit (agent-session does not project Codex `fileChange` items, so the guard misses them as well; TRACKING.md) and a rule file written by a shell command. The **hand-back** is asked once when a wrapped thread with Wardens ends a turn that did work (a call some Warden guards: a write, an edit, a command), over the message it handed back (clipped), not awaited; a turn that only talked or read is not asked, since its milestones were asked at the call. The row wraps `hand-back:<turn id>` and what is said rides the next turn as "on your last hand-back" notes. There is no automatic extra pass before the person sees it.

**The `consumed` trigger** (Aron, 2026-10-17). When the main thread reads a ticket or spec file, or fetches a Linear issue or document or a Notion page, the item is a moment: `workItemOf` (`packages/foundry/src/agents/work-items.ts`) matches the call against the project's `chorus.consumed` (`tools`, globs on the tool name, case-insensitive; `paths`, globs on a read file's project-relative path, prose files only by default; `maxChars`, default 12,000, the item clipped with a marker), and `FlowOrchestrator.consume` asks the chorus once through the advice protocol, the same `_between` path as the brief. A file's text is the file on disk (an observation's output may be a bounded summary); it is asked once per path and content, so chunked reads of one file are one item. A fetch's text is the call's output, asked once per tool and id. The decision is journalled as an `advice` row with `trigger: consumed` wrapping `<tool>:<path or id>` (silence included), and what Wardens said rides with the next turn as "The <domain> Warden chimed in on the work item <name>:" notes. Subagents' reads are not asked: their notes would reach the parent, never the subagent doing the work. A Codex main thread reads files through shell commands, so its file work items don't fire; fetches do. Settings changes reach new threads. **What it adds, plainly:** no push path reaches a running turn, so a ticket read and built in the same turn gets its pointer when the turn ends, the same moment the per-turn guard fires over the writes. The trigger adds a new moment for turns that take a work item in without writing: plan-first turns, turns that end in a question, read-only turns. A ticket pasted into the message is covered by `user-message`. An in-turn path (the `foundry` MCP pull channel is the natural base) is deferred.

After the work, every Warden reviews it (post-work review) under the same charter. Next trigger points, each with its own input, protocol text and NO_COMMENT default: `agent-question` (answer on the user's behalf when confident and backed by a recorded ruling), and a `hand-back` pass that holds the final message before it lands (one extra pass at most; today's `hand-back` only rides the next turn).

**NO_COMMENT is the expected answer** in every phase protocol (advice, guard, review): exactly `NO_COMMENT`, nothing else. It adds nothing to the thread: no note, no "Domain decisions" line, nothing in the shared thread state. It is still journalled as the Warden's decision (`no-comment`), so the silence rate is measurable. Any other answer outside the protocol (an empty contribution, extra fields, prose around JSON, NO_COMMENT with anything else) is an error, never a comment.

**Load.** Asking every Warden is handled by holding every Warden of a project warm in one Claude Code process, the project's Warden host ([subscription decisions, Project Warden host](subscription-decisions.md#project-warden-host)), and by sizing the decision queue for the chorus (`subscriptionOnly.maxConcurrent`, default 16; on the host a turn's advice takes none of these slots, guards and reviews keep their class caps), not by asking fewer; a Warden whose host does not serve is skipped (`not-sent:not-held`). A decision's queue wait is bounded by its caller's deadline; once started it gets its full run budget, so no running decision is cut short. Measured 2026-10-12 with 25 Wardens (the since-retired roster) on the primed pool that preceded the host (two primed keys per Warden): about 50 decision processes and 10 GB resident, plan latency 2.5–10 s once warm, and the first one or two turns after a start time out while 51 keys prime. A Warden the queue never admitted in time is recorded as `not-sent:not-admitted` (advice and guard alike): it did not run, and the turn goes on without it. **A degraded chorus is shown, and can be asked again** (FEAT-008, Aron 2026-11-01: "timeout is fine, alert a degraded state in the thread w/ retry cta's in the thread"). Each `advice` and `guard-outcome` row records `degraded`: every Warden the system, not the Warden, kept quiet (timed out, failed, never admitted, not warm in time, or the whole fan-out failed), with the layer that failed and whether it still spoke (a pointing Layer 1's answer standing unconfirmed); `packages/foundry/src/agents/chorus-degraded.ts`. The thread shows it in one place, the strip above the composer, for the newest degraded turn while it is open ("on the last turn" or "on an earlier turn"): how many Wardens went unheard (which, at which layer and why on hover), with Retry and Dismiss; the turn's inspection lists every Warden asked, timeouts with Retry. Retry asks only those Wardens again on the row's recorded `moment` (a guard: exactly its recorded calls, rebuilt from the journal), journalled as a row with `retryOf`; what they say rides with the next turn as "chimed in on your earlier message (asked again)", like a handoff brief. Silence is unchanged: nothing reaches a running turn. Retry needs the thread live and the raw rows (they age out with `journal.rawMiddlewareDays`).

**The charter eval** was a dev diagnostic; the test is the Oracle replay (Oracle `docs/ORACLE-TEST.md`, entry point `docs/PROCEED.md`). It ran its Wardens and Opus judges on the primed pool, so it left Foundry with the pool on 2026-11-21 (R-2026-11-21-15) and was deleted from Oracle on 2026-12-21 (it was parked in `migration/foundry-pool-evals/`; git history keeps it at Oracle `6aaee5a`); Oracle's `oracle slices run` measures the stage-one bar on a Chorus. As it stood, the charter eval (`warden-charter.ts`, scoring in foundry-core `packages/core/src/feedback/warden-probes.ts` so Oracle scores the same way) runs a classify configuration (`--classify <run.json>`: the stages a project's settings take, plus eval-only `sections` per stage, the charter's and the region line's language by name, `debug` for two more readings per call, and `members` for a grouped recogniser whose yeses fan out to its member regions) over probes built from real sessions (`warden-probes.ts`). Its ground truth is the user's own correction: `--sessions` runs the Prospector (the repeat report's collector and classifier, parked with it) over a project's sessions and prompt history, and each probe keeps the user's ask (the `user-message` trigger), the agent's turn when recorded (`agent-action`), the correction the judge sees, and a train/test period by date for backtests. Wardens are composed exactly as a live thread composes them (the daemon's settings and composition view, bound to the probe's project: its region Wardens, or `--regions <dir>`); a Warden whose knowledge composes empty is cold and left out. Each probe is one turn per trigger point, with every Warden asked at once. `--label-targets` (Opus) labels what each correction pushed toward: the existing rule, primitive, system or pattern, with its concept cluster, and writes the distinct targets (the catalog's checklist: a target the catalog lacks is a gap). With a target, the judge matches on the target, not on wording. The primary measure is **anticipated**: the share of real corrections some Warden said first, at either trigger. `--knowledge <dir>` scores another knowledge set against the same probes, and `--rejudge <run>` re-judges a run's remarks without asking Wardens again. It also reports wrong remarks (per probe and per trigger), silence precision (NO_COMMENT when nothing of the Warden's applied), speak precision (a remark matched the user's later real correction, judged by Opus), scope violations, owner recall when probes name owning domains, and per-turn calls and latency at chorus scale. Runs labelled `charter-roster` predate 2026-10-17 and scored the retired roster charter. Probes hold session text and are never committed.

### Why correctness checking matters more as sessions grow

As context fills, agents become more random — instruction-following decays, earlier context gets diluted, the model starts drifting from conventions it was following at message 5. The guard-mode agents don't degrade with session length because they compare tool outputs against their own warm caches, which are stable and compact regardless of how large the session context has grown. At message 50, the security check compares against the same patterns it had at message 1.

The guards are the mechanism that keeps the session aligned as context pressure mounts. This is the "horizon alignment over autonomy" principle in practice — not making the agent more autonomous, but keeping it aligned with project standards even as its context degrades.

When debugging:
- Wrong conventions injected? → **Convention domain** (bad cache or wrong match)
- Security issue slipped through? → **Security domain** (missed it or wasn't triggered)
- Incoherent thread state? → **Reconciliation** (bad signal merge)
- Duplicate work across threads? → **Cross-thread awareness** (didn't detect convergence)

---

## Design Principles

1. **Don't reinvent Claude Code.** It already has tool use, file discovery, and codebase reasoning. Wrap it, don't replace it.
2. **Middleware = LLM-backed decision slices.** Each middleware consumes a warm cache + the message and produces a decision. That's an LLM call, not a boolean check. The warm cache is the *input* to the call, not a substitute for it.
3. **Cheap models for decisions, capable models for work.** Domain advising and correctness checking both use Claude Haiku 5.5 through the subscription. The executor session uses whatever the native CLI is running (Opus 5.5 or Fable 5.2 for heavy work).
4. **Pull over push.** Don't frontload every possible context. Inject what the middleware predicts is needed, let the session pull the rest via MCP.
5. **Trigger-gated guards, not blanket evaluation.** Every Warden is asked at each trigger point that reaches it, and `NO_COMMENT` is the expected answer; guards run once per turn, only when a Warden's `guardTriggers` name a call of the turn.
6. **Backpropagation is the whole point.** Every execution updates caches, memory, and maps. The system improves after every interaction, not just when someone edits a config.
7. **Grep is always available.** When a summary says "this might be relevant" but isn't sure, programmatic search resolves it without an LLM call.

---

## Model Routing

| Flow role | Model Tier | Examples | Why |
|-----------|-----------|----------|-----|
| Domain advising | Fast/Cheap | Claude Haiku 5.5 (subscription); configurable | Small context, structured output |
| Execution | Capable | Whatever the native CLI runs (Opus 5.5, Fable 5.2) | The real work |
| On-demand context (MCP) | Fast/Cheap | Claude Haiku 5.5 (subscription); configurable | Cache lookup + formatting |
| Correctness checking | Fast/Cheap | Claude Haiku 5.5 (subscription); configurable | Narrow slice, yes/no + reasoning |
| Signal reconciliation | Mostly programmatic | (rarely) Claude Haiku 5.5 | Reducer logic, LLM only on genuine conflicts |

---

## Guards and thread state

### Guard tiers

Every guard fires at most once per turn, over the turn's whole tool activity; a Warden is asked when one of its `guardTriggers` names a call of the turn. Every region Warden carries the same triggers (`REGION_GUARD_TRIGGERS`, `packages/foundry/src/agents/region-roster.ts`): file writes and edits (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `file_write`) and shell commands (`Bash`). So a turn that wrote, edited or ran a command is guarded once by every Warden of the project's chorus, over those calls in order, and a turn of reads and searches only is not guarded. There are no per-domain guard tiers: those belonged to the hand-named roster retired on 2026-10-17.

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
    CTX -- "② MID-SESSION\ncheck-in steer" --> EXEC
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
| ① Pre-message | Domain advising | Foundry → Session | System prompt at session start (`--append-system-prompt-file`) plus changed layers and Warden notes with the user message (`packages/foundry/src/providers/session-delivery.ts`) | Before session starts or on new message | Measure with `scripts/measure-decisions.ts`; the 2026-10-12 measurement was about 1.7 s median, warm |
| ② Mid-session | Check-ins and on-demand context | Session ↔ Foundry | Native steer and MCP tools | New activity or an explicit question | Asynchronous by default for automatic checks |
| ③ Post-action | Correctness checking | Session → Foundry | Tool calls observed on the native event stream; the tool gate answers permission requests before a call runs | After matching tool calls | Async capture |
| ④ Feedback | Correctness checking → execution | Foundry → Session | Signals reconciled by the Librarian; reach the session on a later turn at best. **No MCP push is built.** | When guards flag something | Next turn |

---

## Loop 1: Pre-Message — Domain Advising

When a message arrives, domain advising runs to contextualize it before the executor sees it. (The named Wardens in this diagram are the original design's examples; today's Wardens are a project's region Wardens, the hand-named roster having been retired 2026-10-17.)

```mermaid
flowchart TB
    MSG[/"Message arrives\n(user or system)"/]

    subgraph MW_LAYER ["WARDENS (advise mode, parallel where independent)"]
        direction TB

        subgraph MW1 ["Region Warden (one per concept region)"]
            CACHE_R1[("Warm Cache:\nits region's knowledge.md\n(what exists there, where)")]
            LLM_R1["Fast LLM, under the charter:\nDoes this moment touch\nmy region?"]
            OUT_R1["Output:\nNO_COMMENT, or a pointer\n(name, where, why)"]
            CACHE_R1 --> LLM_R1
            LLM_R1 --> OUT_R1
        end

        subgraph MW2 ["Region Warden (the next region)"]
            CACHE_R2[("Warm Cache:\nits region's knowledge.md")]
            LLM_R2["Fast LLM, under the charter"]
            OUT_R2["Output:\nNO_COMMENT or a pointer"]
            CACHE_R2 --> LLM_R2
            LLM_R2 --> OUT_R2
        end

        subgraph MW4 ["Herald (cross-thread; not wired)"]
            CACHE_THR[("Warm Cache:\nOther threads' status\nand summaries")]
            LLM_THR["Fast LLM:\nIs any sibling thread\nrelevant or conflicting?"]
            OUT_THR["Output:\nthread context\nor warnings"]
            CACHE_THR --> LLM_THR
            LLM_THR --> OUT_THR
        end
    end

    MERGE["Merge middleware outputs\n→ assembled injection context"]
    INJECT["Deliver: system prompt at start,\nchanged layers + Warden notes per turn"]
    SESSION["Artificer (native session)\nstarts / continues with context"]

    MSG --> MW_LAYER
    MW_LAYER --> MERGE
    MERGE --> INJECT
    INJECT --> SESSION

    style MW_LAYER fill:#1a1a2e,stroke:#4a4a8a,color:#fff
    style SESSION fill:#0f3460,stroke:#e94560,color:#fff
```

### Middleware execution model

Each middleware:
1. **Has a warm cache** — semi-static state that was pre-loaded (docs index, conventions, memory entries, thread summaries). These are the context layers from the existing system.
2. **Gets the message** — the user's request or system event.
3. **Makes an LLM call** — cheap/fast model compares the message against its warm cache to produce a decision. This IS the classification/routing work, distributed across middleware.
4. **Produces output** — a structured decision (which docs to load, which conventions apply, which memory is relevant, whether sibling threads matter).

Middleware can run in parallel when independent. Doc awareness and convention middleware don't depend on each other. Thread awareness might depend on classification output if you want to narrow the search.

### What "warm cache" means concretely

A warm cache is **not** the full content of every doc or every memory entry. It's a **summarized, structured index** built by a fast LLM at bootstrap and refreshed on change:

```
Doc Map Cache (~500 tokens):
{
  "auth": { "layers": ["auth-conventions", "auth-api-docs"], "size": "9.2k tokens", "lastUpdated": "2h ago" },
  "testing": { "layers": ["test-patterns", "fixture-guide"], "size": "4.1k tokens", "lastUpdated": "1d ago" },
  "security": { "layers": ["security-patterns", "owasp-checklist"], "size": "6.3k tokens", "lastUpdated": "3h ago" }
}
```

The middleware LLM sees this compact index + the message and says "pull auth-conventions and security-patterns." It doesn't see 20k tokens of full docs — it sees 500 tokens of map and makes a routing decision.

When the middleware says "pull auth-api-docs," that layer gets hydrated (file I/O, not LLM) and delivered with the turn.

### Delivery: what a native session receives each turn

**An unwrapped thread receives nothing from Foundry.** A fresh install configures one executor with no instructions and no layers or Wardens (`defaultAgents`, `packages/foundry/src/viewer/config.ts`). Such a thread keeps thread-state off its stack, so the session gets the user's message as typed: no standing part, no per-turn text (`wrapsThread`, `packages/foundry/src/agents/thread-runtime.ts`). The first configured layer or Warden wraps it from the next turn, and the parts below apply.

A wrapped thread's context has three parts, and each reaches a native session (Claude Code, Codex) differently:

| Part | Examples | Delivered |
|---|---|---|
| Stable | composed instructions (`instructions` layer), the executor's own prompt | once, in the session's base context; an edited instruction file is a new hash (below) |
| Slowly changing | Warden thread knowledge, memory; a post-hoc review may update them every cycle | in the base context when the session starts, then as a delta whenever a layer's hash changes |
| Per turn | the decisions block (`decoration:decisions`): domains omitted by budget and unresolved conflicts | with the user message, only on a turn that has either |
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
- **Layer change.** A changed layer (a settings edit, an edited CLAUDE.md, MEMORY.md or role file, a learned interpretation) is a new hash, and it is delivered once as a delta. Before each turn the executor re-warms every layer that went stale: a composed slot goes stale as soon as a file it read changes, any layer once its staleness window passes. A stale standing layer that has not re-warmed keeps its last content; it never drops out.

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
  → a domain's three parts: reviewer instructions, configured domain knowledge,
    generated thread-private knowledge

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
    A["Agent asks foundry_check_in"] --> C["chorus.checkIn"]
    B["New activity since the last check"] --> C
    C --> W["One round with the project Wardens"]
    W -->|Agent asked| D["Return pointers in the tool result"]
    W -->|Automatic| L["Skip received and pending pointers"]
    L --> S["Steer, wait at the tool gate, or defer"]
```

Foundry binds the question to the admitted turn. It includes the earlier ask and confirmed changes to it, current plan items and a bounded window of tool names, affected paths and selected inputs. The check-in excludes raw tool output, secret tools and the check-in call itself. Each Warden sees the same moment with its own knowledge. The normal end-of-turn guard keeps its own evidence.

Set these keys under the project's `chorus` settings. A local setting overrides the corresponding setting in the Chorus working copy.

| Setting | Effect |
|---|---|
| `delivery: "steer"` | Default. Keep working and send new pointers into the running turn. If steering is unavailable or refused, queue them for the next turn. |
| `delivery: "next-turn"` | Queue pointers for the next ordinary turn. A check-in never creates a turn. |
| `delivery: "wait"` | Wait at the next allowed pre-use tool call once a check is due. Workers without this gate use steering with the same fallback. |
| `checkIn.intervalMs` | Default 120000. Check only when the turn has new activity. Zero keeps just the pull tool. |
| `vocabulary` | Up to 4000 characters of project terms and short meanings or a reference to the project's vocabulary file. |

The Librarian remembers the last 200 distinct pointer identities in the live executor context. The identity includes the Warden, target and location, preserving ranked and sibling sets. Changed wording alone does not resend the same pointer. A queued note has no receipt. An uncertain native write is held out of repeat pushes for the turn. Explicit pulls can ask again. Compaction drops receipts and a fresh session keeps only its own. A receipt establishes delivery, never whether the agent understood or followed the pointer.

A delegated task uses the existing handoff brief. Pass the relevant pointers and scope to the child. A native subagent visible only through its parent's activity has no separate steer handle. New scope questions go back through the parent.

---

## Loop 3: Post-Action — Correctness Checking

Foundry observes the Artificer's tool calls on the native event stream (agent-session's normalized events; no Claude Code hook is involved), holds the turn's guardable calls, and when the turn's tool activity ends runs one correctness check over them through `FlowOrchestrator.postAction` (`packages/foundry/src/agents/flow-orchestrator.ts`) — not a check per call. Guards are trigger-gated per domain: a Warden is asked when a call of the turn matches its triggers, and it sees the whole turn. Separately, the structural tool gate (`packages/foundry/src/turns/tool-gate.ts`) answers the CLI's permission request before a call runs; that is the only thing that denies.

```mermaid
flowchart TB
    TOOL["Artificer makes\na tool call"]
    HOOK["Tool call observed\non the native event stream"]
    CAPTURE["Foundry captures:\ntool name, input, output,\nfiles affected, session state"]

    subgraph GUARDS ["WARDENS (guard mode, parallel, once per turn)"]
        direction TB

        subgraph G1 ["Region Warden — guard"]
            GR1_CACHE[("Warm Cache:\nits region's knowledge.md")]
            GR1_LLM["Fast LLM, under the charter:\nDoes the turn's activity\ncross my region?"]
            GR1_OUT["Finding or NO_COMMENT"]
            GR1_CACHE --> GR1_LLM
            GR1_LLM --> GR1_OUT
        end

        subgraph G2 ["Region Warden (the next region) — guard"]
            GR2_CACHE[("Warm Cache:\nits region's knowledge.md")]
            GR2_LLM["Fast LLM, under the charter"]
            GR2_OUT["Finding or NO_COMMENT"]
            GR2_CACHE --> GR2_LLM
            GR2_LLM --> GR2_OUT
        end
    end

    FINDINGS{"Any findings?"}
    SIGNAL["Emit signal:\ndeferred for writeback"]
    NOTHING["No action needed"]

    TOOL --> HOOK
    HOOK --> CAPTURE
    CAPTURE --> GATE{"Turn ended: did it write,\nedit or run a command?\n(guardTriggers)"}
    GATE -->|"yes"| GUARDS
    GATE -->|"reads only"| NOTHING
    GUARDS --> FINDINGS
    FINDINGS -->|"advisory\n(a pointer)"| SIGNAL
    FINDINGS -->|"all clear"| NOTHING

    style GUARDS fill:#2e1a1a,stroke:#8a4a4a,color:#fff
    style SIGNAL fill:#1a2e1a,stroke:#4a8a4a,color:#fff
```

### Same Wardens, two modes

There's no separate "guard" agent type. The same Wardens that advise pre-message also guard post-action. The Librarian coordinates both modes — deciding what to fire and when.

| | Advise mode (pre-message) | Guard mode (post-action) |
|---|---|---|
| **Runs when** | At each trigger point: every user message, a subagent handoff, a consumed work item, a mid-turn check-in, a milestone, a hand-back | Once when the turn's tool activity ends, if it made a call the Warden's `guardTriggers` name |
| **Input** | User message + warm cache | Tool call observation + warm cache |
| **Output** | Context to inject | Finding (or all-clear) |
| **Urgency** | Bounded by a deadline: a Warden that times out is skipped and the turn proceeds | Non-blocking (async) |
| **Gating** | None: every Warden is asked | Tool call type (writes, edits, commands) |

Guard mode fires once per turn and is trigger-gated: a turn of reads and searches only is not guarded. A turn that makes 50 tool calls, 15 of them file writes, asks each Warden's guard once, over those 15 writes in order, not 15 times (`guard: "per-call"` in settings restores a guard per call).

**Why the guard layer matters:** As a session grows and the context window fills, agents become more random. The guard-mode Wardens don't degrade with session length because they compare tool outputs against their own warm caches — stable, compact, independent of the session's growing context. At message 50, a Warden is comparing against the same region knowledge it had at message 1. The guards are the mechanism that keeps the session aligned as context pressure mounts.

When a Warden in guard mode finds something:

- **Every finding is advisory**: a Warden points and never gives a verdict, so the classify protocol refuses a `critical` severity or a suggested fix.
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
        Agents: Register Librarian\n+ Wardens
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
- First message has full middleware overhead

**Steady state (pre-message overhead: about 1.7 s median warm in the 2026-10-12 measurement; measure with `scripts/measure-decisions.ts`):**
- Caches are warm
- Middleware runs against warm caches (parallel Fast LLM calls)
- Session is already running
- MCP server is ready for pulls
- Guards are watching the tool stream

---

## Complete Decision Reference

Every branching point in the system, who decides, and how. Every Warden is a project's region Warden, one per concept region.

| Decision | Flow role | Agent | Model | Input | Speed |
|----------|----------|-------|-------|-------|-------|
| Does this moment touch my region, and where is it written? | Domain advising | Each region Warden | Fast LLM (Haiku 5.5, a yes confirmed by Sonnet 5.5) | Moment + region knowledge | under the advise deadline |
| Sibling threads relevant? | Domain advising | Herald (not wired) | Fast LLM | Message + thread summaries | — |
| Session needs context mid-work? | Execution (MCP) | `foundry` MCP server | Programmatic | Query + the thread's context layers | ~200ms |
| Did the turn's writes, edits or commands cross my region? | Correctness checking | Each region Warden | Fast LLM | The turn's tool activity + region knowledge | async |
| Which guards fire on this turn? | Correctness checking | FlowOrchestrator | Programmatic | The turn's tool call types against `guardTriggers` | 0ms |
| Push finding or defer? | Correctness checking | Librarian | Not built (everything defers) | Finding severity | — |
| Reconcile signals into thread state | Signal reconciliation | Librarian | Programmatic (rarely Fast LLM) | All signals | ~0ms |
| Layer stale? | System learning | Staleness timer | Programmatic | `lastWarmed + staleness` | 0ms |
| Convention promotion? | System learning | Librarian → human review | Human | Signal frequency + confidence | Async |

---

## Failure Modes

| Flow role | Failure | Impact | Recovery |
|-----------|---------|--------|----------|
| Domain advising | Advise LLM call fails | Missing context injection for that domain | Session proceeds with partial context; MCP available for on-demand pulls; retry in background |
| Domain advising | Layer fails to warm | Domain has empty cache | Domain knows its cache is cold and says so; session relies on MCP + native tools |
| Execution | Artificer (native session) crashes | Work interrupted | Foundry has full observation log; can restart session with context rebuilt from Session Store |
| Execution (MCP) | MCP server unavailable | Session can't pull on-demand context | Session falls back to the native CLI's tools (grep, file read); degraded but functional |
| Correctness checking | Guard LLM call fails | Missed finding for one observation | Other guards still running; that guard retries on next observation; signal emitted so writeback knows |
| Signal reconciliation | Fast LLM unavailable | Reconciliation and advising stall | Fall back to programmatic heuristics; degrade gracefully |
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
- **Warden framework** — shared advise + guard pattern (`packages/foundry/src/agents/warden.ts`, `Warden`), one instance generated per concept region of a project (`packages/foundry/src/agents/region-roster.ts`), never written in settings; instructions and domain knowledge composed by the composition view ([usage-and-context.md](usage-and-context.md)). Decisions run Claude Haiku 5.5 with every Warden of a project held warm in the project's Warden host (`packages/foundry/src/providers/project-warden-hosts.ts`).
- **Guard trigger-gating** — a turn's tool observations are held on its dispatch and reach `FlowOrchestrator.postAction` once when the turn's tool activity ends; it fires each Warden whose triggers name a call of the turn (`guard: per-turn`; `per-call` restores a guard per call).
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
  Guard patterns learned ────────→ Fluid → Formal (Warden caches)
```

**Fluid** — raw signals, corrections, observations. High volume, unstructured. This is where writeback outputs land. The Librarian classifies them.

**Formal** — conventions docs, ADRs, skill definitions. Structured, versioned, attributed. Signals promoted here after batched human review (Oracle `docs/VISION.md` §8). Each entry traces back to the signal that created it.

**Compiled** — the effective context the session receives. Assembled from formal docs, deduplicated, optimized for token efficiency. Immutable snapshots with content hashes for reproducibility.

Every execution is a training step on the corpus. Writeback is the gradient. The corpus pipeline is where the gradient gets applied.

---

*This document is the logical skeleton for Foundry's harness architecture. Implementation PRs should reference specific sections. If a PR can't point to a section here, either the PR is wrong or this document needs updating first.*
