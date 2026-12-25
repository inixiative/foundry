/**
 * @atlas
 * @kind transformer
 * @partOf feature:wardens
 */

import type { ChorusOperation, ChorusRefusal } from '@inixiative/integrations/contracts';
import type { ChorusCallOutcome } from '@inixiative/integrations/providers/chorus/chorusCallOutcome';

const refusalWords: Partial<Record<ChorusRefusal, string>> = {
  chorus_warming: 'the Chorus is still starting, so try again in a minute',
  chorus_unavailable: "the project's Chorus isn't running, so check it on the project in Kingdom",
  unknown_project: 'this project has no Wardens yet, and they answer once Oracle has written them',
};

/** A `chorus.*` call that brought nothing back, in words; a refusal keeps its code and Chorus's own message. */
export function unansweredCallReason(
  outcome: Exclude<ChorusCallOutcome<ChorusOperation>, { readonly ok: true }>,
): string {
  if (!('refusal' in outcome)) return outcome.message;
  const { refusal, message } = outcome;
  const code = message && message !== refusal ? `${refusal}: ${message}` : refusal;
  const words = refusalWords[refusal];
  return words ? `${words} (${code})` : code;
}
