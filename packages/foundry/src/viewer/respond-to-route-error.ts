/**
 * @atlas
 * @kind helper
 * @partOf feature:viewer
 */
import type { Context } from 'hono';
import { RequestRefusedError } from './request-refused-error';

/** The viewer app's error handler: a refused request answers with its own status, anything else is a 500. */
export function respondToRouteError(error: Error, c: Context): Response {
  if (error instanceof RequestRefusedError) return c.json({ error: error.message }, error.status);
  console.error(`[Viewer] ${c.req.method} ${c.req.path} failed: ${error.message}`);
  return c.json({ error: error.message }, 500);
}
