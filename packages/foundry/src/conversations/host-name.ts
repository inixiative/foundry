/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { type Thread, threadTitle } from '@inixiative/foundry-core';

export const hostName = (thread: Thread) => threadTitle(thread.meta)?.text ?? thread.id;
