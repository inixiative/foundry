/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { type Thread, threadTitle } from '@inixiative/foundry-core';

export const threadName = (thread: Thread) => threadTitle(thread.meta)?.text ?? thread.id;
