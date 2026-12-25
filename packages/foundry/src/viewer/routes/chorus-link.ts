/**
 * @atlas
 * @kind route
 * @partOf feature:viewer
 */
import type { Hono } from 'hono';
import { chorusLinkInputSchema, type makeChorusLinks } from '../../providers/chorus-links';
import { shownError } from '../../providers/shown-error';

/**
 * `/api/kingdom/chorus`: gives a folder on this machine its Chorus (`foundry-acp setup --chorus`).
 * POST links it now, or answers the review a person approves in Kingdom; GET, with the same `path`
 * and `chorusId`, says how that stands.
 */
export function registerChorusLinkRoutes(app: Hono, links: ReturnType<typeof makeChorusLinks>) {
  app.get('/api/kingdom/chorus', (c) => {
    const { path = '', chorusId = '' } = c.req.query();
    const state = links.stateOf({ path, chorusId });
    return state
      ? c.json(state)
      : c.json(
          {
            error: 'Another setup, or a restart of Foundry, ended this one. Run the command again.',
          },
          404,
        );
  });
  app.post('/api/kingdom/chorus', async (c) => {
    const input = chorusLinkInputSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!input.success) {
      const [issue] = input.error.issues;
      return c.json({ error: `${issue?.path.join('.')}: ${issue?.message}` }, 400);
    }
    try {
      return c.json(await links.link(input.data));
    } catch (error) {
      return c.json(
        {
          error: shownError(
            error,
            'Kingdom did not answer, or refused the request. Check your internet connection and run the command again.',
          ),
        },
        400,
      );
    }
  });
}
