/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { threadTextLimit } from '@inixiative/integrations/contracts';
import { MAX_HELD_TEXT } from './types';

export function boundedText(text: string): string {
  const body = text.trim();
  if (!body) throw Error('The text is empty');
  if (body.length > MAX_HELD_TEXT)
    throw Error(`The text is ${body.length} characters; at most ${threadTextLimit} leave`);
  return body;
}
