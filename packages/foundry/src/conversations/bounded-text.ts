/**
 * @atlas
 * @kind utils
 * @partOf feature:conversations
 */
import { threadTextLimit } from '@inixiative/integrations/contracts';

export function boundedText(text: string): string {
  const body = text.trim();
  if (!body) throw Error('The text is empty');
  if (body.length > threadTextLimit)
    throw Error(`The text is ${body.length} characters; at most ${threadTextLimit} leave`);
  return body;
}
