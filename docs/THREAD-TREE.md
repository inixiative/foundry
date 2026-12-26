# Thread tree: stitching and the audit log

> **APPROVED by Aron (2026-10-14), with the answers recorded under each spec's open questions.** A is built (§A.8). B was built (#72) and cut down on 2026-12-21: Wardens run only on the hosted Chorus (R-2026-12-21-06), so Foundry composes nothing for them, and the composition versions went with that. Spec C (Wardens pre-started inside a thread's own process) was superseded on 2026-11-03 and its text removed on 2026-12-21; git history keeps it.

**Cited designs.** `SUBAGENTS.md` and the FEEDBACK-LOOP L-sections cited below are design docs in Oracle (`docs/foundry/reference/SUBAGENTS.md`, `docs/foundry/FEEDBACK-LOOP.md`).

**Basis.** Foundry `origin/main` `0025354`; agent-session `feat/claude-subagent-prestart` (`fbb2cda`, PR #13); Archive `origin/main` `83bced1` (0.17.0); template `main`; Claude Code 2.1.296; codex-cli 0.155.1. Path prefixes are the same as [reference/SUBAGENTS.md](reference/SUBAGENTS.md): Foundry paths are written in full; `as/` = agent-session `src`, `ar/` = Archive `src`, `tp/` = template. Anything not checked in code or run live is marked **[unverified]**.

**How the three fit together.**

```mermaid
flowchart TB
  subgraph P["Native session"]
    M["Main thread"] --> S1["Subagent"]
    S1 --> S2["Sub-subagent"]
  end
  M & S1 & S2 -- "stream frames: task_started, parent_tool_use_id" --> F["Foundry"]
  F -- "one chorus.* call per moment" --> W["Hosted Chorus"]
  W -- "each Warden's answer" --> F
  F -- "reduced Warden entries (spec A)" --> J["Journal"]
  F -- "changes to settings, prompts and role files (spec B)" --> L["Audit log"]
  J -- "one snapshot per node, linked by lineage (spec A)" --> A["Archive"]
```

- **Spec A** says what Foundry writes to Archive for that tree, and that a Warden call is a small entry, not a copy of its input.
- **Spec B** is the audit log: who changed a setting, a prompt or a role file, when and why.

---

# A. Thread-tree stitching into Archive

## A.1 Spec

A Foundry thread is the root of a tree. Each **node** is one conversation: the main thread, or a subagent at any depth (native Claude `Agent`/`Task`, a Codex sub-agent, or a Foundry child thread from [SUBAGENTS.md](reference/SUBAGENTS.md) §3). Each node archives as **its own Archive session**, linked to its parent. A **middleware call** (a Warden's advice, guard or review) is not a node. It is a **reduced entry inside the node it wrapped**: its state and its result, never the message it was sent.

**Foundry writes the links.** The native stream carries the whole tree, so Archive never has to guess: a subagent's `task_started` frame carries `task_id`, `tool_use_id`, `spawn_depth` and `subagent_type`, and the assistant frame that issued the spawn carries the spawner's `parent_tool_use_id` (verified live). Today agent-session's main-session path drops those frames, so carrying them through is a prerequisite (A.2). During a turn, the journal keeps the full phase rows the viewer and the replay need. When the turn ends, Foundry **compacts**: it appends one new, immutable `middleware-reduced` row per middleware call of that turn. Raw rows are never rewritten. On start, it compacts any earlier turn left without reduced rows. Archive capture sends the reduced rows, never the raw ones, and the raw rows age out under a local retention setting.

**Why it matters.** Locally the content store already keeps each distinct composed text once (`packages/foundry/src/persistence/journal-content.ts`), so the saving is in **Archive**. Capturing phase rows whole would re-send and store every chorus call's full input in every revision.

"Stitched into one artifact" means Archive **reads** the tree as one artifact (`tree <rootSessionId>`, with retention keeping the tree as one unit). It does not mean one giant snapshot (see A.6, question 1).

## A.2 What exists, and what this changes

| Today | Where | This spec |
|---|---|---|
| Archive's lineage: `{kind: subagent\|fork, parentSessionId, agentType?, agentName?, description?, toolUseId?, depth?}`, stored only in the snapshot JSON. | `ar/index.ts:44-52` | Adds `rootSessionId` and `parentEntryId`. |
| The collector sets `parentSessionId` to the **root** session even for a sub-subagent; `meta.json` only gives `spawnDepth`. | `ar/import.ts:158-168` | Foundry-written nodes carry the real parent. |
| Lineage and runtime are computed but not emitted: 81a317c holds them until receivers run ≥0.14.0. | `ar` 81a317c | Prerequisite: lift the hold (COORDINATION item 2), and do it once, together with this spec's own schema additions. |
| A Codex sub-agent rollout replays the parent's history, which is then archived and searchable under the child too. | `ar/import.ts:130-132` | Foundry-written Codex children hold only their own items. |
| Foundry captures one snapshot per journal thread. Phase rows go in whole, "request context included". | `packages/foundry/src/archives/capture.ts:165-173` | Phase rows become reduced entries. |
| Advice and guard rows carry `segments.{instructions, domainKnowledge, threadKnowledge}` as full text, plus `request.messages`, the exact provider input. | `packages/foundry/src/agents/flow-orchestrator.ts:636-698` | Since 2026-12-21 a row holds the one `chorus.*` request as sent and each Warden's answer; Foundry holds no composed Warden text. |
| SUBAGENTS.md proposes `handoff` / `handoff-return` phase rows and `ThreadMeta.{parentTurnId, spawn, depth}`. | Oracle `docs/foundry/reference/SUBAGENTS.md` §4 | Reused unchanged. This spec only says how they reach Archive. |
| **Prerequisite.** agent-session's main-session path ignores `task_started` and `parent_tool_use_id`: only `as/claude-subagents.ts:1049` reads task frames. Codex collab items become `unsupported` (`as/codex-session.ts:1803`). | agent-session | SUBAGENTS.md §8 step 1, plus Codex `collabAgentToolCall` support, land first. |
| FEEDBACK-LOOP L5 exposure searched the text in advice and guard rows. | Foundry | Removed 2026-12-21: a Warden's context is the hosted Chorus's, so Foundry counts no exposure. |
| Archive RETENTION.md §3.3 proposes `lineage {kind: subagent \| handoff \| fork, parentKey, …}`. The shipped schema uses `parentSessionId`. | `archive/docs/RETENTION.md` | Amend RETENTION to the shape below. Keep the shipped `parentSessionId` (receivers ≥0.14 already parse it); `handoff` is A.7 question 6. |

## A.3 Record shapes

**Lineage** (Archive, additive to `archiveLineageSchema`):

```ts
lineage: {
  kind: 'subagent' | 'fork';
  parentSessionId: string;     // the parent NODE's Archive sessionId (not always the root)
  rootSessionId?: string;      // subagent only: the main thread's sessionId (a main thread has no lineage; a fork has no rootSessionId)
  parentEntryId?: string;      // subagent: the parent's `phase:<handoffId>` row; fork: the cut entry (message id or `phase:<ref>`)
  toolUseId?: string;          // native tool_use id of the spawn
  agentType?: string;  agentName?: string;  description?: string;
  depth?: number;              // 1 = child of the root
}
```

**One id scheme.** Every node is a Foundry thread, observed native children included (SUBAGENTS.md §4.1), and its `sessionId` is its thread id. The native ids (`task_id`, Claude's `agent-<id>`, the Codex child thread id) go in `spawn.nativeTaskId` and in the snapshot's `references`, which is how the collector recognises a transcript Foundry has claimed. Archive keys stay `sha256([sourceId, source, sessionId])` (`ar/index.ts:106-111`), so a parent's key is computed from `parentSessionId`.

**Reduced middleware entry** (one Archive entry, inside the node it wrapped):

```ts
{
  id: `mw:${callId}`,
  turnId,                                    // the node's turn
  kind: 'event',                             // A.6 question 3: or a new 'middleware' kind
  sourceRef: `middleware:${callId}`,
  timestamp,                                 // when it settled
  model, effort,                             // what served it
  text: JSON.stringify({
    role: 'conventions',                     // the Warden's domain; 'chorus' for a call that brought nothing back
    trigger: 'user-message' | 'agent-action' | 'subagent-spawn' | …,  // TriggerPoint (packages/foundry/src/agents/warden-triggers.ts)
    wraps: 'turn:<id> for a message or a turn\'s actions, a tool call id (guard: per-call), handoff:<child> for a brief',
    outcome: 'answered:spoke',               // foundry-core callOutcomeLabel; 'unanswered:<kind>' for a call that brought nothing back
    result: ['snippets or notes'] | null,    // snippets (advice) or notes (guard); null when it had nothing to add
    reason?: 'why it was not sent or failed, in words',
    state: { rosterRevision },               // the Chorus roster the answer came from; for an unanswered call, its operation and domains
  }),
}
```

The entry is about 0.5–1 KB. The message the Warden received is **not** in it: that is the node's own entry named by `wraps`. What the Warden knew is the hosted Chorus's record, found by the roster revision.

**A tool-gate decision** (structural allow/deny) is not reduced: only `advice`, `guard-request`, and `guard-outcome` are in `RAW_MIDDLEWARE_PHASES`, so gate rows stay raw (see §A.8).

## A.4 Who writes what, and when

| When | Who | What |
|---|---|---|
| During a turn | Foundry, as today | Full phase rows in `session_phase` (`packages/foundry/src/persistence/local-session-store.ts`). They feed the live viewer (`flow:<thread>`) and the per-turn detail. No change. |
| A native spawn is seen (`task_started`) | Foundry | Starts an observed child node in the journal: SUBAGENTS.md §4.1 `ThreadMeta` with `parentThreadId`, `parentTurnId`, `spawn.{via, toolCallId, nativeTaskId}`, `depth`, plus the `handoff` row (§4.2). Parent attribution: the spawn's `tool_use` sits in an assistant frame whose `parent_tool_use_id` is the spawner's own spawn (null = the main thread). |
| The turn ends (`completed`, `failed`) | Foundry, in the same journal transaction that seals the turn | **Compaction.** It appends one `middleware-reduced` phase row per middleware call of the turn, holding the A.3 shape. Existing rows are immutable and their checksums still verify (`packages/foundry/src/persistence/local-session-store.ts:1054`). |
| Foundry starts | Foundry | Writes reduced rows for any turn that has none, `interrupted` turns included. The raw rows stay, because an interrupted outcome still has to be checked. This is the "or at the start of each request" half. |
| Raw rows older than `journal.rawMiddlewareDays` (default 30) | Foundry retention | Deletes raw `advice` / `guard-*` rows that already have a reduced row, and releases the content they alone referenced. Deleting is retention; it is not a rewrite. |
| After compaction | `ArchiveCapture` (`packages/foundry/src/archives/capture.ts`) | One snapshot per node: its messages, tools and native evidence as today, plus reduced entries in place of raw middleware rows, plus `lineage`. A main thread's snapshot carries no `lineage`; child snapshots carry `rootSessionId` pointing to the root, and forks carry `kind: 'fork'` without `rootSessionId`. A child changing never re-captures its parent. |
| Claim | Foundry → Archive | Foundry claims each session in its tree as a **lease**, not a permanent lock: `{sessionIds (native ids), claimant: foundry sourceId, expiresAt}`. Foundry renews the lease while the thread is live (lease 10 min, renewed every 2 min). When Foundry has written the stitched snapshot covering a native session, it marks that session's claim `fulfilled` (it names the Foundry archive key). |
| Collector | Archive | Skips a claimed native transcript only while its lease is live, or once the claim is `fulfilled`. If a lease lapses without being fulfilled (Foundry crashed mid-thread), the collector captures the raw session as a fallback: "Archive keeps every session" is a standing rule. If Foundry later fulfils that claim, the fallback archive is tagged `superseded-by:<foundry key>` and kept; retention may prune it. |
| Read | Archive | `tree(rootSessionId)` returns the root and every descendant, ordered by `parentEntryId`. Retention treats the tree as one unit, as RETENTION.md §4 already proposes. |

## A.5 Test cases

Real `LocalSessionStore`, a real local Archive (Compose test DB), cassettes for the native stream. No mocks of Foundry internals.

1. **Depth.** Main thread → subagent A → sub-subagent B. Three snapshots. B's `parentSessionId` is A's, not the root's. A and B carry the root's `rootSessionId` (the root itself has no `lineage`). `tree(root)` returns root, A, B in spawn order.
2. **Reduced entry.** A turn with 6 Wardens (4 `NO_COMMENT`, 2 contribute). After the turn ends, the node's snapshot has 6 `mw:` entries. None contains a `messages` key. Each is under 2 KB. The 2 contributions carry their result text.
3. **NO_COMMENT is recorded.** A `no-comment` entry is present with `result: null`. The silence rate needs the denominator.
4. **Compaction timing.**
   - Before the turn ends, there is no `middleware-reduced` row, and capture holds no `mw:` entry for the turn.
   - After it ends, there is one reduced row per call, every raw row still passes its checksum, and the turn detail route shows both.
   - After `rawMiddlewareDays`, the raw rows are gone, the reduced rows remain, and `session_content` no longer holds text that only they referenced.
5. **Restart.** Kill Foundry mid-turn. On start, the `interrupted` turn gets reduced rows before the first capture, and its raw rows are kept.
5a. **An unanswered call is one entry.** A turn whose chorus call was refused has one `mw:` entry, role `chorus`, naming the operation and the reason, and no entry per Warden.
6. **A child's Wardens attach to the child.** A guard on sub-subagent B's tool call is an entry in B's snapshot, not A's or the root's.
7. **Codex child.** A Codex sub-agent (collab `spawnAgent`) archives with only its own items. Search for a phrase from the parent finds the parent only.
8. **Collector does not double-archive.** The collector watches the same `CLAUDE_CONFIG_DIR`, and the fixture is a Foundry thread with 1 real subagent. Archive ends up with 2 sessions, both `source: foundry` (root and child) and both written by Foundry. It has 0 `claude-code` sessions for this thread.
8a. **Crash and lapse.** Foundry claims a thread with a 10-minute lease, then is killed before capture. While the lease is live, the collector skips the transcript. After it lapses, the collector captures the raw `claude-code` session as a fallback. Foundry restarts, writes the stitched snapshot and fulfils the claim. Archive now holds both: the fallback is tagged `superseded-by`, and nothing is lost at any point.
9. **Idempotent.** Re-capturing an unchanged node returns `changed: false` (same digest).
10. **Retention.** Pinning the root keeps every descendant. Pruning a stale child keeps a stub with its lineage, so the tree does not break.

## A.6 Original intent

Aron, 2026-10-12: *"The Warden's input and output are obviously stored... If we could compact some of that at the end of each request or at the start of each request, just the right thing: it doesn't need the message it received. It needs its state and its result, sort of a reduced version, and that needs to be part of the thread. It needs to be stitched into the thread for recording purposes so you can track it. Subagents also need to be stitched. I mean they're their own threads but they need to be tied somehow. Again this is a tree. This can go fairly deep. Subagents can spawn subagents and they can all have middleware around them."*

Also: *"I think the Foundry needs to tie those things together somehow. If it's doing the thing, the Foundry should be injecting that into the archive somehow or working with Archive to provide that."* And from 2026-10-12, 00:24: *"I want to be able to see the sub-agents and their runs and all this stuff. All this stuff needs to be interrogatable."*

## A.7 Open questions

1. **"One artifact": one stitched snapshot, or linked snapshots read as one?** I recommend linked snapshots plus a `tree` read. Archive stores a full new revision on every change: superseded revisions are already about 90% of storage (RETENTION.md). One tree snapshot would re-write the whole tree whenever any node changed. It would also hit the 50,000-entry snapshot cap on long threads.
2. **DECIDED (Aron, 2026-10-14): Foundry records.** *"If Foundry is handling it, it should do it, because it does all this compositional stuff."* Foundry claims a thread and every session in its tree with a **lease** (coordinator, 2026-10-14: a lease, not a permanent lock). Archive's collector skips a claimed session only while the lease is live or once the claim is fulfilled. A lapsed claim falls back to raw capture (A.4, test 8a). Foundry writes the stitched version using Archive's primitives. The original question: who archives a Foundry-driven native session? I recommended Foundry alone, with the collector skipping any session Foundry has claimed. Foundry would claim by session id, or by Foundry running natives under its own `CLAUDE_CONFIG_DIR` per integration, which Kingdom's subscription pools already require. The alternative is that both write and Archive links them.
3. **A new entry kind `middleware`**, or `event` with a `middleware:` sourceRef? A new kind is cleaner to filter and search. It is one more strict-schema change that receivers must take first.
4. **DECIDED (Aron, 2026-10-14): a setting, default 30 days.** `journal.rawMiddlewareDays` controls how long the journal keeps raw middleware rows. Archive gets only reduced entries from the start.
5. **Gate decisions:** reduce them like Warden calls (proposed), or keep them full? They are small already.
6. **Lineage `kind: 'handoff'`** (RETENTION.md §3.3): is it needed for Foundry child threads (`foundry_delegate`), or is `subagent` with `spawn.via` enough?

---

## A.8 As built (2026-10-15)

**Observed subagents** (agent-session 0.6.5 passes subagent frames through):
- Every subagent event carries `parentToolUseId`, plus a `subagent` lifecycle, and sits outside every admission. The executor's provider hands these events to its subagent observers (`SessionBackedProvider.observeSubagents`) instead of dropping them.
- `SubagentRecorder` (`packages/foundry/src/turns/subagents.ts`) makes each run a child thread. Its `ThreadMeta` carries `parentThreadId`, `parentTurnId`, `depth` and `spawn {via, toolCallId, nativeTaskId, agentType, handoffId, observed}`.
- The parent is the real one: the subagent that issued the spawn (found by `parentTaskId`, or by the spawning call seen in that subagent's stream), else the main thread.
- The parent journals a `handoff` row (the task's hash and excerpt, `composition: null`, `observed: true`) and a `handoff-return` row (outcome, the answer's excerpt, usage).
- The child holds its own activity as an observed turn: the task as the user message, its native events, and its answer.
- A Codex child turn ends on its lifecycle update, and a later child turn opens a new turn.
- Observed children appear in the viewer, under their parent. They are never dispatched to, and carry no runtime and no Wardens of their own — the root thread's chorus briefs the handoff (`onSpawn`) and guards each child turn when it ends (`observeTool`, `onTurnEnd`), journaling on the child's node.

**Compaction and retention:**
- `completeTurn` and `failTurn` append one `middleware-reduced` row per middleware call of the turn: each Warden's advice, each Warden's guard check, and each call that brought nothing back (`packages/foundry/src/archives/reduced-middleware.ts`). Each row has the A.3 shape.
- Raw rows are immutable, and their checksums still verify.
- On start, `compactClosedTurns` reduces every closed turn that has middleware rows newer than its reduced rows, `interrupted` turns included. That covers a late guard outcome too.
- `journal.rawMiddlewareDays` (default 30, a setting) controls `pruneRawMiddleware`. It deletes raw rows of closed, reduced turns once they are older than the window, then sweeps journal content nothing references. It runs on start and every 6 hours.
- Gate rows stay raw: they are small and carry no composed input.

**Capture:**
- Archive gets reduced entries (`mw:<call id>`, `middleware:<call id>`, with model when Chorus named one) and never the raw middleware rows.
- A child thread's snapshot carries `lineage {kind: subagent, parentSessionId, rootSessionId, parentEntryId: phase:<handoff id>, toolUseId, agentType, description, depth}`.

**Claims** (Archive 0.20.0, Archive #16):
- Capture holds a lease on the native sessions behind a thread before writing it: the executor's Claude session id or Codex thread id, plus an observed Codex child's own thread. The lease runs 10 minutes and is renewed every 2 minutes while the thread has an open turn.
- After writing, capture fulfils the claim with the archive it wrote, so the collector leaves those transcripts alone.
- A crash lets the lease lapse, and the collector then captures the raw transcript (Archive #16 tests the lapse).
- An Archive without the claim routes answers 404, and capture goes on unclaimed.

**Release order:**
- Archive 0.20.0 must be published and blessed, and Kingdom and every hosted Archive must run it, before this ships.
- Lineage `rootSessionId` and `parentEntryId` are refused by a 0.19 receiver's strict schema.

# B. The audit log

Every change made through Foundry to its settings definitions, an agent's prompt, a role file (a line feedback wrote) or the keychain is one line in `<configDir>/audit.jsonl` (`packages/foundry/src/audit/audit-log.ts`): the subject, the text or definition before and after, the actor and the cause. It is a file, not a journal table, because the running Foundry holds the journal database exclusively while CLIs also edit settings, and every writer must reach the one log.

```ts
interface SourceVersion {
  id: string;                 // uuidv7: time-ordered, like the template's AuditLog ids
  subject: string;            // 'agent:<id>' | 'layer:<id>' | 'source:<id>' | 'provider:<id>' | 'project:<id>' |
                              // 'settings:<key>' | 'prompt:agent:<id>' | 'file:<realpath>' | 'keychain:<name>'
  action: 'create' | 'update' | 'delete';
  beforeHash: string | null;  // = the previous row's afterHash
  afterHash: string | null;
  actor: { kind: 'user' | 'feedback' | 'agent' | 'external'; id?: string };
  cause: { feedbackItemId?; changeId?; settingsRevision?; detected?: 'on-read' };
  createdAt: number;
}
```

- **Settings.** `ConfigStore` writes the rows in the same step as the config; `ConfigStore.history()` and `GET /api/settings/history` read them. A hand edit of settings.json is `external`, `detected: on-read`.
- **Feedback.** `apply` and `revert` each write a version of the role file (`actor: feedback`, `cause: {feedbackItemId, changeId}`), and the `feedback-apply` row names that version. Neither deletes history.
- **Rows without their text** are kept in memory; `AuditLog.text(id)` reads the text from the file.

**What was removed (2026-12-21).** Until then a Warden call also recorded *composition versions*: which source versions its instructions and domain knowledge were built from, so the exact text could be rebuilt later. Foundry no longer composes a Warden's context; the hosted Chorus does, and each answer names the roster revision it came from.

## Original intent

Aron, 2026-10-12, 22:38: *"Whatever we're doing for the history of an agent prompt should probably have an audit system. I know we didn't build Foundry really well so we can't just bring over the one from the template but it'd be nice to not save that. Just save a snap: what was the instruction at this time and what was the state of the project, or all the timestamps, so you can recompose that. This will save just a lot of storage space but requires having a real audit system for these things when they change."*

At 22:40: *"It's more that there's that composition of the three slices. The first two are slow-moving and can have an audit trail. The last one needs to be stored raw, I think. All those first two, in all their slices, should get an audit, I think, probably inspired by the template audit system."*

And on provenance, 2026-10-12, 00:44: *"Okay your feedback, and then what warden or wardens did this get routed to? What was the change to their instructions and/or domain knowledge? How are we using that?"*
