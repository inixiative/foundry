/**
 * @atlas
 * @kind config
 * @partOf primitive:decisions
 */
import {
  DECISION_MODEL,
  MODEL_REGISTRY,
  registryModel,
  SUBSCRIPTION_WORKER_MODELS,
} from '@inixiative/foundry-core';
import { z } from 'zod';
import {
  mainThreadRequirement,
  SUBSCRIPTION_WORKERS,
  type SubscriptionWorker,
  subscriptionWorker,
} from '../models/registry';
import { providerEnabled } from '../models/vendors';
import {
  type AgentSettingsConfig,
  type FoundryConfig,
  isAgentExtension,
  type ProjectAgentSettings,
} from '../viewer/config';
import { resolveProjectView } from '../viewer/config-resolve';
import { defaultProfileSource, type NativeProfileSource } from './default-profiles';
import type { NativeRuntime } from './native-authentication';
import { assertProfile } from './private-profile';

export const SUBSCRIPTION_DECISIONS = 'subscription-decisions';
const model = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/);
/** Optional overrides of subscription mode. Every field has a default. */
export const subscriptionSettingsSchema = z
  .object({
    decisionSourceId: z.string().uuid().optional(),
    model: model.optional(),
  })
  .strict();
export type SubscriptionSettings = z.infer<typeof subscriptionSettingsSchema>;
/** Every registered main thread (the global default worker and each enabled executor, globally and in project
 * overrides) runs on a main-thread lab. Whether it runs here is the mode's concern: `resolveSubscriptionPolicy`. */
export function assertMainThreadLabs(config: FoundryConfig): void {
  const providers = [config.defaults.provider];
  for (const agent of Object.values(config.agents))
    if (agent.kind === 'executor' && agent.enabled !== false)
      providers.push(agent.provider ?? config.defaults.provider);
  for (const project of Object.values(config.projects ?? {})) {
    const fallback = project.defaults?.provider ?? config.defaults.provider;
    providers.push(fallback);
    for (const agent of Object.values(project.agents ?? {})) {
      const inherited = isAgentExtension(agent) ? config.agents[agent.extends] : undefined;
      if (
        (inherited?.kind ?? (agent as AgentSettingsConfig).kind) === 'executor' &&
        (agent.enabled ?? inherited?.enabled) !== false
      )
        providers.push(agent.provider ?? inherited?.provider ?? fallback);
    }
  }
  for (const provider of providers) {
    // Unregistered ids are adapters supplied in code (tests, Oracle); only registered labs are classified.
    const requirement = MODEL_REGISTRY[provider] && mainThreadRequirement(provider, true);
    if (requirement) throw Error(requirement);
  }
}

/**
 * Why `modelId` cannot run on this subscription worker, or undefined when it can. The default is
 * only the default: an executor, a project or a thread may choose any model the worker's harness
 * runs (its registry entry), and nothing else, so a choice never reaches another provider.
 */
export function workerModelRequirement(
  worker: SubscriptionWorker,
  modelId: string,
): string | undefined {
  if (registryModel(worker, modelId)) return undefined;
  const known = MODEL_REGISTRY[worker]?.models.map((entry) => entry.id) ?? [];
  return `${modelId} is not a ${worker} model; choose one of ${known.join(', ')}`;
}

export interface SubscriptionPolicy {
  model: string;
}

export interface SubscriptionResolution {
  policy: SubscriptionPolicy;
  /** Each usable subscription worker's login: its vendor's subscription mode is on and (at startup) the login exists. */
  workers: Partial<Record<SubscriptionWorker, NativeProfileSource>>;
  /** Each usable worker's logins, its primary (`workers`) among them: several are balanced (login-pool.ts). */
  pools: Partial<Record<SubscriptionWorker, NativeProfileSource[]>>;
  /** Why each other worker is not usable (its vendor's subscription mode is on, its login is not). */
  unavailable: Partial<Record<SubscriptionWorker, string>>;
  /** Every worker a thread may name: its vendor's subscription mode is on, or a project defaults to it.
   * Each gets an adapter; one without a login runs only a Kingdom-capacity project's threads. */
  offered: SubscriptionWorker[];
  decision: DecisionProfileSource;
  /** Effective configuration: the decision defaults are the subscription decision profile. */
  config: FoundryConfig;
}

/** The login decisions run on: Claude's (the project Warden hosts); never Codex's or Muse Code's. */
export type DecisionProfileSource = NativeProfileSource & { runtime: 'claude' };
const isDecisionSource = (source: NativeProfileSource): source is DecisionProfileSource =>
  source.runtime === 'claude';

/** The subscription worker each main thread runs on by default: the global default and every enabled project's. */
export function defaultWorkers(
  config: FoundryConfig,
  options: { onThisMachine?: boolean } = {},
): Map<string, string> {
  const defaults = new Map<string, string>([['global', config.defaults.provider]]);
  for (const [id, project] of Object.entries(config.projects ?? {}))
    if (project.enabled !== false && !(options.onThisMachine && project.capacity === 'kingdom'))
      defaults.set(`project ${id}`, project.defaults?.provider ?? config.defaults.provider);
  return defaults;
}

/** A worker's adapter default model: the global model on the global worker, else the worker's own. */
export function workerDefaultModel(config: FoundryConfig, worker: string): string {
  return worker === config.defaults.provider
    ? config.defaults.model
    : (SUBSCRIPTION_WORKER_MODELS[worker as keyof typeof SUBSCRIPTION_WORKER_MODELS] ??
        config.defaults.model);
}

/** How a runtime with several logins chooses one: agent-session's routing strategies. */
export const LOGIN_ROUTINGS = ['quartile-balanced', 'owner-first', 'priority-balanced'] as const;
export type LoginRouting = (typeof LOGIN_ROUTINGS)[number];
/** The pooled runtimes: Muse Code keeps one login (agent-session does not pool Muse yet). */
export const POOLED_RUNTIMES = ['claude', 'codex'] as const;
export type PooledRuntime = (typeof POOLED_RUNTIMES)[number];

/**
 * One runtime's balancing: the routing, the login `owner-first` prefers, and `pinned` (the scale
 * off: every launch runs on the preferred login). Pinning keeps the routing for when it is turned back on.
 */
export interface LoginPoolSettings {
  routing?: LoginRouting;
  preferredLoginId?: string;
  pinned?: boolean;
}
export type LoginPoolsSettings = Partial<Record<PooledRuntime, LoginPoolSettings>>;

export function validateLoginPools(where: string, pools: unknown): void {
  if (pools === undefined) return;
  if (!pools || typeof pools !== 'object' || Array.isArray(pools))
    throw Error(`${where} must be an object keyed by runtime (claude, codex)`);
  for (const [runtime, pool] of Object.entries(pools as Record<string, unknown>)) {
    if (!(POOLED_RUNTIMES as readonly string[]).includes(runtime))
      throw Error(`${where}.${runtime}: only ${POOLED_RUNTIMES.join(' and ')} logins are pooled`);
    if (!pool || typeof pool !== 'object' || Array.isArray(pool))
      throw Error(`${where}.${runtime} must be { routing?, preferredLoginId?, pinned? }`);
    for (const key of Object.keys(pool))
      if (key !== 'routing' && key !== 'preferredLoginId' && key !== 'pinned')
        throw Error(
          `${where}.${runtime}.${key} is not a pool setting (routing, preferredLoginId, pinned)`,
        );
    const { routing, preferredLoginId, pinned } = pool as LoginPoolSettings;
    if (pinned !== undefined && typeof pinned !== 'boolean')
      throw Error(`${where}.${runtime}.pinned must be true or false`);
    if (routing !== undefined && !LOGIN_ROUTINGS.includes(routing))
      throw Error(`${where}.${runtime}.routing must be one of ${LOGIN_ROUTINGS.join(', ')}`);
    if (preferredLoginId !== undefined && typeof preferredLoginId !== 'string')
      throw Error(`${where}.${runtime}.preferredLoginId must be a login id`);
  }
}

/** A runtime's pool settings: the project's (yours) over the Foundry-wide ones. */
export function loginPoolSettings(
  config: Pick<FoundryConfig, 'subscriptionPools' | 'projects'>,
  runtime: PooledRuntime,
  projectId?: string,
): LoginPoolSettings & { from: 'project' | 'foundry' | 'default' } {
  const project = projectId
    ? config.projects?.[projectId]?.subscriptionPools?.[runtime]
    : undefined;
  const global = config.subscriptionPools?.[runtime];
  const routing = project?.routing ?? global?.routing;
  const preferredLoginId = project?.preferredLoginId ?? global?.preferredLoginId;
  const pinned = project?.pinned ?? global?.pinned;
  return {
    ...(routing ? { routing } : {}),
    ...(preferredLoginId ? { preferredLoginId } : {}),
    ...(pinned ? { pinned } : {}),
    from: project && Object.keys(project).length ? 'project' : global ? 'foundry' : 'default',
  };
}

/**
 * Every login of a runtime, in the order they were added: each configured native profile of that
 * runtime (not the decision login when it is the only one), else the runtime's default profile
 * location. The first is the primary login: `defaults.nativeAuthenticationId` when it names one of
 * them, else the first. Several logins are a pool (Aron, 2026-11-02: "I have 3 subs").
 */
export function runtimeLogins(
  config: FoundryConfig,
  runtime: NativeRuntime,
): { primary: NativeProfileSource; logins: NativeProfileSource[] } {
  const named = config.defaults.nativeAuthenticationId
    ? config.nativeAuthentication?.find(
        (item) => item.id === config.defaults.nativeAuthenticationId,
      )
    : undefined;
  if (config.defaults.nativeAuthenticationId && !named)
    throw Error('Subscription-only execution requires native profile sources');
  if (named?.runtime === runtime && named.mode !== 'native-profile')
    throw Error('Subscription-only execution requires native profile sources');
  // The decision login is the Wardens', never a main thread's, unless it is also the named primary.
  const decisionId = config.subscriptionOnly?.decisionSourceId;
  const configured = (config.nativeAuthentication ?? []).filter(
    (item): item is NativeProfileSource =>
      item.runtime === runtime &&
      item.mode === 'native-profile' &&
      (item.id !== decisionId || item.id === config.defaults.nativeAuthenticationId),
  );
  // A runtime whose only configured sources are the decision login runs main threads on its default profile.
  if (!configured.length) {
    const fallback = defaultProfileSource(runtime);
    return { primary: fallback, logins: [fallback] };
  }
  // Muse Code, Antigravity and Gemini CLI each run one login; more than one is not a pool.
  if (runtime === 'muse' && configured.length > 1)
    throw Error(
      `Several Muse Code logins are configured (${configured.map((item) => item.id).join(', ')}); Muse Code runs one login`,
    );
  if ((runtime === 'agy' || runtime === 'gemini') && configured.length > 1) {
    const label = runtime === 'agy' ? 'Antigravity' : 'Gemini CLI';
    throw Error(
      `Several ${label} logins are configured (${configured.map((item) => item.id).join(', ')}); ${label} runs one login`,
    );
  }
  const primary = named?.runtime === runtime ? (named as NativeProfileSource) : configured[0]!;
  return { primary, logins: configured };
}

/**
 * A runtime's logins that can run now (read live, so a login added or removed in Settings applies to
 * the next launch): each configured one whose profile is usable, its primary first when usable.
 */
export function usableLogins(
  config: FoundryConfig,
  runtime: NativeRuntime,
): { primary: NativeProfileSource; logins: NativeProfileSource[] } {
  const { primary, logins } = runtimeLogins(config, runtime);
  const configured = new Set((config.nativeAuthentication ?? []).map((item) => item.id));
  const usable = logins.filter((login) => {
    // The default location was checked at startup; configured logins are checked as they are read.
    if (!configured.has(login.id)) return true;
    try {
      assertProfile(login.profileDirectory, login.runtime);
      return true;
    } catch {
      return false;
    }
  });
  return {
    primary: usable.includes(primary) ? primary : (usable[0] ?? primary),
    logins: usable,
  };
}

/**
 * Subscription-only is the default. `apiTokens: true` is the only way to construct API
 * providers. Without it every main thread runs on a subscription worker (Claude Code, Codex or Muse Code, its
 * project's default or the one chosen for the thread) and the decision profile (a Claude login) on
 * subscription logins, referenced in place, with no paid fallback.
 *
 * `startup` also checks the default login locations; configuration saves validate structure and
 * explicit profiles only.
 */
export function resolveSubscriptionPolicy(
  config: FoundryConfig,
  options: { startup?: boolean } = {},
): SubscriptionResolution | undefined {
  if (config.apiTokens !== undefined && typeof config.apiTokens !== 'boolean')
    throw Error('apiTokens must be true or false');
  if (config.apiTokens) {
    if (config.subscriptionOnly !== undefined)
      throw Error('apiTokens and subscriptionOnly are exclusive; remove one of them');
    return undefined;
  }
  const parsed = subscriptionSettingsSchema.safeParse(config.subscriptionOnly ?? {});
  if (!parsed.success)
    throw Error(
      parsed.error.issues
        .map((issue) => `${['subscriptionOnly', ...issue.path].join('.')}: ${issue.message}`)
        .join('; '),
    );
  const settings = parsed.data;
  if (
    config.kingdomInference?.length ||
    config.defaults.kingdomOwnerKey ||
    Object.keys(config.kingdomInferenceAssignments ?? {}).length ||
    Object.keys(config.nativeAuthenticationSelections ?? {}).length
  )
    throw Error(
      'Subscription-only startup requires fixed native profile selections, without gateway or per-thread overrides; set apiTokens: true for other sources',
    );
  const defaults = defaultWorkers(config);
  for (const provider of new Set(defaults.values())) {
    const requirement = mainThreadRequirement(provider, false);
    if (requirement || !subscriptionWorker(provider))
      throw Error(`Subscription-only mode: ${requirement}`);
  }
  const explicit = (id: string) => {
    const found = config.nativeAuthentication?.find((item) => item.id === id);
    if (!found || found.mode !== 'native-profile')
      throw Error('Subscription-only execution requires native profile sources');
    assertProfile(found.profileDirectory, found.runtime);
    return found;
  };
  // Every worker whose vendor's subscription mode is on (or a project's default) is offered, and
  // runs threads on its runtime's one login. A default worker of a thread that runs on this machine
  // must have that login; a Kingdom-capacity project's threads run on its pool, never on it.
  const workers: Partial<Record<SubscriptionWorker, NativeProfileSource>> = {};
  const pools: Partial<Record<SubscriptionWorker, NativeProfileSource[]>> = {};
  const unavailable: Partial<Record<SubscriptionWorker, string>> = {};
  const offered: SubscriptionWorker[] = [];
  const required = new Set(defaultWorkers(config, { onThisMachine: true }).values());
  const projectDefaults = new Set(defaults.values());
  for (const worker of Object.keys(SUBSCRIPTION_WORKERS) as SubscriptionWorker[]) {
    if (!projectDefaults.has(worker) && !providerEnabled(config, worker)) continue;
    offered.push(worker);
    try {
      const { primary, logins } = runtimeLogins(config, SUBSCRIPTION_WORKERS[worker]);
      const configured = new Set((config.nativeAuthentication ?? []).map((item) => item.id));
      // Configured logins are checked on every save, the default location only at startup. A login
      // whose profile is unusable is left out of the pool; the worker needs at least one usable.
      const usable: NativeProfileSource[] = [];
      const refusals: string[] = [];
      for (const login of logins)
        try {
          if (options.startup || configured.has(login.id))
            assertProfile(login.profileDirectory, login.runtime);
          usable.push(login);
        } catch (error) {
          refusals.push(
            `${login.runtime} subscription profile unavailable at ${login.profileDirectory}: ${(error as Error).message}`,
          );
        }
      if (!usable.length) throw Error(refusals.join('; '));
      workers[worker] = usable.includes(primary) ? primary : usable[0]!;
      pools[worker] = usable;
    } catch (error) {
      if (required.has(worker)) throw error;
      unavailable[worker] = (error as Error).message;
    }
  }
  const source = settings.decisionSourceId
    ? explicit(settings.decisionSourceId)
    : defaultProfileSource('claude');
  // Decisions run in the project Warden hosts, on a Claude login; other native harnesses run main threads only.
  if (!isDecisionSource(source))
    throw Error(
      source.runtime === 'codex' || source.runtime === 'muse'
        ? 'subscriptionOnly.decisionSourceId must be a Claude login; Codex and Muse Code run main threads only'
        : `subscriptionOnly.decisionSourceId must be a Claude login; ${source.runtime} runs main threads only`,
    );
  const decision = source;
  const policy: SubscriptionPolicy = {
    // The setup wizard records the decision model as the subscription decision default.
    model:
      settings.model ??
      (config.defaults.decisionProvider === SUBSCRIPTION_DECISIONS
        ? config.defaults.decisionModel
        : undefined) ??
      DECISION_MODEL,
  };
  // A model registered only on Codex cannot decide, e.g. a Codex model recorded as the decision model.
  if (registryModel('codex', policy.model) && !registryModel('claude-code', policy.model))
    throw Error(
      `Decision model ${policy.model} is a codex model; decisions run on Claude: set subscriptionOnly.model or defaults.decisionModel to a Claude model`,
    );
  // Workers and decisions are shared holders of their logins, like interactive sessions on them.
  const logins = new Set(
    Object.values(pools).flatMap((pool) => (pool ?? []).map((login) => login.id)),
  );

  const effective = withSubscriptionDecisionDefaults(config, policy.model);
  // Each view is checked against its own worker: the global defaults, then every project's.
  const check = (view: FoundryConfig, pooled = false) => {
    const worker = view.defaults.provider;
    if (!subscriptionWorker(worker) || !(pooled ? offered.includes(worker) : workers[worker]))
      throw Error(
        `Subscription-only mode: ${mainThreadRequirement(worker, false) ?? `the ${worker} worker has no usable login`}`,
      );
    if (
      (view.defaults.nativeAuthenticationId !== undefined &&
        !logins.has(view.defaults.nativeAuthenticationId)) ||
      view.defaults.kingdomOwnerKey ||
      view.defaults.decisionProvider !== SUBSCRIPTION_DECISIONS ||
      view.defaults.decisionModel !== policy.model
    )
      throw Error(
        'Subscription-only defaults require a configured worker login and the subscription decision model',
      );
    model.parse(view.defaults.model);
    // A main-thread model other than the global default must be one the worker runs.
    const workerModel = (chosen: string) => {
      const refusal =
        chosen === config.defaults.model && worker === config.defaults.provider
          ? undefined
          : workerModelRequirement(worker, chosen);
      if (refusal) throw Error(`Subscription-only mode: ${refusal}`);
    };
    workerModel(view.defaults.model);
    for (const agent of Object.values(view.agents)) {
      if (!agent.enabled) continue;
      if ((agent.provider ?? view.defaults.provider) !== worker)
        throw Error('Subscription-only agent provider override refused');
      workerModel(agent.model ?? view.defaults.model);
    }
  };
  check(effective);
  for (const [id, project] of Object.entries(effective.projects))
    check(
      resolveProjectView(effective, id, { repository: false })!.config,
      project.capacity === 'kingdom',
    );
  return structuredClone({
    policy,
    workers,
    pools,
    unavailable,
    offered,
    decision,
    config: effective,
  });
}

/**
 * Why a thread cannot run on `worker` in `view` (its project's view), or undefined when it can.
 * Checked when a thread is created, restored or reopened, so a vendor turned off since is refused.
 * There is never a fallback: no other login, no API provider.
 */
export function threadWorkerRequirement(
  resolution: SubscriptionResolution | undefined,
  view: FoundryConfig,
  worker: string,
  projectId?: string,
): string | undefined {
  if (worker === view.defaults.provider && !resolution) return undefined;
  if (view.apiTokens === true || !resolution)
    return `With apiTokens on, every thread runs on the default provider ${view.defaults.provider}; ${worker} is refused`;
  if (!subscriptionWorker(worker))
    return `${worker} is not a subscription worker; a thread runs on ${Object.keys(SUBSCRIPTION_WORKERS).join(' or ')}`;
  if (!providerEnabled(view, worker))
    return `The ${worker} worker is off: turn on its vendor's subscription mode`;
  if (!resolution.offered.includes(worker))
    return `The ${worker} worker was not started with Foundry; restart Foundry`;
  // A Kingdom-capacity project's threads run on its pool, which refuses a runtime it has no login for;
  // a pooled thread never falls back to this machine's login.
  if (projectId && view.projects[projectId]?.capacity === 'kingdom') return undefined;
  if (!resolution.workers[worker])
    return `The ${worker} worker has no usable login${resolution.unavailable[worker] ? ` (${resolution.unavailable[worker]})` : ''}; log in with its CLI and restart Foundry`;
  return undefined;
}

/** The global and project decision defaults as the subscription decision profile. */
function withSubscriptionDecisionDefaults(
  config: FoundryConfig,
  decisionModel: string,
): FoundryConfig {
  const effective = structuredClone(config);
  effective.defaults = {
    ...effective.defaults,
    decisionProvider: SUBSCRIPTION_DECISIONS,
    decisionModel,
  };
  for (const project of Object.values(effective.projects))
    if (
      project.defaults &&
      ('decisionProvider' in project.defaults || 'decisionModel' in project.defaults)
    )
      project.defaults = {
        ...project.defaults,
        decisionProvider: SUBSCRIPTION_DECISIONS,
        decisionModel,
      };
  return effective;
}
