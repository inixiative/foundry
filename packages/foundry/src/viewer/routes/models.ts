/**
 * @atlas
 * @kind route
 * @partOf feature:viewer, primitive:settings
 */

import { registryModel } from '@inixiative/foundry-core';
import type { Hono } from 'hono';
import { z } from 'zod';
import { resolveSubscriptionPolicy } from '../../providers/subscription-policy';
import type { ConfigStore, FoundryConfig } from '../config';

const choiceSchema = z.object({ provider: z.string().min(1), model: z.string().min(1) }).strict();

/** The default model this configuration runs, as provider + model ids. */
export function modelSelection(config: FoundryConfig) {
  const apiTokens = config.apiTokens === true;
  let issue: string | undefined;
  try {
    resolveSubscriptionPolicy(config);
  } catch (error) {
    issue = (error as Error).message;
  }
  return {
    apiTokens,
    default: { provider: config.defaults.provider, model: config.defaults.model },
    ...(issue ? { issue } : {}),
  };
}

/**
 * Settings → Providers: which model is the default (the main thread's). The choice is one validated
 * settings edit, so a refused choice changes nothing.
 */
export function registerModelRoutes(app: Hono, configStore: ConfigStore) {
  const choose = (
    path: string,
    apply: (draft: FoundryConfig, choice: z.infer<typeof choiceSchema>) => void,
  ) =>
    app.post(path, async (c) => {
      const parsed = choiceSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.json({ error: 'Choose a provider and a model.' }, 400);
      const { provider, model } = parsed.data;
      if (!registryModel(provider, model))
        return c.json({ error: `${model} is not a ${provider} model` }, 400);
      try {
        await configStore.load();
        await configStore.update((draft) => apply(draft, parsed.data));
      } catch (error) {
        return c.json({ error: (error as Error).message }, 400);
      }
      return c.json(modelSelection(configStore.config));
    });

  app.get('/api/models/selection', async (c) => {
    await configStore.load();
    return c.json(modelSelection(configStore.config));
  });

  choose('/api/models/default', (draft, { provider, model }) => {
    draft.defaults.provider = provider;
    draft.defaults.model = model;
  });
}
