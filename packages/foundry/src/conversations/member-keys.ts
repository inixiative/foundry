/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import type { ConversationMember } from '@inixiative/integrations/contracts';
import type { HostedSignet } from '@inixiative/signet';
import { memberKey } from './types';

/** The owner's own client: the recipient Kingdom marks as the integration's owner. */
export const isOwnerClient = (signet: HostedSignet) => signet.recipient.audience === 'owner';

export const signetMember = (signetId: string): ConversationMember => ({
  kind: 'signet',
  id: signetId,
});

/** A member on this machine: another of the owner's threads. */
export const localMember = (threadId: string): ConversationMember => ({
  kind: 'local',
  id: threadId,
});

export const seenKey = (member: ConversationMember, threadId: string) =>
  `${memberKey(member)}@${threadId}`;
