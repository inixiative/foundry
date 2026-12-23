/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import type { ThreadRefusal } from '@inixiative/integrations/contracts';

/** A refusal a member's call is answered with; thrown inside a transaction, it rolls that back. */
export class Refusal extends Error {
  constructor(
    readonly refusal: ThreadRefusal,
    message: string,
  ) {
    super(message);
  }
}

const REFUSALS: Partial<Record<ThreadRefusal, string>> = {
  floor_denied: 'The floor does not let you post now (another party holds the conch)',
  not_invited: 'Nothing invites that reply now',
  conversation_paused:
    'The conversation is paused (the owner paused it, or the agents reached the depth bound)',
  thread_closed: 'The conversation is closed',
};

export const refusalText = (refusal: ThreadRefusal, message?: string) =>
  message ?? REFUSALS[refusal] ?? `The post was refused (${refusal})`;
