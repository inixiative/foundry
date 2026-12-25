# Scheduler

Schedules get work running on a timer: each run starts a new thread with the schedule's prompt as its first message, and that thread runs to completion on its own. Aron, 2026-11-14: "Things that are running on a schedule can definitely, whatever that's doing, run completely. I should be able to go see past runs of the schedule. It should show up in attention if it needs to… It's just a way of getting things running on a schedule."

Code: `packages/foundry/src/scheduler/` (`types.ts`, `due.ts`, `scheduler.ts`, `agent-tools.ts`, `draft-asks.ts`), the API in `packages/foundry/src/viewer/routes/schedules.ts`, the viewer's Scheduled view in `packages/foundry/src/viewer/ui/schedules.js`.

## Schedules are local

A schedule lives in this Foundry's settings (`.foundry/settings.json`): `scheduler.schedules` at the top level for Global and the scopes, `projects[id].scheduler.schedules` for a project. A repository's committed `.foundry/project.json` may not hold one; it is refused by name. Why: a schedule spends its owner's capacity on its owner's machine, so a teammate cloning a repo should never inherit someone else's timers (decision 2026-11-14, `docs/rules/foundry-harness.md` in the org repo).

Every edit goes through `ConfigStore.update`, so it is validated, persisted and audited in `.foundry/audit.jsonl` like any settings change. An edit made from the viewer is the owner's; one an agent made with its tools is recorded with actor `thread:<id>`, the thread that made it.

## A schedule

| Field | Meaning |
|---|---|
| `id` | lowercase slug, unique across this Foundry; run ids and the history key on it |
| `name` | what it does; runs are named `<name> · <date>` |
| `prompt` | the first message of each run's thread, written for an agent with no memory of where it was set |
| `when` | `{every: "15m" \| "2h" \| "1d"}`, `{cron: "m h dom mon dow", tz?}`, or `{at: ISO time}` once. Runs are at least 5m apart: an `every` under 5m is refused, and so is a cron whose sampled firings fall closer, or that never fires (`0 0 30 2 *`) |
| `worker`, `role`, `model`, `effort` | what runs start on; absent, the Where's defaults |
| `scope` | top-level only: `forge` or `feedback`, so runs are Forge Master or Feedback threads |
| `paused` | kept but not running |
| `since` | Foundry's: due times count from here |
| `draft` | Foundry's: an agent proposed it and the owner has not accepted it (`{threadId}` of the proposer) |

**Where** is the project, Global, or a scope, the same choice as the New thread picker's Where. A run thread is made by the same `createThread` path as `POST /api/threads`, so it gets that Where's worker, role and composition.

## When a schedule runs

The scheduler checks every 15 seconds (`makeUnrefInterval`), and once when the daemon starts. For each schedule that is on (not paused, not a draft, its project enabled and not archived):

- **Due times count from `since`.** `since` resets when a schedule is made, when its `when` changes, when it is resumed, and when a draft is accepted, so nothing it missed while off runs afterwards. A project turned off and on again in settings counts from when it came back on, for the same reason.
- **Exactly once per due time.** Each due time is claimed in the journal's `scheduler_runs` table (`schedule:<id>:<dueAt>`) before its thread is started; a claimed id is never started again, across ticks and restarts.
- **Missed while Foundry was off.** A recurring schedule runs once, at its latest due time, and its run records how many earlier due times it caught up on (counted up to 1000; past that it says "at least"). A once-only (`at`) schedule runs if it is under an hour late (`ONCE_GRACE_MS`), and is otherwise recorded as skipped (missed).
- **Overlap.** If the previous run's thread still has a turn queued or running, the new due time is recorded as skipped (overlap). It is never queued behind it. The previous run is the latest one that made a thread, however many due times were skipped since; a run's thread is noted as soon as it is made, so a run that failed after making it still counts.
- **Run now** starts a run by hand at any time, including when the schedule is paused (`schedule:<id>:now:<ts>`). It is never allowed on a draft.

Each run records `started` (with its thread), `skipped` or `failed`, with the reason. The history stays after a schedule is removed, and `GET /api/schedules/:id/runs` still serves it.

## A run is an ordinary thread

The run's first turn carries a schedule origin (`TurnOrigin.schedule`). Because of that origin:
- the prompt is not wrapped as an outside member's post (it is the owner's, set ahead of time);
- Foundry prefixes the message with "Scheduled run of <name>", so the schedule's prompt need not say it, and it shows as "Scheduled run" in the conversation (`meta.scheduledRun`);
- the thread header carries a "scheduled · <name>" pill (`meta.scheduledBy`) that opens the schedule.

From there it works like any thread: it works to completion, asks with `set_status needs-you` when it needs a decision, and can be opened, steered or archived. It is listed differently, because the schedule is the long-running process and each run one pass of it (Aron, 2026-11-16: "those threads need to not really show up in my open threads… That should be in Scheduled. They're cluttering things"; 2026-11-29: "I should be able to look at the scheduler and see less about individual runs… and more about processes that I'm trying to interact with over a long timescale"):

- **Never in Open.** Open, its count, a scope's page and a machine's thread counts leave runs out (`isScheduledRun`, `meta.scheduledBy`).
- **Under Scheduled.** Runs are reached from their schedule's card in the Scheduled view: its health strip and its past runs, finished ones included.
- **Promoted while it needs you.** An open run joins Attention and the Board while it waits on the owner (needs-you, blocked, failed or interrupted, a prompt), read live from the thread, or while its schedule is stuck behind it (`unhealthy: 'stuck-overlap'`) (`promotedRunIds`, `packages/foundry/src/viewer/ui/attention.js`). A finished run's answer is not an unread hand-back, so it reads done and stays out. A run that could not start has no thread, so it shows only under Needs you in the Scheduled view.
- **A restart doesn't end a run that waits on a background command.** Restarting Foundry stops the command, so the run's agent is resumed after the boot and told which commands stopped (`TurnService.holdQueuedForRestart`). Why: on 2026-12-24 a restart killed a release train a run had left in the background; the run was recorded as clean and nobody was told.
- **Archived once it finishes** (Aron, 2026-11-29: "archive on settle seems pretty good. You can read them if you need to"). On every tick the scheduler archives each run thread that is not busy (a turn or a background job running) (`archiveFinishedRuns`, through `thread:archive`). A run that still asks stays open while it is the schedule's newest or the owner has replied in it, unless its schedule was removed; any other run is archived once it finishes. A run open in a viewer, or whose last turn was the owner's and ended under 30 minutes ago, is left for a later tick. A run that starts or stops asking is pushed to the viewer on the next tick. An archived run stays readable from the strip and past runs, and a message to it reopens it.
- **Its result is its status text.** A card shows what the newest run came to: the text of its `set_status`, else its last reply (cut to 500 characters). The schedules skill tells every run to set a status before it hands back.

A run's turn is not the owner's own instruction (`ConversationService.ownerInstructed` is false), so anything a run asks for that needs the owner's word, a new schedule included, waits for him.

## Agents and schedules

An agent has three tools on the thread's record (Foundry's own, never asking for approval):

- `set_schedule` makes or replaces a schedule.
- `remove_schedule` removes one.
- `list_schedules` lists them all.

The rule (Aron, 2026-11-14): "If you tell an agent to do a schedule, it should do it. If it decides to do a schedule on its own, then it should prompt you."

- In a turn the owner's own message opened, with no other party's words taken in, the schedule is made at once.
- Otherwise it is saved as a **draft**:
  - A draft never runs.
  - The proposing thread asks the owner **Accept or Reject**, as a structural prompt through the action queue (`DraftAsks`, the same prompt every confirmation uses), so it shows in Attention. The agent's own status is left alone. The Scheduled button counts it.
  - The owner answers the prompt, or accepts in the Scheduled view, or saves it from the edit form, and it runs from then on. Accepting or removing it anywhere withdraws the prompt; renaming the draft asks again, and an answer to the old prompt does nothing.
  - Reject removes it.
  - The prompts are rebuilt from settings at start and on every settings change, so a draft whose thread is archived or gone is not asked; it still waits in the Scheduled view.
- A live schedule is changed or removed only on the owner's instruction. An agent may change or remove its own draft.

## The Scheduled view

Scheduled is a workspace view beside Threads, Board and Watchtower (its button in the header, ⌥D, the palette's `scheduled`). Its button counts drafts and schedules that need you. The view lists schedules as processes, never as a list of runs:

- **Needs you**: schedules whose newest run waits on the owner, whose last run could not start (`unhealthy: 'start-failed'`), or that are stuck behind one run still working past three due times in a row (`STUCK_OVERLAP_RUNS`, `unhealthy: 'stuck-overlap'`). Each card says why.
- **Schedules**: the rest, live or paused.
- **Drafts**: an agent's proposals waiting for Accept.
- **Loops**: every open thread running a loop (`meta.loop`), across projects.

A card shows its Where, its time, its next run or why it has none (paused, a draft), what the newest run came to, and a health strip: one cell per recent run (up to `HEALTH_RUNS`, 20), coloured clean, asked, failed or skipped, each opening its run's thread, with the current streak beside it. Opening a card shows:
- its prompt;
- Run now, Pause or Resume, Edit, and Remove (Accept and Reject on a draft);
- its past runs, each with its outcome, reason and a link to its thread.

\+ New schedule opens the same form. The list is the `schedules` data stream (a snapshot, then the full list on every change).

## API

All behind the viewer's operator authentication; every call is the owner's.

| Route | Does |
|---|---|
| `GET /api/schedules` | every schedule with `where`, `nextDueAt`, `lastRun`, `health` (newest runs first), `latest` (the newest run's thread: `threadId`, `open`, `asking`, `text`, `streak`), `unhealthy` and `version` |
| `GET /api/schedules/:id/runs?limit=` | its runs, newest first (default 50, at most 500) |
| `PUT /api/schedules/:id` | `{schedule, where}`: make or replace; never a draft |
| `DELETE /api/schedules/:id` | remove; runs stay |
| `POST /api/schedules/:id/pause` | `{paused}` |
| `POST /api/schedules/:id/accept` | `{version}`: accept a draft |
| `POST /api/schedules/:id/run` | run now |

## Budgets

Foundry never checks a budget ahead of a run. A run makes its requests like any thread, routed through the Signets this Foundry holds for that actor and project, and Kingdom applies the budget when the request is made. A refused request fails the run like any turn. Why (Aron, 2026-11-14): "Budget should be processed at the time of Kingdom… It's just going to try to make a request"; Foundry cannot know a budget's state, Kingdom can.

## Not built yet

- **Triggers** (a run started by a Kingdom integration event instead of a time) wait on the Signet event stream reaching a release. A trigger answers events as they arrive and never catches up on ones missed while its stream was down (Aron, 2026-11-14: "That would be more of a different ask").
