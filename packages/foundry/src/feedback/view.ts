/**
 * @atlas
 * @kind transformer
 * @partOf feature:feedback
 */
import { activeChanges, type FeedbackItem } from './lifecycle';

/** Where an item is in its cycle, in the order the view reads it. */
export const FEEDBACK_STAGES = [
  'captured',
  'routed',
  'tuned',
  'applied',
  'recurred',
  'dismissed',
] as const;
export type FeedbackStage = (typeof FEEDBACK_STAGES)[number];

/** Whether the item needs the person: back to the drawing board, still moving, or fine as it is. */
export type FeedbackAttention = 'needs attention' | 'in progress' | 'healthy';
const ATTENTION_ORDER: Record<FeedbackAttention, number> = {
  'needs attention': 0,
  'in progress': 1,
  healthy: 2,
};

/** Stage and attention from the journal evidence alone. */
export function assess(item: FeedbackItem) {
  const active = activeChanges(item);
  const since = active.length ? Math.min(...active.map((change) => change.appliedAt)) : undefined;
  const recurredSince =
    since === undefined ? 0 : item.recurrences.filter((r) => r.at >= since).length;
  const answered = item.tuning.at(-1)?.answer;
  const stage: FeedbackStage =
    item.status === 'dismissed'
      ? 'dismissed'
      : active.length
        ? recurredSince
          ? 'recurred'
          : 'applied'
        : answered
          ? 'tuned'
          : item.route
            ? 'routed'
            : 'captured';
  // Explicit feedback is recorded as said, not tuned: the inbox (open / archived) is its attention.
  if (item.originKind === 'explicit')
    return {
      stage,
      attention: (item.inbox === 'open' ? 'in progress' : 'healthy') as FeedbackAttention,
      reason: 'Given with /feedback.',
      recurredSince,
    };
  const attention: FeedbackAttention =
    stage === 'recurred' || (!item.sharp && stage !== 'dismissed')
      ? 'needs attention'
      : stage === 'dismissed'
        ? 'healthy'
        : 'in progress';
  const reason =
    stage === 'recurred'
      ? `Came back ${recurredSince}× after it was applied: sharpen it, reroute it, or make it a guard.`
      : !item.sharp && stage !== 'dismissed'
        ? 'Not yet a crisp rule: write it in one line.'
        : stage === 'dismissed'
          ? 'Dismissed: counted, never applied.'
          : stage === 'applied'
            ? 'Applied; it has not come back since.'
            : 'Waiting on your answer to its tuning prompt.';
  return { stage, attention, reason, recurredSince };
}

/** An item as the lifecycle view shows it: feedback → routed → change → recurrence, assessed. */
export function feedbackView(item: FeedbackItem) {
  const assessment = assess(item);
  return {
    ...item,
    ...assessment,
    recurrence: {
      total: item.recurrences.length,
      sinceChange: assessment.recurredSince,
    },
  };
}
export type FeedbackView = ReturnType<typeof feedbackView>;

/** Needs-attention first, then in progress, then healthy; newest first within each. */
export const byAttention = (a: FeedbackView, b: FeedbackView): number =>
  ATTENTION_ORDER[a.attention] - ATTENTION_ORDER[b.attention] || b.updatedAt - a.updatedAt;

/** Newest first, by when the feedback was given. */
export const newestFirst = (a: FeedbackView, b: FeedbackView): number =>
  b.origin.at - a.origin.at || b.id.localeCompare(a.id);
