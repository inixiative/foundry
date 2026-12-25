/**
 * @atlas
 * @kind transformer
 * @partOf feature:wardens
 */

import type { ChorusOperation, ChorusRefusal } from '@inixiative/integrations/contracts';
import type { ChorusCallOutcome } from '@inixiative/integrations/providers/chorus/chorusCallOutcome';
import type { ChorusFailure } from '@inixiative/integrations/providers/chorus/chorusFailure';

type Unanswered = Exclude<ChorusCallOutcome<ChorusOperation>, { readonly ok: true }>;

const plainWords: Partial<Record<ChorusRefusal | ChorusFailure['failure'], string>> = {
  chorus_warming: 'the Chorus is still starting, so try again in a minute',
  chorus_unavailable: "the project's Chorus isn't running, so check it on the project in Kingdom",
  unknown_project: 'this project has no Wardens yet, and they answer once Oracle has written them',
  timeout:
    "the project's Chorus didn't answer in time, so check it on the project in Kingdom if this goes on",
};

/** A `chorus.*` call that brought nothing back, in words, with its code and the message that came with it. */
export function unansweredCallReason(outcome: Unanswered): string {
  if (!('refusal' in outcome)) {
    const words = plainWords[outcome.failure];
    return words ? `${words} (${outcome.message})` : outcome.message;
  }
  const { refusal, message } = outcome;
  const code = message && message !== refusal ? `${refusal}: ${message}` : refusal;
  const words = plainWords[refusal];
  return words ? `${words} (${code})` : code;
}
