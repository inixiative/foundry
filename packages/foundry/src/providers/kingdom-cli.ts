/**
 * @atlas
 * @kind entrypoint
 * @partOf integration:kingdom
 */
import { hostname } from 'node:os';
import { parseArgs } from 'node:util';
import { listedSignets } from '@inixiative/signet';
import { createTerminalPrompts } from '../setup/prompts';
import { ConfigStore, foundryConfigDir } from '../viewer/config';
import { subscriptionRuntimeSchema } from './kingdom-client';
import {
  kingdomInstallationRoot,
  kingdomIntegrationId,
  overallStatus,
  selectKingdomIntegration,
} from './kingdom-installation-connection';
import {
  disconnectKingdom,
  HOSTED_KINGDOM_URL,
  kingdomPairInputSchema,
  pairKingdomIntegration,
  viewerRunning,
} from './kingdom-pairing';
import { kingdomLogin, setKingdomProject, setProjectCapacity } from './kingdom-subscription-login';

export const defaultInstallationName = () => `Foundry on ${hostname()}`.slice(0, 120);
/** This Foundry's name (Settings → Profile), or the default when none is set. */
export const installationNameOf = (config: { installationName?: string }) =>
  config.installationName ?? defaultInstallationName();
const restartHint =
  'A Foundry viewer is running; restart it (bun run daemon:start restarts the daemon) so it loads the changed Kingdom pairing.';

export interface PairKingdomOptions {
  configDir: string;
  /** Required unless `replace` selects the paired Kingdom. */
  url?: string;
  name?: string;
  /** Organization (slug or id) the review opens on. */
  organization?: string;
  /** Open the review page (macOS `open`). */
  open?: boolean;
  /** Re-pair an already paired Kingdom (selected by `kingdom`, else by `url`) instead of adding one. */
  replace?: boolean;
  /** Paired Kingdom id or API origin that `replace` targets. */
  kingdom?: string;
  log?: (line: string) => void;
  launch?: (url: string) => void;
  socketOptions?: { pollMs?: number; retryBaseMs?: number; authTimeoutMs?: number };
}

/** Installation pairing for terminals: same flow and persistence as Settings → Kingdom. */
export async function pairKingdom(options: PairKingdomOptions) {
  const { configDir, log = console.error } = options;
  const store = new ConfigStore(configDir);
  const loaded = await store.load();
  const integrations = loaded.kingdomIntegrations ?? [];
  const replaced = options.replace
    ? selectKingdomIntegration(integrations, options.kingdom ?? options.url)
    : undefined;
  const input = (() => {
    try {
      return kingdomPairInputSchema.parse({
        url: replaced?.url ?? options.url,
        name: options.name ?? installationNameOf(loaded),
        organization: options.organization,
      });
    } catch {
      throw Error(
        'Enter a Kingdom API origin (HTTPS; HTTP only on localhost) and a Foundry name of at most 120 characters.',
      );
    }
  })();
  const paired = integrations.filter((integration) => integration.url === input.url);
  if (!replaced && paired.length)
    log(
      `Already paired with ${input.url} as ${paired.map((integration) => integration.owner).join(', ')}. Approve as a different owner to add it, or pass --replace to pair that one again.`,
    );
  const { id, settings } = await pairKingdomIntegration(store, configDir, {
    ...input,
    ...(replaced ? { replace: kingdomIntegrationId(replaced) } : {}),
    ...(options.socketOptions ? { socketOptions: options.socketOptions } : {}),
    onReview: (review) => {
      log(`Approve this Foundry in Kingdom: ${review.review}`);
      log(
        `Confirm the review code matches: ${review.reviewCode} (expires ${new Date(review.expiresAt).toLocaleTimeString()})`,
      );
      if (options.open !== false && (options.launch || process.platform === 'darwin')) {
        try {
          (
            options.launch ??
            ((url) => {
              Bun.spawn(['open', url], { stdout: 'ignore', stderr: 'ignore' });
            })
          )(review.review);
        } catch {}
      }
      log('Waiting for approval…');
    },
    onWaiting: (message) => log(`Still waiting: ${message}`),
  });
  const restartViewer = await viewerRunning();
  if (restartViewer) log(restartHint);
  return {
    status: 'connected' as const,
    id,
    url: settings.url,
    owner: settings.owner,
    integrationId: settings.integrationId,
    signetId: settings.signetId,
    restartViewer,
  };
}

export type KingdomIntegrationStatus = {
  id: string;
  url: string;
  owner: string;
  integrationId: string;
  signetId: string;
  status: 'connected' | 'unavailable';
};

/** Every paired Kingdom, connected while it still lists the Signet this Foundry was paired with. */
export async function kingdomStatus(configDir: string) {
  const integrations = (await new ConfigStore(configDir).load()).kingdomIntegrations ?? [];
  const listed = await listedSignets(
    kingdomInstallationRoot(configDir),
    integrations.map((integration) => integration.url),
  );
  const statuses: KingdomIntegrationStatus[] = integrations.map((integration) => ({
    id: kingdomIntegrationId(integration),
    url: integration.url,
    owner: integration.owner,
    integrationId: integration.integrationId,
    signetId: integration.signetId,
    status: listed.get(integration.url)?.has(integration.signetId) ? 'connected' : 'unavailable',
  }));
  return { status: overallStatus(statuses), integrations: statuses };
}

/** KINGDOM_URL, then hosted production. */
export const defaultKingdomUrl = () => process.env.KINGDOM_URL ?? HOSTED_KINGDOM_URL;

const usage = [
  'Usage: bun run kingdom <pair|status|disconnect> [--url KINGDOM_API_ORIGIN] [--name NAME] [--organization SLUG|ID] [--replace] [--kingdom ID|URL] [--no-open] [--config-dir DIR]',
  '       bun run kingdom login <claude|codex|muse|grok> [--owner PAIRED_ID|OWNER_KEY|ORG_OR_USER_ID] [--kingdom ID|URL] [--name NAME]',
  '       bun run kingdom capacity <FOUNDRY_PROJECT_ID> <local|kingdom> [--kingdom ID|URL] [--signet SIGNET_ID]',
  '       bun run kingdom project <FOUNDRY_PROJECT_ID> <KINGDOM_PROJECT_ID|none> --kingdom ID|URL',
].join('\n');

async function main() {
  const { values: v, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    strict: true,
    options: {
      url: { type: 'string' },
      name: { type: 'string' },
      organization: { type: 'string' },
      kingdom: { type: 'string' },
      'config-dir': { type: 'string' },
      replace: { type: 'boolean' },
      owner: { type: 'string' },
      signet: { type: 'string' },
      'no-open': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const command = positionals[0];
  if (
    v.help ||
    !command ||
    !['pair', 'status', 'disconnect', 'login', 'capacity', 'project'].includes(command)
  ) {
    console.log(usage);
    if (!v.help) process.exitCode = 1;
    return;
  }
  const configDir = v['config-dir'] ?? foundryConfigDir();
  const output = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  if (command === 'login') {
    const { data: runtime } = subscriptionRuntimeSchema.safeParse(positionals[1]);
    if (!runtime) {
      console.log(usage);
      process.exitCode = 1;
      return;
    }
    output(
      await kingdomLogin({
        configDir,
        runtime,
        store: new ConfigStore(configDir),
        ...(v.owner ? { owner: v.owner } : {}),
        ...(v.kingdom ? { kingdom: v.kingdom } : {}),
        ...(v.name ? { name: v.name } : {}),
      }),
    );
    return;
  }
  if (command === 'project') {
    const [, projectId, kingdomProjectId] = positionals;
    if (!projectId || !kingdomProjectId || (kingdomProjectId !== 'none' && !v.kingdom)) {
      console.log(usage);
      process.exitCode = 1;
      return;
    }
    const updated = await setKingdomProject(
      new ConfigStore(configDir),
      projectId,
      kingdomProjectId === 'none' ? null : { kingdom: v.kingdom!, projectId: kingdomProjectId },
    );
    output({
      project: projectId,
      kingdomProject: updated.projects[projectId]?.kingdomProject ?? null,
    });
    if (await viewerRunning()) console.error(restartHint);
    return;
  }
  if (command === 'capacity') {
    const [, projectId, source] = positionals;
    if (!projectId || (source !== 'local' && source !== 'kingdom')) {
      console.log(usage);
      process.exitCode = 1;
      return;
    }
    if (source === 'kingdom' && (!v.kingdom || !v.signet))
      throw Error(
        'Kingdom capacity needs --kingdom and --signet (bun run kingdom status lists them)',
      );
    const updated = await setProjectCapacity(
      new ConfigStore(configDir),
      projectId,
      source === 'local'
        ? { source }
        : {
            source,
            kingdom: v.kingdom!,
            signetId: v.signet!,
          },
    );
    output({ project: projectId, capacity: updated.projects[projectId]?.capacity });
    if (await viewerRunning()) console.error(restartHint);
    return;
  }
  if (command === 'status') {
    const status = await kingdomStatus(configDir);
    output(status);
    if (status.status === 'unavailable') process.exitCode = 1;
    return;
  }
  if (command === 'disconnect') {
    const removed = await disconnectKingdom(new ConfigStore(configDir), configDir, v.kingdom);
    const restartViewer = !!removed && (await viewerRunning());
    if (removed)
      console.error(
        `Removed this machine's Signet for ${removed.url} (${removed.owner}). Revoke the Foundry integration in Kingdom too.`,
      );
    if (restartViewer) console.error(restartHint);
    const remaining = ((await new ConfigStore(configDir).load()).kingdomIntegrations ?? []).map(
      (integration) => ({
        id: kingdomIntegrationId(integration),
        url: integration.url,
        owner: integration.owner,
      }),
    );
    output({
      status: 'disconnected',
      ...(removed
        ? {
            removed: { id: removed.id, url: removed.url, integrationId: removed.integrationId },
            restartViewer,
          }
        : {}),
      ...(remaining.length ? { remaining } : {}),
    });
    return;
  }
  let url = v.url;
  if (!url && !v.replace) {
    const fallback = defaultKingdomUrl();
    if (!process.stdin.isTTY) url = fallback;
    else {
      const prompts = createTerminalPrompts();
      try {
        url = await prompts.ask('Kingdom API address', fallback);
      } finally {
        prompts.close();
      }
    }
  }
  output(
    await pairKingdom({
      configDir,
      url,
      name: v.name,
      organization: v.organization,
      open: !v['no-open'],
      replace: v.replace,
      kingdom: v.kingdom,
    }),
  );
}

if (import.meta.main)
  main().catch((error) => {
    console.error(
      error instanceof Error && error.name === 'Error'
        ? error.message
        : 'Kingdom command failed; check the address and private configuration directory.',
    );
    process.exitCode = 1;
  });
