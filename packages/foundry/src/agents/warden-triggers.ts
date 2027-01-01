/**
 * @atlas
 * @kind service
 * @partOf feature:wardens
 */
// ---------------------------------------------------------------------------
// Warden trigger points — the moments the chorus is asked
//
// A project's Wardens run on its hosted Chorus; Foundry asks it at each trigger point, every time
// (no routing, no pre-filter), and each Warden decides under its charter whether it has anything to
// add. NO_COMMENT is the default answer and adds nothing to the thread.
//
//   - `user-message` (`chorus.advise`): on every user message, with what each Warden missed;
//   - `agent-action` (`chorus.guard`): once per turn, over the turn's tool activity in call order (every
//     call `GUARDED_TOOLS` names), when the turn's tool activity ends (Aron, 2026-10-15: one guard per
//     turn, not per tool call; `guard: "per-call"` in settings restores a guard per call). An observed
//     subagent's own turn is guarded the same way, on the subagent's node;
//   - `subagent-spawn` (`chorus.brief`): when the agent hands a task to a subagent, the chorus briefs
//     the handoff from the task text; the brief is journalled on the parent and delivered as a note;
//   - `consumed` (`chorus.consumed`): when the agent takes in a work item (a ticket or spec file it
//     reads, a Linear issue or Notion page it fetches; `chorus.consumed` in a project's settings, off by
//     default). What is said is journalled and rides with the next turn as a note;
//   - `milestone` (`chorus.milestone`): when the agent is about to reach a milestone (open or merge a
//     pull request, publish a package, mark the thread done, change a standing rule file:
//     `turns/milestones.ts`). On Claude it is asked at the call, before it runs (the tool gate's
//     `pre-use`), and what is said rides beside the call as context the model reads, the call itself
//     unchanged; on Codex and Muse, which have no pre-use stage, it is asked when the call is
//     observed and rides the next turn. Wardens comment, they never block the call;
//   - `hand-back` (`chorus.handBack`): when a turn that did work ends, over the message the agent
//     handed back. The turn has already landed, so what is said rides the next turn;
//   - `check-in` (`chorus.checkIn`): when an agent or a native subagent asks (`foundry_check_in`), with
//     its own activity since it last asked. Nothing asks for it on a timer.
// ---------------------------------------------------------------------------

/**
 * The points in a thread where the chorus is asked: user-message → advice, consumed → advice on a work
 * item, agent-action → guard, subagent-spawn → brief, milestone → advice before a milestone call,
 * hand-back → advice on the message a turn handed back.
 */
export type TriggerPoint =
  | 'user-message'
  | 'consumed'
  | 'agent-action'
  | 'subagent-spawn'
  | 'milestone'
  | 'hand-back'
  | 'check-in';

/** The trigger points answered through the advice protocol (snippets, not findings). */
export type AdviceTrigger = Exclude<TriggerPoint, 'agent-action'>;

/** How often the guard fires: once over a turn's whole tool activity (default), or on each tool call. */
export type GuardMode = 'per-turn' | 'per-call';

/** The tools whose calls reach the guard: everything that writes or executes. */
export const GUARDED_TOOLS: ReadonlySet<string> = new Set([
  'file_write',
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'bash',
]);
