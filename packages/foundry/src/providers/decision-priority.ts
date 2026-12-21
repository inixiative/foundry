/**
 * @atlas
 * @kind helper
 * @partOf primitive:decisions
 */
/** CompletionOpts.priority for feedback's decisions. One a turn waits on outranks one asked in the
 * background. */
export const DECISION_PRIORITY = { turn: 0, review: -1 } as const;
