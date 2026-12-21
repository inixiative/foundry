/**
 * @atlas
 * @kind component
 * @partOf feature:viewer, feature:wardens
 */
/**
 * A degraded chorus in words (FEAT-008). Pure: reads the `chorus` the message index puts on an agent
 * row (`TurnChorus`: every degraded row of the turn, and which are still open) and says which Wardens
 * went unheard, at which layer, and why, or that a whole call was. The turn went on without them;
 * Retry asks them again, from the one prompt in the strip above the composer.
 */

const KIND = { timeout: 'timed out', error: 'failed', 'not-started': 'not started' };

/** One Warden in words: "security (Layer 1 timed out)". */
export function wardenLine(warden) {
  const layer = typeof warden.layer === 'number' ? `Layer ${warden.layer} ` : '';
  return `${warden.domain} (${layer}${KIND[warden.kind] ?? 'failed'})`;
}

/** A call that brought back no result: no Warden was heard on it. */
const unansweredLine = (call) => `the Wardens were not heard: ${call.reason}`;

const MOMENT = {
  'user-message': 'on the message',
  'agent-action': "on the turn's actions",
  'subagent-spawn': 'on a handoff',
  consumed: 'on a work item',
  milestone: 'on a milestone',
  'hand-back': 'on a hand-back',
};

/**
 * The notice for one turn while it is still degraded (`open`: the strip above the composer offers Retry
 * and Dismiss), or null when nothing is shown (never degraded, asked again, or dismissed).
 */
export function chorusNotice(chorus) {
  const notices = Array.isArray(chorus?.notices) ? chorus.notices : [];
  const open = new Set(Array.isArray(chorus?.open) ? chorus.open : []);
  const still = notices.filter((n) => open.has(n.rowId));
  if (still.length) {
    const parts = still.map((n) =>
      `${MOMENT[n.trigger] ?? ''} ${[...n.unanswered.map(unansweredLine), ...n.degraded.map(wardenLine)].join(', ')}`.trim(),
    );
    const wardens = new Set(still.flatMap((n) => n.degraded.map((d) => d.domain)));
    const unanswered = still.flatMap((n) => n.unanswered);
    return {
      state: 'open',
      // What the strip says after "On the last turn, ".
      line: unanswered.length
        ? unansweredLine(unanswered[0])
        : `${wardens.size} Warden${wardens.size === 1 ? '' : 's'} went unheard`,
      text: `Some Wardens went unheard on this turn: ${parts.join('; ')}. The turn went on without them.`,
    };
  }
  return null;
}

/**
 * The newest degraded agent turn, while it is still open (the strip's notice). A clean turn carries no
 * chorus and is passed over, so an open turn stays shown after clean ones; once the newest degraded
 * turn is asked again or dismissed, older ones are reached from their turn view.
 *
 * Advised once per run of degraded turns (Aron, 2026-11-17: "advise once, but not every fucking round
 * of a thread"): a degraded turn right after another degraded turn is the same trouble, so only the
 * first of the run shows; the later ones keep Retry in their turn view. A clean turn ends the run.
 */
export function lastDegraded(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (message?.actor !== 'agent' || !message.chorus) continue;
    if (chorusNotice(message.chorus)?.state !== 'open') return null;
    return degradedTurnBefore(list, i) ? null : message;
  }
  return null;
}

/** Whether the agent turn before `index` was degraded too (asked again or dismissed included). */
function degradedTurnBefore(list, index) {
  for (let i = index - 1; i >= 0; i--)
    if (list[i]?.actor === 'agent')
      return Array.isArray(list[i].chorus?.notices) && list[i].chorus.notices.length > 0;
  return false;
}
