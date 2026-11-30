/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
/**
 * One "needs you" definition everywhere (design review 11-02): per top-level thread, red (can't
 * proceed) over orange (needs you) over its own colour. Shown as an orange count and a red count side
 * by side, never one mixed number: the rail's pane heads, the top bar's Open pill and the Board button
 * all read it. A top-level thread's colour is its own: a subagent's failures and answers go to the
 * agent that spawned it, not to you (Aron, 11-14). A subagent that does need you raises its approval
 * or question on the top-level thread's own id (the tool gate is bound to the session), so that
 * thread turns orange by itself.
 */
import { html } from './lib.js';
import { allThreads, schedules } from './store.js';
import { categoryOf, isClosedThread, isScheduledRun } from './thread-status.js';
import { nodeState, threadTree } from './thread-tree.js';

/** A root's colour category: its own; subagents never add to it. */
export const effectiveCategory = (node) => categoryOf(nodeState(node));

/**
 * The run threads the thread views show: an open run that needs the owner now by its own live state
 * (a question, an approval, an error, `needs-you` or `blocked`), and a schedule's newest run while
 * the scheduler says it asks something or the schedule is stuck behind it. Every other run lives
 * under Scheduled (Aron, 2026-11-29: "I should be able to look at the scheduler and see less about
 * individual runs… and more about processes that I'm trying to interact with over a long
 * timescale").
 */
export const promotedRunIds = () => {
  const openRuns = allThreads.value.filter((t) => isScheduledRun(t) && !isClosedThread(t));
  const open = new Set(openRuns.map((t) => t.threadId));
  const asked = schedules.value.flatMap(({ latest, unhealthy }) =>
    latest?.open && open.has(latest.threadId) && (latest.asking || unhealthy === 'stuck-overlap')
      ? [latest.threadId]
      : [],
  );
  const live = threadTree(openRuns)
    .filter(needsOwner)
    .map((node) => node.id);
  return new Set([...asked, ...live]);
};

/** Is this thread one the thread views list: not a schedule's run, or its promoted newest run? */
export const listedInThreadViews = (thread, promoted = promotedRunIds()) =>
  !isScheduledRun(thread) || promoted.has(thread.threadId);

/** Open top-level threads (subagents fold into their parent), a schedule's promoted run included. */
export const openRoots = () => {
  const promoted = promotedRunIds();
  return threadTree(
    allThreads.value.filter((t) => !isClosedThread(t) && listedInThreadViews(t, promoted)),
  );
};

/** Open's threads: open top-level threads that are not a schedule's run (those live under Scheduled). */
export const openListRoots = () => openRoots().filter((node) => !isScheduledRun(node));

/** Does this node need the owner (red or orange)? */
export const needsOwner = (node) => ['problem', 'attention'].includes(effectiveCategory(node));

/** { needs, red } over top-level nodes. */
export function attentionOf(nodes) {
  const cats = nodes.map(effectiveCategory);
  return {
    needs: cats.filter((c) => c === 'attention').length,
    red: cats.filter((c) => c === 'problem').length,
  };
}

/** Orange and red counts side by side; nothing when neither. */
export function Attention({ nodes }) {
  const { needs, red } = attentionOf(nodes);
  if (!needs && !red) return null;
  const tip = [
    needs ? `${needs} need${needs === 1 ? 's' : ''} you` : '',
    red ? `${red} can't proceed` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return html`<span class="rail-attn" title=${tip} aria-label=${tip}>${needs ? html`<span class="rail-attn-needs">${needs}</span>` : null}${red ? html`<span class="rail-attn-red">${red}</span>` : null}</span>`;
}
