/**
 * @atlas
 * @kind config
 * @partOf feature:viewer, primitive:settings
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  hierarchyFingerprint,
  registryModel,
  SUBSCRIPTION_WORKER_MODELS,
} from '@inixiative/foundry-core';
import { writeFileAtomic } from '../client/private-file';
import { SUBSCRIPTION_WORKERS } from '../models/registry';
import { effectiveThreadRole } from '../prompts/instruction-settings';
import {
  type AgentExtension,
  type AgentSettingsConfig,
  type BrowserConfig,
  type BrowserConfigOverride,
  checkProjectView,
  type FoundryConfig,
  isAgentExtension,
  type LayerSettingsConfig,
  type LayerSettingsOverride,
  type ListPatch,
  type ProjectSettingsConfig,
  personalOnlySetting,
  REPOSITORY_SETTING_KEYS,
  type RepositorySettingKey,
  UNSAFE_SETTING_SEGMENTS,
  validateRepositoryProject,
} from './config';

/** The repository's own settings file, under the checkout (`<project>/.foundry/project.json`). */
export const REPOSITORY_SETTINGS_FILE = '.foundry/project.json';

export type MergeOrigin = 'global' | 'project' | 'merged';
export type MergeStrategy =
  | 'inherit'
  | 'override'
  | 'replace'
  | 'merge'
  | 'extend'
  | 'clear'
  | 'project-only';

/** Where one composed chunk of a resolved value came from. */
export interface ChunkProvenance {
  origin: 'global' | 'project';
  /** Global agent or layer id, or project id. */
  from: string;
  heading: string;
  value: unknown;
}

export interface FieldProvenance {
  origin: MergeOrigin;
  strategy: MergeStrategy;
  globalValue?: unknown;
  projectValue?: unknown;
  resolvedValue: unknown;
  /** Composed values only: each chunk, in order. */
  chunks?: ChunkProvenance[];
}

export interface ResolvedAgentDefinition {
  id: string;
  scope: 'global' | 'project-extension' | 'project-standalone';
  /** The global agent a project extension composes with. */
  extends?: string;
  config: AgentSettingsConfig;
  fields: Record<string, FieldProvenance>;
}

/** Which layer a project setting's value came from: personal settings cascade over the repository's, over the default. */
export type SettingLayer = 'settings' | 'repository' | 'default';

/** Which layer a setting came from: this machine's settings over the repository's file over the default. */
export const settingLayer = (mineSet: boolean, theirsSet: boolean): SettingLayer =>
  mineSet ? 'settings' : theirsSet ? 'repository' : 'default';

export interface ResolvedLayerDefinition {
  id: string;
  scope: 'global' | 'project-override' | 'project-only';
  config: LayerSettingsConfig;
  fields: Record<string, FieldProvenance>;
}

export interface ResolvedProjectView {
  config: FoundryConfig;
  layers: ResolvedLayerDefinition[];
  agents: ResolvedAgentDefinition[];
}

function dedupe<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function isListPatch<T>(value: unknown): value is ListPatch<T> {
  return !!value && !Array.isArray(value) && typeof value === 'object';
}

function pruneUndefined<T extends Record<string, unknown>>(value: T): T {
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  return Object.fromEntries(entries) as T;
}

function validateListPatch<T>(
  value: ListPatch<T> | undefined,
  label: string,
): ListPatch<T> | undefined {
  if (value === undefined) return undefined;
  if (!isListPatch<T>(value)) {
    throw new Error(
      `[config] ${label} must use explicit list patch syntax: { replace: [...] } or { append/remove: [...] }`,
    );
  }

  const record = value as Record<string, unknown>;
  const hasReplace = 'replace' in record;
  const hasAppend = 'append' in record;
  const hasRemove = 'remove' in record;

  if (!hasReplace && !hasAppend && !hasRemove) {
    throw new Error(`[config] ${label} must include replace, append, or remove`);
  }
  if (hasReplace && (hasAppend || hasRemove)) {
    throw new Error(`[config] ${label} cannot mix replace with append/remove`);
  }
  if (hasReplace && !Array.isArray(record.replace)) {
    throw new Error(`[config] ${label}.replace must be an array`);
  }
  if (hasAppend && !Array.isArray(record.append)) {
    throw new Error(`[config] ${label}.append must be an array`);
  }
  if (hasRemove && !Array.isArray(record.remove)) {
    throw new Error(`[config] ${label}.remove must be an array`);
  }
  if (
    !hasReplace &&
    !(record.append as unknown[] | undefined)?.length &&
    !(record.remove as unknown[] | undefined)?.length
  ) {
    throw new Error(`[config] ${label} must append or remove at least one value`);
  }

  return value;
}

function scalarField<T>(
  base: T | undefined,
  override: T | undefined,
  scope: ResolvedLayerDefinition['scope'] | 'agent-override' | 'agent-only',
): { value: T | undefined; provenance: FieldProvenance } {
  if (override === undefined) {
    return {
      value: base,
      provenance: {
        origin: scope === 'project-only' || scope === 'agent-only' ? 'project' : 'global',
        strategy: scope === 'project-only' || scope === 'agent-only' ? 'project-only' : 'inherit',
        globalValue: base,
        resolvedValue: base,
      },
    };
  }

  return {
    value: override,
    provenance: {
      origin: base === undefined ? 'project' : 'project',
      strategy: base === undefined ? 'project-only' : 'override',
      globalValue: base,
      projectValue: override,
      resolvedValue: override,
    },
  };
}

function listField<T>(
  base: T[] | undefined,
  override: ListPatch<T> | undefined,
  scope: ResolvedLayerDefinition['scope'] | 'agent-override' | 'agent-only',
  label: string,
): { value: T[] | undefined; provenance: FieldProvenance } {
  const patch = validateListPatch(override, label);

  if (patch === undefined) {
    return {
      value: base ? [...base] : base,
      provenance: {
        origin: scope === 'project-only' || scope === 'agent-only' ? 'project' : 'global',
        strategy: scope === 'project-only' || scope === 'agent-only' ? 'project-only' : 'inherit',
        globalValue: base,
        resolvedValue: base,
      },
    };
  }

  if ('replace' in patch) {
    const replaced = dedupe(patch.replace);
    return {
      value: replaced,
      provenance: {
        origin: 'project',
        strategy: base === undefined ? 'project-only' : 'replace',
        globalValue: base,
        projectValue: patch,
        resolvedValue: replaced,
      },
    };
  }

  if (base === undefined && !patch.append?.length) {
    throw new Error(`[config] ${label} cannot remove from an undefined base list`);
  }

  let current = base ? [...base] : [];

  if (patch.append?.length) {
    current = dedupe([...current, ...patch.append]);
  }

  if (patch.remove?.length) {
    const removals = new Set(patch.remove);
    current = current.filter((item) => !removals.has(item));
  }

  const result = current.length > 0 ? current : base === undefined ? undefined : current;

  return {
    value: result,
    provenance: {
      origin: base === undefined ? 'project' : 'merged',
      strategy: base === undefined ? 'project-only' : 'merge',
      globalValue: base,
      projectValue: patch,
      resolvedValue: result,
    },
  };
}

function browserField(
  base: BrowserConfig | undefined,
  override: BrowserConfigOverride | null | undefined,
  scope: ResolvedLayerDefinition['scope'] | 'agent-override' | 'agent-only',
  label: string,
): { value: BrowserConfig | undefined; provenance: FieldProvenance } {
  if (override === undefined) {
    return {
      value: base ? { ...base } : undefined,
      provenance: {
        origin: scope === 'project-only' || scope === 'agent-only' ? 'project' : 'global',
        strategy: scope === 'project-only' || scope === 'agent-only' ? 'project-only' : 'inherit',
        globalValue: base,
        resolvedValue: base,
      },
    };
  }

  if (override === null) {
    return {
      value: undefined,
      provenance: {
        origin: 'project',
        strategy: 'clear',
        globalValue: base,
        projectValue: null,
        resolvedValue: undefined,
      },
    };
  }

  const mode = scalarField(base?.mode, override.mode, scope);
  const shareSession = scalarField(base?.shareSession, override.shareSession, scope);
  const screenshots = scalarField(base?.screenshots, override.screenshots, scope);
  const maxNavigations = scalarField(base?.maxNavigations, override.maxNavigations, scope);
  const allowedUrls = listField(
    base?.allowedUrls,
    override.allowedUrls,
    scope,
    `${label}.allowedUrls`,
  );
  const blockedUrls = listField(
    base?.blockedUrls,
    override.blockedUrls,
    scope,
    `${label}.blockedUrls`,
  );

  const value = pruneUndefined({
    mode: mode.value,
    shareSession: shareSession.value,
    screenshots: screenshots.value,
    maxNavigations: maxNavigations.value,
    allowedUrls: allowedUrls.value,
    blockedUrls: blockedUrls.value,
  }) as BrowserConfig;

  const hasAny = Object.keys(value).length > 0;
  const origin = [mode, shareSession, screenshots, maxNavigations, allowedUrls, blockedUrls].some(
    (f) => f.provenance.origin === 'merged',
  )
    ? 'merged'
    : [mode, shareSession, screenshots, maxNavigations, allowedUrls, blockedUrls].some(
          (f) => f.provenance.origin === 'project',
        )
      ? 'project'
      : 'global';
  const strategy = [allowedUrls, blockedUrls].some((f) => f.provenance.strategy === 'merge')
    ? 'merge'
    : base === undefined
      ? 'project-only'
      : 'override';

  return {
    value: hasAny ? value : undefined,
    provenance: {
      origin,
      strategy,
      globalValue: base,
      projectValue: override,
      resolvedValue: hasAny ? value : undefined,
    },
  };
}

const projectName = (projectId: string, project: ProjectSettingsConfig) =>
  project.label || projectId;

/** Concatenates chunks under a heading each; a single chunk stands alone. */
export function composeChunks(chunks: ReadonlyArray<{ heading: string; text: string }>): string {
  const present = chunks.filter((chunk) => chunk.text.trim());
  if (present.length < 2) return present[0]?.text ?? '';
  return present.map((chunk) => `## ${chunk.heading}\n\n${chunk.text.trim()}`).join('\n\n');
}

function globalAgent(id: string, agent: AgentSettingsConfig): ResolvedAgentDefinition {
  const fields: Record<string, FieldProvenance> = {};
  for (const [key, value] of Object.entries(agent))
    if (key !== 'id')
      fields[key] = {
        origin: 'global',
        strategy: 'inherit',
        globalValue: value,
        resolvedValue: value,
      };
  return { id, scope: 'global', config: agent, fields };
}

function standaloneAgent(
  id: string,
  agent: AgentSettingsConfig,
  base: AgentSettingsConfig | undefined,
): ResolvedAgentDefinition {
  if (
    typeof agent.kind !== 'string' ||
    typeof agent.prompt !== 'string' ||
    typeof agent.enabled !== 'boolean'
  )
    throw new Error(
      `[config] project agent ${JSON.stringify(id)} is standalone and needs a full definition (kind, prompt, enabled), or "extends" a global agent`,
    );
  const config = { ...agent, id };
  const fields: Record<string, FieldProvenance> = {};
  for (const [key, value] of Object.entries(config))
    if (key !== 'id')
      fields[key] = {
        origin: 'project',
        strategy: base ? 'replace' : 'project-only',
        ...(base ? { globalValue: (base as unknown as Record<string, unknown>)[key] } : {}),
        projectValue: value,
        resolvedValue: value,
      };
  return { id, scope: 'project-standalone', config, fields };
}

const EXTENSION_KEYS = new Set([
  'extends',
  'prompt',
  'override',
  'provider',
  'model',
  'temperature',
  'tools',
  'thinking',
  'permissions',
  'timeout',
  'cacheControl',
  'enabled',
  'invocation',
  'description',
  'browser',
]);

/** A project agent extending a global one: its instructions compose here. */
function extendAgent(
  id: string,
  base: AgentSettingsConfig,
  extension: AgentExtension,
  projectId: string,
  project: ProjectSettingsConfig,
): ResolvedAgentDefinition {
  const scope = 'agent-override';
  const fields: Record<string, FieldProvenance> = {};
  const resolved: AgentSettingsConfig = { ...base, id };
  const label = `project.agents.${id}`;
  for (const key of Object.keys(extension))
    if (!EXTENSION_KEYS.has(key))
      throw new Error(
        `[config] ${label}.${key} cannot be set on an extension; identity comes from ${JSON.stringify(extension.extends)}`,
      );
  const overrides = new Set(extension.override ?? []);
  for (const chunk of overrides)
    if (chunk !== 'instructions')
      throw new Error(`[config] ${label}.override names unknown chunk ${JSON.stringify(chunk)}`);
  if (overrides.has('instructions') && typeof extension.prompt !== 'string')
    throw new Error(`[config] ${label} overrides instructions without a prompt`);

  const chunks: ChunkProvenance[] = [
    ...(overrides.has('instructions')
      ? []
      : [
          {
            origin: 'global' as const,
            from: extension.extends,
            heading: `Global instructions (${extension.extends})`,
            value: base.prompt,
          },
        ]),
    ...(extension.prompt?.trim()
      ? [
          {
            origin: 'project' as const,
            from: projectId,
            heading: `Project instructions (${projectName(projectId, project)})`,
            value: extension.prompt,
          },
        ]
      : []),
  ];
  resolved.prompt = composeChunks(
    chunks.map((chunk) => ({ heading: chunk.heading, text: String(chunk.value) })),
  );
  fields.prompt = {
    origin: chunks.every((chunk) => chunk.origin === 'global')
      ? 'global'
      : chunks.every((chunk) => chunk.origin === 'project')
        ? 'project'
        : 'merged',
    strategy: overrides.has('instructions')
      ? 'override'
      : extension.prompt?.trim()
        ? 'extend'
        : 'inherit',
    globalValue: base.prompt,
    ...(extension.prompt !== undefined ? { projectValue: extension.prompt } : {}),
    resolvedValue: resolved.prompt,
    chunks,
  };

  const scalars = [
    'provider',
    'model',
    'temperature',
    'tools',
    'thinking',
    'permissions',
    'timeout',
    'cacheControl',
    'enabled',
    'invocation',
    'description',
  ] as const;
  const target = resolved as unknown as Record<string, unknown>;
  for (const key of scalars) {
    const field = scalarField<unknown>(base[key], extension[key], scope);
    if (field.value === undefined) delete target[key];
    else target[key] = field.value;
    fields[key] = field.provenance;
  }
  const browser = browserField(base.browser, extension.browser, scope, `${label}.browser`);
  if (browser.value === undefined) delete resolved.browser;
  else resolved.browser = browser.value;
  fields.browser = browser.provenance;
  return { id, scope: 'project-extension', extends: extension.extends, config: resolved, fields };
}

function resolveLayerDefinition(
  id: string,
  base: LayerSettingsConfig | undefined,
  override: LayerSettingsOverride | undefined,
): ResolvedLayerDefinition {
  const scope: ResolvedLayerDefinition['scope'] = base
    ? override
      ? 'project-override'
      : 'global'
    : 'project-only';

  const project = override ?? {};
  const resolved: Partial<LayerSettingsConfig> = { id };
  const fields: Record<string, FieldProvenance> = {};

  const domain = scalarField(base?.domain, project.domain, scope);
  resolved.domain = domain.value;
  fields.domain = domain.provenance;

  const prompt = scalarField(base?.prompt, project.prompt, scope);
  resolved.prompt = prompt.value;
  fields.prompt = prompt.provenance;

  // Content segment follows the same scalar policy as every other layer field
  // (inherit, override, project-only). The key is written only when a value is
  // declared, so legacy definitions without metadata stay without it.
  const segment = scalarField(base?.segment, project.segment, scope);
  if (segment.value !== undefined) resolved.segment = segment.value;
  fields.segment = segment.provenance;

  const sourceIds = listField(
    base?.sourceIds,
    project.sourceIds,
    scope,
    `project.layers.${id}.sourceIds`,
  );
  resolved.sourceIds = sourceIds.value ?? [];
  fields.sourceIds = sourceIds.provenance;

  const staleness = scalarField(base?.staleness, project.staleness, scope);
  resolved.staleness = staleness.value;
  fields.staleness = staleness.provenance;

  const writers = listField(base?.writers, project.writers, scope, `project.layers.${id}.writers`);
  resolved.writers = writers.value;
  fields.writers = writers.provenance;

  const enabled = scalarField(base?.enabled, project.enabled, scope);
  resolved.enabled = enabled.value;
  fields.enabled = enabled.provenance;

  const activation = scalarField(base?.activation, project.activation, scope);
  resolved.activation = activation.value;
  fields.activation = activation.provenance;

  return {
    id,
    scope,
    config: resolved as LayerSettingsConfig,
    fields,
  };
}

/** The repository's settings: every project setting the team shares (`REPOSITORY_SETTING_KEYS`). */
export type RepositoryProjectSettings = Partial<Pick<ProjectSettingsConfig, RepositorySettingKey>>;

const repositoryCache = new Map<string, { stamp: string; read: RepositorySettingsRead }>();
type RepositorySettingsRead =
  | ({ file: string; error?: string } & RepositoryProjectSettings)
  | undefined;

/**
 * The repository's own settings (`<project>/.foundry/project.json`), every key a project setting the
 * team shares (Aron 2026-10-16). Checked by the same rules as this machine's project settings
 * (`validateRepositoryProject`). A file that is missing reads as none; one that is malformed or
 * breaks a rule is reported, not thrown, and none of it applies, so a repository's checkout never
 * stops the daemon or changes how its threads run. Read again only when the file changes.
 */
export const readRepositorySettings = (projectPath: string) =>
  readProjectSettingsFile(join(projectPath, REPOSITORY_SETTINGS_FILE));

function readProjectSettingsFile(file: string): RepositorySettingsRead {
  if (!existsSync(file)) {
    repositoryCache.delete(file);
    return undefined;
  }
  const stamp = hierarchyFingerprint([file]);
  const cached = repositoryCache.get(file);
  // A copy: nothing downstream can change what the next reader sees.
  if (cached?.stamp === stamp) return structuredClone(cached.read);
  let read: RepositorySettingsRead;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw Error(`must be an object of project settings (${REPOSITORY_SETTING_KEYS.join(', ')})`);
    validateRepositoryProject(raw as Record<string, unknown>);
    const { $comment: _comment, ...settings } = raw as Record<string, unknown>;
    read = { file, ...(settings as RepositoryProjectSettings) };
  } catch (error) {
    read = { file, error: (error as Error).message };
  }
  repositoryCache.set(file, { stamp, read });
  return structuredClone(read);
}

/**
 * "Set for everyone": write repository settings at dotted paths (`threadOnMerge`,
 * `defaults.provider`, `agents.reviewer`) into the project's committed `.foundry/project.json`,
 * keeping its other keys; `null` removes one (and any object it leaves empty), so a value of
 * `null` itself can't be stored at a path. All of them apply, or none: the file is team-shared
 * (0644) and replaced whole. Refuses a machine or person setting, a file on disk that is not a valid
 * settings file, and a value that breaks a rule (the file is left as it was). Synchronous from
 * read to write, so two requests never interleave inside it.
 */
export function writeRepositorySettings(
  projectPath: string,
  entries: ReadonlyArray<readonly [path: string, value: unknown]>,
): void {
  const file = join(projectPath, REPOSITORY_SETTINGS_FILE);
  for (const [path] of entries) {
    const personal = personalOnlySetting(path);
    if (personal) throw Error(`${path} can't be set for everyone: ${personal}`);
  }
  const repository = readRepositorySettings(projectPath);
  if (repository?.error) throw Error(`${file}: ${repository.error}`);
  const current: Record<string, unknown> = existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
    : {};
  for (const [path, value] of entries) setAtPath(current, path.split('.'), value);
  validateRepositoryProject(current);
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(current, null, 2)}\n`, 0o644);
}

/** Set `value` at `path` in `root`; `null` deletes it and prunes the objects it leaves empty. */
export function setAtPath(root: Record<string, unknown>, path: string[], value: unknown): void {
  const [head, ...rest] = path;
  if (head === undefined) return;
  if (UNSAFE_SETTING_SEGMENTS.has(head)) throw Error(`${head} is not a setting`);
  if (!rest.length) {
    if (value === null) delete root[head];
    else root[head] = value;
    return;
  }
  const child = Object.hasOwn(root, head) ? root[head] : undefined;
  const isObject = !!child && typeof child === 'object' && !Array.isArray(child);
  if (value === null) {
    if (!isObject) return;
    setAtPath(child as Record<string, unknown>, rest, null);
    if (!Object.keys(child as object).length) delete root[head];
    return;
  }
  const next = isObject ? (child as Record<string, unknown>) : {};
  root[head] = next;
  setAtPath(next, rest, value);
}

/**
 * A project's settings as they apply: this machine's (`projects[id]`) over the repository's, key by
 * key. Records (`agents`, `layers`) merge by id, the machine's entry replacing the
 * repository's whole; objects (`gloss`, `feedback`) merge field by field; a scalar is the machine's,
 * else the repository's. The worker and its model are one unit (FEAT-007): the worker is the layer
 * that names it; your model wins whenever that worker runs it, else the worker's layer's, else the
 * worker's own default. `conversations`, `steer` and `blueprintDiagrams` keep their own readers,
 * which report each value's layer (`conversationSettings`, `steerOnSend`,
 * `blueprintDiagramsInPlansAndLoops`). Machine and person settings, the chorus among them, are the
 * machine's alone.
 */
export function effectiveProject(
  config: FoundryConfig,
  projectId: string,
): ProjectSettingsConfig | undefined {
  const mine = config.projects[projectId];
  if (!mine) return undefined;
  const theirs = readRepositorySettings(mine.path);
  if (!theirs || theirs.error) {
    unapplied.delete(mine.path);
    return mine;
  }
  // Checked once per version of this machine's entry, Foundry's agents and layers, and the file.
  const stamp = repositoryCache.get(join(mine.path, REPOSITORY_SETTINGS_FILE))?.stamp;
  // Keyed by content, not identity: a config edited in place is checked again.
  const key = JSON.stringify([
    stamp,
    mine,
    config.agents,
    config.layers,
    config.sources,
    config.defaults,
    config.composition,
    config.apiTokens,
  ]);
  const memo = appliedProjects.get(config)?.get(projectId);
  if (memo?.key === key) {
    // The verdict comes back with the answer: another config object may have set it since.
    if (memo.problem) unapplied.set(mine.path, memo.problem);
    else unapplied.delete(mine.path);
    return memo.project;
  }
  const merged = mergeProject(mine, theirs);
  // The team's settings may name what this machine lacks (a parent agent it doesn't have): then
  // none of them apply here and why is reported, so a checkout never stops the daemon.
  let project = merged;
  try {
    const view = buildProjectView(config, projectId, merged).config;
    checkProjectView(projectId, view);
    checkRepositoryAgents(view, theirs, mine);
    unapplied.delete(mine.path);
  } catch (error) {
    unapplied.set(mine.path, `together with this machine's settings: ${(error as Error).message}`);
    project = mine;
  }
  const byId = appliedProjects.get(config) ?? new Map();
  byId.set(projectId, { key, project, problem: unapplied.get(mine.path) });
  appliedProjects.set(config, byId);
  return project;
}

/**
 * A repository's agents run on a model their worker runs. Checked on the built view, so an agent
 * extending a global one is judged with what it inherits.
 */
function checkRepositoryAgents(
  view: FoundryConfig,
  theirs: RepositoryProjectSettings,
  mine: ProjectSettingsConfig,
): void {
  for (const [id, entry] of Object.entries(theirs.agents ?? {})) {
    if (mine.agents?.[id]) continue;
    const model = (entry as { model?: string }).model;
    if (model && !registryModel(view.defaults.provider, model))
      throw Error(`agents.${id}.model ${model} is not a ${view.defaults.provider} model`);
  }
}

const appliedProjects = new WeakMap<
  FoundryConfig,
  Map<string, { key: string; project: ProjectSettingsConfig; problem: string | undefined }>
>();

function mergeProject(
  mine: ProjectSettingsConfig,
  theirs: RepositoryProjectSettings,
): ProjectSettingsConfig {
  const merged: ProjectSettingsConfig = { ...mine };
  const scalar = <K extends 'threadOnMerge'>(key: K) => {
    if (mine[key] === undefined && theirs[key] !== undefined) merged[key] = theirs[key];
  };
  scalar('threadOnMerge');
  if (theirs.gloss || mine.gloss)
    merged.gloss = { ...theirs.gloss, ...mine.gloss } as ProjectSettingsConfig['gloss'];
  if (theirs.feedback || mine.feedback) merged.feedback = { ...theirs.feedback, ...mine.feedback };
  if (theirs.agents || mine.agents) merged.agents = { ...theirs.agents, ...mine.agents };
  if (theirs.layers || mine.layers) merged.layers = { ...theirs.layers, ...mine.layers };
  if (theirs.defaults || mine.defaults)
    merged.defaults = mergeDefaults(theirs.defaults, mine.defaults);
  return merged;
}

function mergeDefaults(
  theirs: ProjectSettingsConfig['defaults'],
  mine: ProjectSettingsConfig['defaults'],
): ProjectSettingsConfig['defaults'] {
  const merged = { ...theirs, ...mine };
  // The worker and its model travel together: the layer naming the worker supplies its model.
  const worker = mine?.provider ?? theirs?.provider;
  if (worker) {
    const own = mine?.provider ? mine : theirs;
    // Your model wins whenever the worker in effect runs it; else the worker's layer's, else its own.
    const model =
      (mine?.model && registryModel(worker, mine.model) ? mine.model : undefined) ??
      own?.model ??
      SUBSCRIPTION_WORKER_MODELS[worker as keyof typeof SUBSCRIPTION_WORKER_MODELS];
    if (model) merged.model = model;
    else delete merged.model;
  }
  return merged;
}

/**
 * `repository: false` leaves the repository's settings out: settings.json is checked on its own, so
 * a teammate's committed file never stops this machine's settings from loading (a worker it names
 * that this machine can't run is refused when a thread starts, with why).
 */
export function resolveProjectView(
  config: FoundryConfig,
  projectId: string,
  options: { repository?: boolean } = {},
): ResolvedProjectView | null {
  const mine = config.projects[projectId];
  if (!mine) return null;
  const project = options.repository === false ? mine : effectiveProject(config, projectId)!;
  return buildProjectView(config, projectId, project);
}

/** Why a project's repository settings didn't apply on this machine, by project path. */
const unapplied = new Map<string, string>();

/**
 * Why the repository's settings at `projectPath` don't apply here. `unreadable`: none of the file
 * applies. `unbuildable`: its merged settings don't, but `conversations`, `steer` and
 * `blueprintDiagrams`, checked and layered on their own, still do.
 */
export function repositorySettingsProblem(
  projectPath: string,
): { kind: 'unreadable' | 'unbuildable'; message: string } | undefined {
  const error = readRepositorySettings(projectPath)?.error;
  if (error) return { kind: 'unreadable', message: error };
  const message = unapplied.get(projectPath);
  return message ? { kind: 'unbuildable', message } : undefined;
}

/** The settings a repository applies on their own, whether or not its merged settings build here. */
export const SELF_LAYERED_SETTINGS: ReadonlySet<string> = new Set([
  'conversations',
  'steer',
  'blueprintDiagrams',
]);

function buildProjectView(
  config: FoundryConfig,
  projectId: string,
  project: ProjectSettingsConfig,
): ResolvedProjectView {
  const resolved: FoundryConfig = {
    ...(config.blueprintDiagrams !== undefined
      ? { blueprintDiagrams: config.blueprintDiagrams }
      : {}),
    ...(config.composition !== undefined
      ? { composition: structuredClone(config.composition) }
      : {}),
    ...(config.guard !== undefined ? { guard: config.guard } : {}),
    defaults: { ...config.defaults, ...project.defaults },
    vendors: config.vendors,
    agents: { ...config.agents },
    layers: { ...config.layers },
    sources: { ...config.sources, ...project.sources },
    projects: config.projects,
  };

  const agents = new Map<string, ResolvedAgentDefinition>(
    Object.entries(config.agents).map(([id, agent]) => [id, globalAgent(id, agent)]),
  );
  const extended = new Set<string>();
  /** Superseded parent id → the project agent that replaces it as a layer writer. */
  const renamed = new Map<string, string>();
  const entries = Object.entries(project.agents ?? {});
  resolved.projects = { ...config.projects, [projectId]: project };
  const targets = new Set(
    entries.flatMap(([, entry]) => (isAgentExtension(entry) ? [entry.extends] : [])),
  );
  for (const [id, entry] of entries) {
    if (!isAgentExtension(entry)) {
      agents.set(id, standaloneAgent(id, entry, config.agents[id]));
      continue;
    }
    const base = config.agents[entry.extends];
    if (!base)
      throw new Error(
        `[config] project.agents.${id} extends ${JSON.stringify(entry.extends)}, which is not a global agent`,
      );
    if (extended.has(entry.extends))
      throw new Error(`[config] two project agents extend ${JSON.stringify(entry.extends)}`);
    extended.add(entry.extends);
    if (id !== entry.extends && (config.agents[id] || targets.has(id)))
      throw new Error(
        `[config] project.agents.${id} extends ${JSON.stringify(entry.extends)} but its id names another agent; use the parent's id or a new one`,
      );
    // The extension is this project's version of its parent.
    if (id !== entry.extends) {
      agents.delete(entry.extends);
      renamed.set(entry.extends, id);
    }
    agents.set(id, extendAgent(id, base, entry, projectId, project));
  }
  resolved.agents = Object.fromEntries([...agents].map(([id, agent]) => [id, agent.config]));

  const layerIds = dedupe([...Object.keys(config.layers), ...Object.keys(project.layers ?? {})]);
  const layers = layerIds.map((id) => {
    const resolvedLayer = resolveLayerDefinition(id, config.layers[id], project.layers?.[id]);
    const writers = resolvedLayer.config.writers;
    const layer =
      writers && writers.some((writer) => renamed.has(writer))
        ? {
            ...resolvedLayer,
            config: {
              ...resolvedLayer.config,
              writers: writers.map((writer) => renamed.get(writer) ?? writer),
            },
          }
        : resolvedLayer;
    return layer;
  });
  resolved.layers = Object.fromEntries(layers.map((layer) => [layer.id, layer.config]));

  return { config: resolved, layers, agents: [...agents.values()] };
}

/**
 * The thread role a thread composes as: its own while that is still a thread role, else its worker's
 * default, in its project's view (old records name no role and resolve here, never rewritten).
 */
export function threadRoleOf(
  config: FoundryConfig,
  meta: { projectId?: string; worker?: string; role?: string },
): string {
  const view =
    (meta.projectId ? resolveProjectView(config, meta.projectId)?.config : undefined) ?? config;
  return effectiveThreadRole(view.composition, {
    ...(meta.role ? { role: meta.role } : {}),
    worker: meta.worker ?? view.defaults.provider,
  });
}

/** An executor's pinned model the thread's worker does not run: it gives way to the worker's default. */
export interface SetAsideModel {
  agent: string;
  model: string;
}

/**
 * A thread's view: its project's view (or the global config), on the thread's own worker. A thread on
 * its project's default worker sees the project view unchanged. On another worker, the default
 * provider and model become that worker's, executors run on it, and an executor's pinned model is
 * kept only when the worker runs it (`setAside` names the rest).
 */
export function resolveThreadView(
  config: FoundryConfig,
  meta: { projectId?: string; worker?: string },
): { config: FoundryConfig; setAside: SetAsideModel[] } {
  const view =
    (meta.projectId ? resolveProjectView(config, meta.projectId)?.config : undefined) ?? config;
  const worker = meta.worker;
  if (!worker || worker === view.defaults.provider) return { config: view, setAside: [] };
  const model = SUBSCRIPTION_WORKER_MODELS[worker as keyof typeof SUBSCRIPTION_WORKER_MODELS];
  if (!model)
    throw Error(
      `${worker} is not a subscription worker; a thread runs on ${Object.keys(SUBSCRIPTION_WORKERS).join(', ')}`,
    );
  const prior = view.defaults.provider;
  const setAside: SetAsideModel[] = [];
  const agents = Object.fromEntries(
    Object.entries(view.agents).map(([id, agent]) => {
      if (agent.kind !== 'executor' || (agent.provider !== undefined && agent.provider !== prior))
        return [id, agent];
      const { provider: _provider, model: pinned, ...rest } = agent;
      if (pinned === undefined || registryModel(worker, pinned))
        return [id, { ...rest, ...(pinned ? { model: pinned } : {}) }];
      setAside.push({ agent: id, model: pinned });
      return [id, rest];
    }),
  ) as FoundryConfig['agents'];
  return {
    config: { ...view, defaults: { ...view.defaults, provider: worker, model }, agents },
    setAside,
  };
}
