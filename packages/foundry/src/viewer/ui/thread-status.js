/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
/**
 * One thread's status, from the fields the viewer already has. Pure: no DOM, no store.
 *
 * The most urgent category wins: red (the last turn failed) › orange (something waits on you) ›
 * green (working) › light yellow (queued) › light blue (done) › neutral (idle, paused) › charcoal
 * (archived). The board's lanes are these categories (`categoryOf`), so a thread is classified once.
 *
 * Inputs:
 *   thread.meta.status       idle | active | waiting | archived (+ legacy completed / done)
 *   thread.meta.agentStatus  { state: 'needs-you' | 'blocked', text } (the agent's set_status)
 *   thread.meta.seenAt       when the owner last looked (epoch ms)
 *   thread.lastTurn          { status, startedAt, completedAt? } (newest live turn)
 *   thread.conversation      { unread, paused, held, members }
 *   prompts                  pending ActionQueue prompts for this thread
 *   thread.backgroundJobsRunning  background jobs the agent left running (shells, monitors)
 *   childrenWorking          true when a child thread (subagent) is working
 */
import { STATES } from './status-icons.js';

/** A thread whose stored status is one of these is closed (archived, completed or done). The one list. */
export const CLOSED_STATUSES = new Set(['archived', 'completed', 'done']);

/** Is the thread (or a stored status) closed? */
export const isClosedThread = (thread) =>
  CLOSED_STATUSES.has(thread?.meta?.status ?? thread?.status ?? '');

/**
 * Is the thread a schedule's run (`meta.scheduledBy`)? Runs live in the Scheduled view, never in Open
 * or the Board; a schedule's newest run reaches Attention and the Board only while it waits on
 * the owner or is stuck (attention.js `promotedRunIds`; Aron, 11-16: "those threads need to not really show up in my
 * open threads… That should be in Scheduled").
 */
export const isScheduledRun = (thread) => Boolean(thread?.meta?.scheduledBy);

/** The orange state a pending prompt stands for. */
export function promptState(prompt) {
  const meta = prompt?.meta ?? {};
  if (meta.conversationFloorRequest) return 'request';
  if (meta.conversationHeld) return 'held';
  if (prompt?.kind === 'approval' || prompt?.kind === 'confirm') return 'approve';
  return 'question';
}

/**
 * @param {{ meta?: { status?: string, setup?: { status?: string } }, lastTurn?: { status?: string },
 *   conversation?: { unread?: number, paused?: unknown, held?: number } }} thread
 * @param {{ prompts?: Array<{ kind?: string, meta?: Record<string, unknown> }>, childrenWorking?: boolean }} [context]
 * @returns {keyof typeof STATES}
 */
/** Is this snooze (a thread's `meta.snooze`) still running? One whose time has passed is not. */
export const snoozeRunning = (snooze, now = Date.now()) =>
  !!snooze && Date.parse(snooze.until) > now;

export function threadState(thread, context = {}) {
  const meta = thread?.meta ?? {};
  const turn = thread?.lastTurn?.status;
  const conversation = thread?.conversation ?? {};
  const prompts = context.prompts ?? [];
  if (CLOSED_STATUSES.has(meta.status ?? '')) return 'archived';
  if (turn === 'failed') return 'error';
  if (prompts.length) return promptState(prompts[0]);
  if ((conversation.held ?? 0) > 0) return 'held';
  if ((conversation.unread ?? 0) > 0) return 'request';
  // What the agent said at hand-back with set_status, while no turn runs: blocked is red, needs-you
  // orange. The owner's next message clears it. A plan outcome marked `you` is not a question: orange
  // is only what needs a decision from him or has an answer to show (Aron, 11-14: threads "sort of
  // like waiting" belong in Open, not Attention).
  if (turn !== 'running' && meta.status !== 'active') {
    if (meta.agentStatus?.state === 'blocked') return 'blocked';
    if (meta.agentStatus?.state === 'needs-you') return 'question';
  }
  // A snooze quiets the calm states; a problem or a request for you still shows.
  if (snoozeRunning(thread?.meta?.snooze)) return 'snoozed';
  if (turn === 'running' || meta.status === 'active') return 'working';
  if (context.childrenWorking) return 'subagents';
  if (backgroundJobsOf(thread) > 0) return 'background';
  if (turn === 'queued') return 'queued';
  if (meta.status === 'waiting' || conversation.paused) return 'paused';
  // A hand-back: a turn completed after the owner last looked (a reply he hasn't read, or a turn the
  // agent started on its own, a Muse cron or goal). Opening the thread clears it. A subagent never
  // arrives: its result goes back to the agent that spawned it, so finished it reads idle (Aron,
  // 11-14: finished subagents kept a done parent in Attention, counted as "active"). A scheduled run
  // never arrives either: its result is listed under its schedule.
  if (
    turn === 'completed' &&
    !meta.spawn &&
    !meta.scheduledBy &&
    (thread.lastTurn?.completedAt ?? 0) > (meta.seenAt ?? 0)
  )
    return 'newarrival';
  // Done: its branch merged, or the agent marked a plan milestone; the owner's next message clears it.
  // A turn that ended and was seen is idle, not done (Aron, 11-16: "Done means something else").
  if (meta.done) return 'done';
  return 'idle';
}

/**
 * The line a thread's state carries, when it has one: a done thread's done text ("Merged into main",
 * a milestone), or what the agent said it waits on or is blocked by. Null: show the state's label.
 */
export function statusText(thread, state) {
  const meta = thread?.meta ?? {};
  if (state === 'done') return meta.done?.text ?? null;
  if (state === 'background') return backgroundJobsLine(thread);
  if (state === 'blocked' && meta.agentStatus?.state === 'blocked') return meta.agentStatus.text;
  if (state === 'question' && meta.agentStatus?.state === 'needs-you') return meta.agentStatus.text;
  return null;
}

/** How many background jobs the thread's agent left running (shells, monitors), from its list row. */
export const backgroundJobsOf = (thread) => thread?.backgroundJobsRunning ?? 0;

/** "2 background jobs running", or null when none run. */
export function backgroundJobsLine(thread) {
  const count = backgroundJobsOf(thread);
  if (!count) return null;
  return `${count} background job${count === 1 ? '' : 's'} running`;
}

/** The colour category of a state: red, orange, green, yellow, blue, neutral, charcoal. */
export const categoryOf = (state) => STATES[state]?.cat ?? 'idle';

/**
 * The thread a row nests under: only a subagent nests (it carries `meta.spawn`, set where the
 * executor spawned it). A thread a person started from another one ("start another thread",
 * fork) keeps `parentThreadId` for Plan's link but lists flat.
 */
export function subagentParentOf(meta) {
  return meta?.spawn && meta.parentThreadId ? meta.parentThreadId : null;
}
