/**
 * @atlas
 * @kind helper
 * @partOf feature:wardens
 */
import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MUSE_SDK_VERSION } from '@inixiative/agent-session';
import type { ArchiveClient } from '@inixiative/archive/remote';
import { MODEL_REGISTRY } from '@inixiative/foundry-core';
import {
  listedSignets,
  readPrivateJson,
  signetCredentialFile,
  signetCredentialSchema,
} from '@inixiative/signet';
import { archiveStatus, localArchiveUrl } from './archives/local';
import { ensureAgentClisOnPath, type Install } from './daemon/agent-clis';
import { SUBSCRIPTION_WORKERS, subscriptionWorker } from './models/registry';
import { providerEnabled } from './models/vendors';
import {
  type KingdomIntegration,
  kingdomInstallationPaths,
  kingdomInstallationRoot,
  kingdomIntegrationId,
} from './providers/kingdom-installation-connection';
import { withoutCompetingCredentials } from './providers/native-authentication';
import { nativeTextEnvironment } from './providers/native-text-environment';
import { museSubscriptionStatus } from './providers/native-text-provider';
import { assertProfile } from './providers/private-profile';
import {
  defaultWorkers,
  resolveSubscriptionPolicy,
  type SubscriptionResolution,
} from './providers/subscription-policy';
import { type FoundryConfig, validateConfig } from './viewer/config';
import {
  REPOSITORY_SETTINGS_FILE,
  repositorySettingsProblem,
  resolveProjectView,
} from './viewer/config-resolve';

export interface ReadinessIssue {
  severity: 'error' | 'warning';
  scope: string;
  code: string;
  message: string;
}
export interface ReadinessProfile {
  scope: string;
  agentId: string;
  role: string;
  provider: string;
  model: string;
}
export interface ReadinessKingdom {
  id: string;
  url: string;
  owner: string;
  integrationId: string;
  signetId: string;
  status: 'connected' | 'unavailable' | 'unverified';
}
/**
 * A project's chorus as the doctor shows it: whether this machine's settings enable it. Whether a
 * hosted Chorus serves it is a live fact of the running daemon (`foundry doctor --chorus`).
 */
export interface ReadinessChorus {
  scope: string;
  enabled: boolean;
}
/** A native runtime's CLI as this Foundry would launch it: on PATH, or found in an app bundle. */
export interface ReadinessNativeCli {
  cli: string;
  /** The enabled provider that runs on it. */
  provider: string;
  /** Whether the main thread or a requested provider launches it. */
  used: boolean;
  /** The binary that launches, or null when no working install was found. */
  binary: string | null;
  version?: string;
}
export interface ReadinessArchive {
  status: 'not-set-up' | 'unverified' | 'reachable' | 'unreachable';
  url: string;
}
export interface ReadinessReport {
  configurationReady: boolean;
  liveAccess: 'unverified';
  profiles: ReadinessProfile[];
  issues: ReadinessIssue[];
  /** Every paired Kingdom, checked independently. */
  kingdoms?: ReadinessKingdom[];
  /** This machine's local Archive; present when inspected. */
  archive?: ReadinessArchive;
  /** Each project's chorus, read-only; present when the configuration validated. */
  chorus?: ReadinessChorus[];
  /** Each native runtime CLI the configuration launches; present when the configuration validated. */
  nativeClis?: ReadinessNativeCli[];
}
/** The native providers and the CLI each launches. */
const NATIVE_CLIS = Object.entries(SUBSCRIPTION_WORKERS) as ReadonlyArray<
  readonly [
    keyof typeof SUBSCRIPTION_WORKERS,
    (typeof SUBSCRIPTION_WORKERS)[keyof typeof SUBSCRIPTION_WORKERS],
  ]
>;
const NATIVE_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  muse: 'Muse Code',
  agy: 'Antigravity',
  gemini: 'Gemini CLI',
};
/**
 * CLIs whose protocol is pinned to one release: agent-session's MuseSession speaks the @muse-code/sdk
 * of exactly this version and refuses a host serving another, so a mismatch is found here first.
 */
const PINNED_CLI_VERSIONS: Record<string, string> = { muse: MUSE_SDK_VERSION };

/**
 * Each native runtime CLI the configuration launches (every enabled native provider's), located by the
 * shared resolver, which puts a CLI found off PATH (an app bundle's) on this process's PATH; and an
 * issue for each one missing: an error when the main thread or a `requested` provider launches it,
 * else a warning.
 */
export async function inspectNativeClis(
  saved: FoundryConfig,
  options: {
    /** Test seam in place of the resolver. */
    which?: (binary: string) => string | null;
    /** Provider ids something in the configuration launches beyond the main thread. */
    requested?: ReadonlySet<string>;
    /**
     * Ask each found CLI with a read-only login check whether it is signed in (Muse Code: `muse
     * usage --json`, no model turn). Off unless the caller allows provider requests. The answer is
     * signed in or not; nothing about the account is read out.
     */
    loginStatus?: (cli: string, binary: string) => Promise<boolean | undefined>;
  } = {},
): Promise<{ nativeClis: ReadinessNativeCli[]; issues: ReadinessIssue[] }> {
  let subscription: SubscriptionResolution | undefined;
  try {
    subscription = resolveSubscriptionPolicy(saved);
  } catch {
    // An invalid policy is reported by inspectReadiness; the providers still say what launches.
  }
  const config = subscription?.config ?? saved;
  const use = new Map<string, { provider: string; used: boolean }>();
  for (const [provider, cli] of NATIVE_CLIS)
    if (providerEnabled(config, provider))
      use.set(cli, {
        provider,
        used: config.defaults.provider === provider || !!options.requested?.has(provider),
      });
  const which = options.which;
  const located: Map<string, Install> = which
    ? new Map(
        [...use.keys()].flatMap((cli) => {
          const binary = which(cli);
          return binary ? [[cli, { binary, version: [] }] as const] : [];
        }),
      )
    : await ensureAgentClisOnPath([...use.keys()]);
  const nativeClis = [...use].map(([cli, { provider, used }]) => {
    const install = located.get(cli);
    return {
      cli,
      provider,
      used,
      binary: install?.binary ?? null,
      ...(install?.version.length ? { version: install.version.join('.') } : {}),
    };
  });
  const pinned = nativeClis.flatMap((native): ReadinessIssue[] => {
    const wanted = PINNED_CLI_VERSIONS[native.cli];
    if (!native.binary || !wanted || native.version === wanted) return [];
    const label = NATIVE_LABELS[native.cli] ?? native.cli;
    return [
      {
        severity: native.used ? 'error' : 'warning',
        scope: 'global',
        code: 'native-cli-version',
        message: `${label} ${native.version ?? 'of an unknown version'} is installed, and Foundry's agent-session speaks ${label} ${wanted} only; install ${label} ${wanted} (it does not auto-update under Foundry).`,
      },
    ];
  });
  const issues = nativeClis
    .filter((native) => !native.binary)
    .map((native): ReadinessIssue => {
      const label = NATIVE_LABELS[native.cli] ?? native.cli;
      return {
        severity: native.used ? 'error' : 'warning',
        scope: 'global',
        code: 'native-cli-missing',
        message: `${label} is enabled but no ${native.cli} CLI was found on PATH or in an app bundle; install ${label} or disable it.`,
      };
    });
  const logins: ReadinessIssue[] = [];
  if (options.loginStatus)
    for (const native of nativeClis) {
      if (!native.binary) continue;
      const signedIn = await options.loginStatus(native.cli, native.binary);
      if (signedIn !== false) continue;
      const label = NATIVE_LABELS[native.cli] ?? native.cli;
      logins.push({
        severity: native.used ? 'error' : 'warning',
        scope: 'global',
        code: 'native-login-missing',
        message: `${label} is enabled but not signed in to a subscription; run \`${native.cli} login\`.`,
      });
    }
  return { nativeClis, issues: [...issues, ...pinned, ...logins] };
}

/**
 * The read-only login check a native CLI offers without a model turn. Only Muse Code's is asked here
 * (Claude's and Codex's are checked at launch by their worker's authentication); undefined: not asked.
 */
export async function nativeLoginStatus(cli: string, binary: string): Promise<boolean | undefined> {
  if (cli !== 'muse') return undefined;
  const child = Bun.spawn([binary, 'usage', '--json'], {
    env: { ...withoutCompetingCredentials(nativeTextEnvironment(process.env), 'muse') },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => child.kill(), 20_000);
  try {
    return await museSubscriptionStatus(child);
  } finally {
    clearTimeout(timer);
  }
}

/** Local configuration inspection only. No provider construction, auth renewal, reservation or task dispatch. */
export async function inspectReadiness(
  config: FoundryConfig,
  options: {
    environment?: Record<string, string | undefined>;
    /** Test seam for locating the native CLIs; default: the shared resolver, which also puts a CLI
     * found off PATH (an app bundle's) on this process's PATH. */
    which?: (binary: string) => string | null;
    /** Enables the local Archive check with this client (undefined: none is set up). */
    archive?: () => ArchiveClient | undefined;
    /** Where the Kingdom Installation keys and Signets live (default `.foundry`). */
    configDir?: string;
    /** Enables one Signet listing per paired Kingdom, one local Archive request and the native login checks. */
    transport?: typeof fetch;
    /** Test seam for the native login checks (default `nativeLoginStatus`). */
    loginStatus?: (cli: string, binary: string) => Promise<boolean | undefined>;
  } = {},
): Promise<ReadinessReport> {
  const saved = config;
  const issues: ReadinessIssue[] = [],
    profiles: ReadinessProfile[] = [];
  const environment = options.environment ?? process.env;
  const issue = (
    severity: ReadinessIssue['severity'],
    scope: string,
    code: string,
    message: string,
  ) => issues.push({ severity, scope, code, message });
  let kingdoms: ReadinessKingdom[] | undefined,
    archive: ReadinessArchive | undefined,
    chorus: ReadinessChorus[] | undefined,
    nativeClis: ReadinessNativeCli[] | undefined;
  const result = (): ReadinessReport => ({
    configurationReady: !issues.some((item) => item.severity === 'error'),
    liveAccess: 'unverified',
    profiles,
    issues,
    ...(kingdoms ? { kingdoms } : {}),
    ...(archive ? { archive } : {}),
    ...(chorus ? { chorus } : {}),
    ...(nativeClis ? { nativeClis } : {}),
  });
  let subscription: SubscriptionResolution | undefined;
  try {
    validateConfig(saved);
    subscription = resolveSubscriptionPolicy(saved);
  } catch (error) {
    issue(
      'error',
      'global',
      'invalid-configuration',
      `Configuration validation failed: ${(error as Error).message}`,
    );
    return result();
  }
  // Subscription mode inspects the effective routing startup would construct.
  config = subscription?.config ?? saved;
  // A default worker's login (for threads run on this machine) and the decision login must be
  // usable. Another worker without a login is simply not offered.
  const required = new Set(defaultWorkers(saved, { onThisMachine: true }).values());
  for (const source of subscription
    ? [
        ...Object.entries(subscription.workers).flatMap(([worker, login]) =>
          required.has(worker) ? [login!] : [],
        ),
        subscription.decision,
      ]
    : []) {
    try {
      assertProfile(source.profileDirectory, source.runtime);
    } catch {
      issue(
        'error',
        source.runtime,
        'subscription-profile-unavailable',
        `Log in with the ${source.runtime} CLI; its profile must be an owned directory with private credential files.`,
      );
    }
  }
  const checkedProviders = new Set<string>(),
    requested = new Set<string>();
  const checkProvider = (id: string, scope: string) => {
    if (checkedProviders.has(id)) return;
    checkedProviders.add(id);
    if (!providerEnabled(config, id))
      issue('error', scope, 'provider-disabled', 'A requested provider is absent or disabled.');
    if (
      id !== config.defaults.provider &&
      !(subscription && Object.hasOwn(subscription.workers, id))
    )
      issue(
        'error',
        scope,
        'provider-not-constructed',
        'Production startup constructs every usable subscription worker and the default provider. This requested provider needs an explicit runtime integration.',
      );
    const provider = MODEL_REGISTRY[id];
    if (!provider) {
      issue(
        'error',
        scope,
        'provider-unregistered',
        'The requested provider has no registered runtime.',
      );
      return;
    }
    // Subscription and local providers have no key to set; only an api-key provider can be missing one.
    if (provider.credential === 'api-key' && !environment[provider.envKey ?? ''])
      issue(
        'error',
        scope,
        'provider-credential-missing',
        `Set ${provider.envKey} through the existing secret mechanism.`,
      );
    requested.add(id);
  };
  checkProvider(config.defaults.provider, 'global');
  for (const source of config.kingdomAccess ?? []) {
    try {
      signetCredentialSchema.parse(await readPrivateJson(source.credentialFile));
    } catch {
      issue(
        'error',
        source.id,
        'integration-credential-unavailable',
        'The integration grant must be an enrolled Signet credential file this Foundry holds, owned and private. Inference installation and run tokens cannot authorize integration reads.',
      );
    }
    issue(
      'warning',
      source.id,
      'integration-access-unverified',
      'The local grant is configured. Kingdom must verify its current Signet, integration, resources and allowance when used.',
    );
  }
  const scopes: Array<readonly [string, FoundryConfig]> = [['global', config]];
  const choruses: Array<readonly [string, boolean]> = [];
  for (const id of Object.keys(config.projects)) {
    try {
      const view = resolveProjectView(config, id)!;
      scopes.push([id, view.config]);
      choruses.push([id, config.projects[id]?.chorus?.enabled === true]);
    } catch {
      issue(
        'error',
        id,
        'invalid-project-configuration',
        'Project overrides could not be resolved. Use explicit list patches and valid layer/agent settings.',
      );
    }
  }
  for (const [scope, effective] of scopes) {
    for (const [id, agent] of Object.entries(effective.agents)) {
      if (!agent.enabled) continue;
      const provider = agent.provider ?? effective.defaults.provider,
        model = agent.model ?? effective.defaults.model;
      profiles.push({ scope, agentId: id, role: agent.kind, provider, model });
      checkProvider(provider, scope);
    }
    if (
      scope !== 'global' &&
      !Object.values(effective.agents).some((agent) => agent.enabled && agent.kind === 'executor')
    )
      issue('warning', scope, 'no-executor', 'This project has no enabled executor.');
    if (scope !== 'global') {
      const overrides = config.projects[scope]!.defaults;
      if (
        overrides &&
        ['kingdomOwnerKey', 'nativeAuthenticationId'].some(
          (key) =>
            key in overrides &&
            overrides[key as keyof typeof overrides] !==
              config.defaults[key as keyof typeof config.defaults],
        )
      )
        issue(
          'error',
          scope,
          'project-authentication-override',
          'Authentication is configured on the Foundry instance. Use explicit thread assignments or a separate instance for a different default Kingdom owner/source.',
        );
    }
  }
  if (!Object.keys(config.projects).length)
    issue('warning', 'global', 'no-projects', 'Add a project and configure its executor.');
  const selectedOwners = new Set(
    [
      config.defaults.kingdomOwnerKey,
      ...Object.values(config.kingdomInferenceAssignments ?? {}).map((item) => item.ownerKey),
    ].filter((id): id is string => !!id),
  );
  for (const source of config.kingdomInference ?? []) {
    if (!selectedOwners.has(source.id)) continue;
    try {
      signetCredentialSchema.parse(await readPrivateJson(source.credentialFile));
    } catch {
      issue(
        'error',
        source.id,
        'kingdom-credential-unavailable',
        "The credential file must hold this Foundry's Signet and be an owned private regular file. Pair again if necessary.",
      );
    }
    issue(
      'warning',
      source.id,
      'kingdom-access-unverified',
      'Local credentials do not prove server authorization, model capacity, renewal policy or budget headroom. Verify with a bounded Kingdom pilot.',
    );
  }
  const selectedNative = new Set([
    config.defaults.nativeAuthenticationId,
    ...Object.values(config.nativeAuthenticationSelections ?? {}),
  ]);
  for (const source of config.nativeAuthentication ?? []) {
    if (!selectedNative.has(source.id)) continue;
    // A login serves the workers of its runtime; one no worker in use runs on is a mismatch.
    if (
      ![...required].some(
        (worker) =>
          (subscriptionWorker(worker) ? SUBSCRIPTION_WORKERS[worker] : 'claude') === source.runtime,
      ) &&
      !(
        subscription && Object.values(subscription.workers).some((login) => login?.id === source.id)
      )
    )
      issue(
        'error',
        source.id,
        'native-runtime-mismatch',
        'The selected credential source belongs to a different native runtime.',
      );
    if (source.mode === 'gateway' && source.credential.type === 'command') {
      try {
        if (!(await stat(source.credential.command)).isFile()) throw Error('Not a helper file');
        await access(source.credential.command, constants.X_OK);
      } catch {
        issue(
          'error',
          source.id,
          'gateway-helper-unavailable',
          'The configured credential helper is missing or not executable. No helper was executed.',
        );
      }
    }
    if (source.mode === 'native-profile') {
      try {
        if (!(await stat(source.profileDirectory)).isDirectory())
          throw Error('Not a profile directory');
      } catch {
        issue(
          'error',
          source.id,
          'native-profile-missing',
          'The selected native profile directory is unavailable.',
        );
      }
    } else if (source.credential.type === 'environment' && !environment[source.credential.variable])
      issue(
        'error',
        source.id,
        'gateway-credential-missing',
        'The configured gateway credential environment variable is absent.',
      );
  }
  const configDir = options.configDir ?? '.foundry',
    integrations = saved.kingdomIntegrations ?? [];
  const listed = options.transport
    ? await listedSignets(
        kingdomInstallationRoot(configDir),
        integrations.map((integration) => integration.url),
      )
    : undefined;
  kingdoms = await Promise.all(
    integrations.map((integration) => inspectKingdom(integration, configDir, issue, listed)),
  );
  if (options.archive) archive = await inspectArchive(options.archive(), issue, options.transport);
  const native = await inspectNativeClis(saved, {
    which: options.which,
    requested,
    // Asked only when provider requests are allowed (the doctor without --offline).
    ...(options.transport ? { loginStatus: options.loginStatus ?? nativeLoginStatus } : {}),
  });
  nativeClis = native.nativeClis;
  issues.push(...native.issues);
  for (const [scope] of choruses) {
    const project = config.projects[scope];
    const problem = project && repositorySettingsProblem(project.path);
    if (problem)
      issue(
        'error',
        scope,
        'repository-settings-unreadable',
        problem.kind === 'unreadable'
          ? `${join(project.path, REPOSITORY_SETTINGS_FILE)} was not read (${problem.message}); none of its settings apply.`
          : `${join(project.path, REPOSITORY_SETTINGS_FILE)} can't be built on this machine (${problem.message}); its threadOnMerge, gloss, defaults, feedback, agents and layers don't apply here (its conversations, steer and blueprintDiagrams still do).`,
      );
  }
  chorus = choruses.map(([scope, enabled]) => ({ scope, enabled }));
  return result();
}

type Issue = (
  severity: ReadinessIssue['severity'],
  scope: string,
  code: string,
  message: string,
) => void;

async function inspectKingdom(
  integration: KingdomIntegration,
  configDir: string,
  issue: Issue,
  listed?: Map<string, Set<string> | null>,
): Promise<ReadinessKingdom> {
  const identity = {
    id: kingdomIntegrationId(integration),
    url: integration.url,
    owner: integration.owner,
    integrationId: integration.integrationId,
    signetId: integration.signetId,
  };
  const pairAgain = `Pair again with bun run kingdom pair --replace --kingdom ${identity.id}.`;
  try {
    const { directory } = kingdomInstallationPaths(configDir, integration.url);
    signetCredentialSchema.parse(
      await readPrivateJson(signetCredentialFile(directory, integration.signetId)),
    );
  } catch {
    issue(
      'error',
      `kingdom:${identity.id}`,
      'kingdom-credential-unavailable',
      `The Signet for ${integration.url} must be an owned private file. ${pairAgain}`,
    );
    return { ...identity, status: 'unavailable' };
  }
  if (!listed) return { ...identity, status: 'unverified' };
  if (listed.get(integration.url)?.has(integration.signetId))
    return { ...identity, status: 'connected' };
  issue(
    'error',
    `kingdom:${identity.id}`,
    'kingdom-unavailable',
    `${integration.url} refused, could not be reached, or no longer lists this Foundry's Signet. Check the Foundry integration in that Kingdom, or ${pairAgain.charAt(0).toLowerCase()}${pairAgain.slice(1)}`,
  );
  return { ...identity, status: 'unavailable' };
}

async function inspectArchive(
  client: ArchiveClient | undefined,
  issue: Issue,
  transport?: typeof fetch,
): Promise<ReadinessArchive> {
  const url = localArchiveUrl();
  if (!client) {
    issue(
      'warning',
      'archive',
      'archive-not-set-up',
      'No local Archive is set up, so captured sessions stay in the Foundry journal. Run bun run archive setup.',
    );
    return { status: 'not-set-up', url };
  }
  if (!transport) return { status: 'unverified', url };
  if ((await archiveStatus(client)).reachable) return { status: 'reachable', url };
  issue(
    'warning',
    'archive',
    'archive-unreachable',
    `The local Archive at ${url} did not answer; captures retry until it does. Start it with bun run archive setup.`,
  );
  return { status: 'unreachable', url };
}
