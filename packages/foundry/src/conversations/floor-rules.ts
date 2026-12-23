/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { newId } from '@inixiative/foundry-core';
import type { ConversationMember, ThreadRefusal } from '@inixiative/integrations/contracts';
import type { ConversationRecord, ConversationSettings, Invitation } from './types';
import { sameMember } from './view';

/** Not lapsed: an invitation's time runs out lazily, checked where it is read. */
export const isUnexpired = (invitation: Invitation) =>
  !invitation.expiresAt || Date.parse(invitation.expiresAt) > Date.now();

/** Who holds the conch now; undefined: the host. */
export const conchOf = (record: ConversationRecord) =>
  record.invitations.find((invitation) => invitation.standing && isUnexpired(invitation));

/** Lapsed invitations go: a conch whose time ran out belongs to the host, and a commission's window closed. */
export function dropExpired(record: ConversationRecord): boolean {
  const before = record.invitations.length;
  record.invitations = record.invitations.filter(isUnexpired);
  return record.invitations.length !== before;
}

/** The conch's state goes with its mode: who held it and who asked for it. */
export function clearConch(record: ConversationRecord): boolean {
  if (!record.requests.length && !record.invitations.some((item) => item.standing)) return false;
  record.requests = [];
  record.invitations = record.invitations.filter((invitation) => !invitation.standing);
  return true;
}

/** A member who is gone keeps no place on the floor: its requests and invitations go with it. */
export function leaveFloor(record: ConversationRecord, gone: ConversationMember): boolean {
  const before = record.requests.length + record.invitations.length;
  record.requests = record.requests.filter((request) => !sameMember(request.member, gone));
  record.invitations = record.invitations.filter((item) => !sameMember(item.to, gone));
  return record.requests.length + record.invitations.length !== before;
}

/** The floor at admission (§4.3): talk admits; a reply consumes its invitation; only the conch's holder posts. */
export function admitByFloor(
  record: ConversationRecord,
  settings: ConversationSettings,
  me: ConversationMember,
  inReplyTo: string | undefined,
): { refusal?: ThreadRefusal; changed: boolean; commission?: Invitation['commission'] } {
  const changed = dropExpired(record);
  const invitation = record.invitations.find(
    (candidate) =>
      !candidate.standing && candidate.id === inReplyTo && sameMember(candidate.to, me),
  );
  // A commissioned report enters by its invitation in every mode, the conch included (§4.10).
  if (invitation && (invitation.commission || settings.floor === 'speak-when-spoken-to')) {
    record.invitations = record.invitations.filter((candidate) => candidate !== invitation);
    return { changed: true, commission: invitation.commission };
  }
  if (settings.floor === 'talk') return { changed };
  if (settings.floor === 'speak-when-spoken-to') return { refusal: 'not_invited', changed };
  return sameMember(conchOf(record)?.to ?? null, me)
    ? { changed }
    : { refusal: 'floor_denied', changed };
}

export function moveConch(
  record: ConversationRecord,
  settings: ConversationSettings,
  to: ConversationMember | null,
  by: ConversationMember,
): void {
  record.invitations = record.invitations.filter((invitation) => !invitation.standing);
  if (!to) return;
  record.invitations.push({
    id: newId('conch'),
    to,
    by,
    standing: true,
    expiresAt: new Date(Date.now() + settings.conch.holdSeconds * 1000).toISOString(),
  });
  record.requests = record.requests.filter((request) => !sameMember(request.member, to));
}
