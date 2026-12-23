/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import type { TurnRequest } from '../turns/turn-service';
import { Refusal } from './refusal';
import type { ConversationServiceDeps } from './service-deps';

/** Start a turn on the one turn path, or throw the refusal that says why it was not taken. */
export function startTurn(deps: ConversationServiceDeps, request: TurnRequest): { turnId: string } {
  const turns = deps.turns();
  if (!turns) throw new Refusal('failed', 'This Foundry takes no turns now');
  const accepted = turns.accept(request);
  if (accepted.ok) return { turnId: accepted.turnId };
  // Closed was decided before; a 409 here is a busy host (live capacity), not a closed thread.
  throw new Refusal(
    accepted.status === 404 ? 'unknown_thread' : 'failed',
    String(accepted.body.error ?? 'The turn was not accepted'),
  );
}
