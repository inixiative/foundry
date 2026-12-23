/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { newId } from '@inixiative/foundry-core';
import type { ConversationMember, ThreadRefusal } from '@inixiative/integrations/contracts';
import type { ConversationRecord, ConversationSettings, Invitation } from './types';
import { sameMember } from './view';

/** A conch whose time ran out belongs to the host (lazy expiry, checked on arrival). */
export function dropLapsedConch(record: ConversationRecord): boolean {
  const now = Date.now();
  const before = record.invitations.length;
  record.invitations = record.invitations.filter(
    (invitation) =>
      !(invitation.standing || invitation.commission) ||
      !invitation.expiresAt ||
      Date.parse(invitation.expiresAt) > now,
  );
  return record.invitations.length !== before;
}

/** The floor at admission (§4.3): talk admits; a reply consumes its invitation; only the conch's holder posts. */
export function takeFloor(
  record: ConversationRecord,
  settings: ConversationSettings,
  me: ConversationMember,
  inReplyTo: string | undefined,
): { refusal?: ThreadRefusal; changed: boolean; commission?: Invitation['commission'] } {
  const changed = dropLapsedConch(record);
  const now = Date.now();
  const commission = inReplyTo
    ? record.invitations.find(
        (candidate) =>
          candidate.commission &&
          candidate.id === inReplyTo &&
          sameMember(candidate.to, me) &&
          (!candidate.expiresAt || Date.parse(candidate.expiresAt) > now),
      )
    : undefined;
  // A commissioned report enters by its invitation in every mode, the conch included (§4.9 point 8).
  if (commission) {
    record.invitations = record.invitations.filter((candidate) => candidate !== commission);
    return { changed: true, commission: commission.commission };
  }
  if (settings.floor === 'talk') return { changed };
  if (settings.floor === 'speak-when-spoken-to') {
    const now = Date.now();
    const invitation = inReplyTo
      ? record.invitations.find(
          (candidate) =>
            !candidate.standing &&
            candidate.id === inReplyTo &&
            sameMember(candidate.to, me) &&
            (!candidate.expiresAt || Date.parse(candidate.expiresAt) > now),
        )
      : undefined;
    if (!invitation) return { refusal: 'not_invited', changed };
    record.invitations = record.invitations.filter((candidate) => candidate !== invitation);
    return { changed: true };
  }
  const conch = record.invitations.find((invitation) => invitation.standing);
  return conch && sameMember(conch.to, me) ? { changed } : { refusal: 'floor_denied', changed };
}

export function moveConch(
  record: ConversationRecord,
  settings: ConversationSettings,
  to: ConversationMember | null,
  by: ConversationMember,
): void {
  record.invitations = record.invitations.filter((invitation) => !invitation.standing);
  if (to) {
    record.invitations.push({
      id: newId('conch'),
      to,
      by,
      standing: true,
      expiresAt: new Date(Date.now() + settings.conch.holdSeconds * 1000).toISOString(),
    } satisfies Invitation);
    record.requests = record.requests.filter((request) => !sameMember(request.member, to));
  }
}
