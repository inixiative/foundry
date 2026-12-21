/**
 * @atlas
 * @kind transformer
 * @partOf feature:wardens
 */

import type { ChorusOperation } from '@inixiative/integrations/contracts';
import type { ChorusCallOutcome } from '@inixiative/integrations/providers/chorus/chorusCallOutcome';

/** A `chorus.*` call that brought nothing back, in words; a refusal keeps its code (`unknown_project: No chorus project p`). */
export function unansweredCallReason(
  outcome: Exclude<ChorusCallOutcome<ChorusOperation>, { readonly ok: true }>,
): string {
  if (!('refusal' in outcome)) return outcome.message;
  if (!outcome.message) return outcome.refusal;
  return `${outcome.refusal}: ${outcome.message}`;
}
