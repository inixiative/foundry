/**
 * @atlas
 * @kind route
 * @partOf feature:viewer
 */
import type { Hono } from 'hono';
import { chorusLinkInputSchema, type makeChorusLinks } from '../../providers/chorus-links';
import { defaultKingdomUrl } from '../../providers/kingdom-cli';
import { shownError } from '../../providers/shown-error';

/**
 * `/api/kingdom/chorus`: gives a folder on this machine its Chorus (`foundry-acp setup --chorus`).
 * POST links it now, or answers the review a person approves in Kingdom; GET says how that stands.
 */
export function registerChorusLinkRoutes(app: Hono, links: ReturnType<typeof makeChorusLinks>) {
  app.get('/api/kingdom/chorus', (c) => {
    const { state } = links;
    return state ? c.json(state) : c.json({ error: 'No Chorus was asked for.' }, 404);
  });
  app.post('/api/kingdom/chorus', async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
    const input = chorusLinkInputSchema.safeParse({ url: defaultKingdomUrl(), ...body });
    if (!input.success) {
      const [issue] = input.error.issues;
      return c.json({ error: `${issue?.path.join('.')}: ${issue?.message}` }, 400);
    }
    try {
      return c.json(await links.link(input.data));
    } catch (error) {
      return c.json({ error: shownError(error, 'Kingdom refused the request.') }, 400);
    }
  });
}
