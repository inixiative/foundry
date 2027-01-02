/**
 * @atlas
 * @kind route
 * @partOf feature:viewer, primitive:settings
 */
import { constants } from 'node:fs';
import { resolve as resolveFilePath } from 'node:path';
import type { ActionQueue, Harness, TokenTracker } from '@inixiative/foundry-core';
import type { OracleJobCreateResult } from '@inixiative/integrations/contracts';
import type { Context, Hono } from 'hono';
import { fromSettingsConfig, type ProjectRegistry } from '../../agents/project';
import type { ChorusHostState, ProjectChorusStatus } from '../../providers/chorus-remotes';
import type { ProjectOracleSnapshot } from '../../providers/hosted-oracle-project';
import { providerAccounts } from '../../providers/provider-accounts';
import { providerLimits } from '../../providers/provider-limits';
import type { ActionHandler, OperatorAction } from '../actions';
import type { AIAssist, AssistRequest } from '../ai-assist';
import type { AnalyticsStore, RollupPeriod } from '../analytics';
import {
  ConfigRevisionError,
  type ConfigStore,
  createProject,
  type FoundryConfig,
  personalOnlySetting,
  REPOSITORY_SETTING_KEYS,
  UNSAFE_SETTING_SEGMENTS,
} from '../config';
import {
  effectiveProject,
  readRepositorySettings,
  repositorySettingsProblem,
  SELF_LAYERED_SETTINGS,
  setAtPath,
  settingLayer,
  writeRepositorySettings,
} from '../config-resolve';
import { ViewerFileAccess } from '../file-access';
import { validateId } from '../http-helpers';
import { projectAbout } from '../project-about';
import { RequestRefusedError } from '../request-refused-error';
import { settingsIndex } from '../settings-search';
import { registerAccessRoutes } from './access';

/** Optional optimistic-concurrency token for settings writes; GET and writes echo the committed revision. */
const REVISION_HEADER = 'X-Config-Revision';

async function writeSettings(
  c: Context,
  configStore: ConfigStore,
  work: (expected?: number) => Promise<unknown>,
  body: () => unknown,
) {
  const raw = c.req.header(REVISION_HEADER);
  if (raw !== undefined && !/^\d+$/.test(raw))
    return c.json({ error: `${REVISION_HEADER} must be a revision number` }, 400);
  try {
    await work(raw === undefined ? undefined : Number(raw));
  } catch (err) {
    return c.json(
      { error: (err as Error).message },
      err instanceof ConfigRevisionError ? 409 : 400,
    );
  }
  c.header(REVISION_HEADER, String(configStore.revision));
  return c.json(body());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * What an "always" answer covers: the capability and tool, and for a shell call the whole command
 * exactly (trimmed). Never a prefix: `ls && curl … | sh` must not ride on an "always" for `ls`.
 */

/** The project setting roots PUT /api/projects/:id/setting writes: what the settings pages show. */
const SETTABLE_PROJECT_ROOTS: ReadonlySet<string> = new Set<string>([
  ...REPOSITORY_SETTING_KEYS,
  'sources',
  'toolRules',
  'chorus',
]);

/** Why `path` can't be set for everyone (a machine's or person's own), else undefined. */
const notForEveryone = (path: string): string | undefined => personalOnlySetting(path);

/** A dotted setting path. */
const SETTING_PATH = /^[A-Za-z][\w-]*(\.[\w-]+)*$/;

/** An object setting's keys that are this machine's or this person's alone. */
const personalKeysOf = (path: string, value: unknown): string[] =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value).filter((key) => personalOnlySetting(`${path}.${key}`))
    : [];

export function alwaysKey(prompt: { capability?: string; meta?: Record<string, unknown> }) {
  const tool = prompt.meta?.toolName;
  if (typeof tool !== 'string' || !prompt.capability) return null;
  const input = prompt.meta?.toolInput as { command?: unknown } | undefined;
  if (prompt.capability !== 'exec:shell') return `${prompt.capability}|${tool}|`;
  const command = Array.isArray(input?.command)
    ? JSON.stringify(input.command.map(String))
    : typeof input?.command === 'string'
      ? input.command.trim()
      : null;
  if (command === null) return null;
  return `${prompt.capability}|${tool}|${command}`;
}

function isActionKind(value: string): value is OperatorAction['kind'] {
  return [
    'thread:pause',
    'thread:resume',
    'thread:archive',
    'thread:unarchive',
    'thread:inspect',
    'layer:warm',
    'layer:invalidate',
    'agent:dispatch',
    'system:snapshot',
  ].includes(value);
}

export interface ControlRoutesDeps {
  harness: Harness;
  actions: ActionHandler;
  configStore: ConfigStore;
  aiAssist: AIAssist | null;
  analyticsStore: AnalyticsStore | null;
  tokenTracker?: TokenTracker;
  projectRegistry?: ProjectRegistry;
  actionQueue: ActionQueue | null;
  /** Whether a project's threads have Wardens, and why not (`projectChorusStatus`), read live. */
  chorusStatus: (projectId: string) => ProjectChorusStatus;
  /** Each project's hosted Chorus host as last reported. */
  chorusHosts?: () => Record<string, ChorusHostState>;
  /** Read Oracle progress and Appraiser data via Kingdom's Signet execute path. */
  oracleRead?: (projectId: string) => Promise<ProjectOracleSnapshot>;
  /** Trigger an Oracle run (`jobs.create`) via Kingdom's Signet execute path. */
  oracleRun?: (projectId: string) => Promise<OracleJobCreateResult>;
  /** Thread-list streams re-check membership (a removed project's threads become unowned). */
  threadsChanged: () => void;
}

export function registerControlRoutes(app: Hono, deps: ControlRoutesDeps): void {
  const protectedConfig = new ViewerFileAccess(deps.configStore.directory);
  protectedConfig.remember(deps.configStore.config);
  let initialProtection: Promise<void> | undefined;
  app.use('*', async (_c, next) => {
    initialProtection ??= deps.configStore
      .load()
      .then((config) => protectedConfig.remember(config));
    await initialProtection;
    protectedConfig.remember(deps.configStore.config);
    return next();
  });
  registerAccessRoutes(app, deps.configStore);
  const {
    harness,
    actions,
    configStore,
    aiAssist,
    analyticsStore,
    tokenTracker,
    projectRegistry,
    actionQueue,
  } = deps;

  app.get('/api/definitions', async (c) => {
    await configStore.load();
    const cfg = configStore.withRuntime(harness);

    const instantiatedLayers = new Set(harness.thread.stack.layers.map((layer) => layer.id));
    const instantiatedAgents = new Set([...harness.thread.agents.keys()]);

    return c.json({
      layers: Object.values(cfg.layers).map((layer) => ({
        ...layer,
        instantiated: instantiatedLayers.has(layer.id),
      })),
      agents: Object.values(cfg.agents).map((agent) => ({
        ...agent,
        instantiated: instantiatedAgents.has(agent.id),
      })),
      sources: Object.values(cfg.sources),
    });
  });

  app.post('/api/actions', async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    if (typeof body.kind !== 'string') {
      return c.json({ error: 'kind is required' }, 400);
    }
    if (!isActionKind(body.kind)) {
      return c.json({ error: `unknown action kind: ${body.kind}` }, 400);
    }
    for (const field of ['target', 'threadId'] as const) {
      if (body[field] !== undefined && (typeof body[field] !== 'string' || !body[field].trim())) {
        return c.json({ error: `${field} must be a nonempty string when supplied` }, 400);
      }
    }

    const action: OperatorAction = {
      kind: body.kind,
      target: typeof body.target === 'string' ? body.target : undefined,
      threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
      payload: isRecord(body.payload) ? body.payload : undefined,
      operator: typeof body.operator === 'string' ? body.operator : 'ui',
      timestamp: typeof body.timestamp === 'number' ? body.timestamp : Date.now(),
    };

    const result = await actions.execute(action);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.get('/api/actions/history', (c) => {
    return c.json(actions.history.slice(-50));
  });

  app.get('/api/settings', async (c) => {
    await configStore.load();
    c.header(REVISION_HEADER, String(configStore.revision));
    return c.json(configStore.config);
  });

  app.get('/api/providers/accounts', async (c) => {
    await configStore.load();
    return c.json(providerAccounts(configStore.config, { all: c.req.query('all') === '1' }));
  });

  // Each subscription login's usage windows (no model call; cached a few minutes per login).
  app.get('/api/providers/limits', async (c) => {
    await configStore.load();
    return c.json({ limits: await providerLimits(providerAccounts(configStore.config)) });
  });

  app.put('/api/settings', async (c) => {
    const body = await c.req.json<FoundryConfig>();
    await configStore.load();
    return writeSettings(
      c,
      configStore,
      (expected) =>
        configStore.update(
          (current) => ({
            ...body,
            kingdomIntegrations: current.kingdomIntegrations,
            kingdomViewerRefused: current.kingdomViewerRefused,
          }),
          expected,
        ),
      () => ({ ok: true }),
    );
  });

  app.patch('/api/settings/:section', async (c) => {
    const section = c.req.param('section');
    const body = await c.req.json<Record<string, unknown>>();
    await configStore.load();
    return writeSettings(
      c,
      configStore,
      (expected) => configStore.patch(section, body, expected),
      () => configStore.config,
    );
  });

  app.delete('/api/settings/:section/:id', async (c) => {
    const section = c.req.param('section');
    const id = c.req.param('id');
    await configStore.load();
    return writeSettings(
      c,
      configStore,
      (expected) => configStore.deleteItem(section, id, expected),
      () => configStore.config,
    );
  });

  app.post('/api/setup/complete', async (c) => {
    await configStore.load();
    await configStore.update((draft) => {
      draft.setupComplete = true;
    });
    return c.json({ ok: true });
  });

  app.post('/api/assist', async (c) => {
    if (!aiAssist) {
      return c.json(
        { error: 'AI assist not configured. Pass assistProvider to ViewerConfig.' },
        400,
      );
    }
    const body = await c.req.json<AssistRequest>();
    await configStore.load();
    try {
      const result = await aiAssist.analyze(configStore.withRuntime(harness), body);
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: `AI assist failed: ${err instanceof Error ? err.message : String(err)}` },
        500,
      );
    }
  });

  app.post('/api/assist/prompt', async (c) => {
    if (!aiAssist) {
      return c.json({ error: 'AI assist not configured.' }, 400);
    }
    const body = await c.req.json<Record<string, unknown>>();
    const cfg = await configStore.load();
    const targetType = body.type === 'agent' || body.type === 'layer' ? body.type : 'agent';
    try {
      const result = await aiAssist.improvePrompt(
        cfg,
        {
          type: targetType,
          id: typeof body.id === 'string' ? body.id : '',
        },
        typeof body.currentPrompt === 'string' ? body.currentPrompt : '',
        typeof body.instruction === 'string' ? body.instruction : undefined,
      );
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: `Prompt assist failed: ${err instanceof Error ? err.message : String(err)}` },
        500,
      );
    }
  });

  app.post('/api/assist/agent-config', async (c) => {
    if (!aiAssist) {
      return c.json({ error: 'AI assist not configured.' }, 400);
    }
    const body = await c.req.json<Record<string, unknown>>();
    const cfg = await configStore.load();
    try {
      const result = await aiAssist.suggestAgentConfig(
        cfg,
        typeof body.agentId === 'string' ? body.agentId : '',
        typeof body.kind === 'string' ? body.kind : '',
        typeof body.prompt === 'string' ? body.prompt : '',
      );
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: `Config assist failed: ${err instanceof Error ? err.message : String(err)}` },
        500,
      );
    }
  });

  app.get('/api/analytics', (c) => {
    if (!analyticsStore || !tokenTracker) {
      return c.json({ error: 'Analytics not configured. Pass tokenTracker to ViewerConfig.' }, 400);
    }
    const projectId = c.req.query('project');
    if (!projectId) return c.json(analyticsStore.snapshot(tokenTracker));
    const project = projectRegistry?.get(projectId);
    if (!project) return c.json({ error: `Unknown project: ${projectId}` }, 404);
    return c.json({
      ...analyticsStore.threadsSnapshot(new Set(project.threads.keys())),
      projectId,
    });
  });

  app.get('/api/analytics/timeseries', (c) => {
    if (!analyticsStore) return c.json({ error: 'Analytics not configured.' }, 400);
    const period = (c.req.query('period') ?? 'hourly') as RollupPeriod;
    const since = c.req.query('since') ? Number(c.req.query('since')) : undefined;
    return c.json(analyticsStore.timeSeries(period, since));
  });

  app.get('/api/analytics/threads', (c) => {
    if (!analyticsStore) return c.json({ error: 'Analytics not configured.' }, 400);
    return c.json(analyticsStore.threadCosts());
  });

  app.get('/api/analytics/calls', (c) => {
    if (!analyticsStore) return c.json({ error: 'Analytics not configured.' }, 400);
    const field = c.req.query('field') as 'provider' | 'model' | 'agentId' | 'threadId' | undefined;
    const value = c.req.query('value');
    if (field && value) {
      return c.json(analyticsStore.callsBy(field, value));
    }
    return c.json(analyticsStore.callsBy('provider', ''));
  });

  app.get('/api/analytics/budget', (c) => {
    if (!tokenTracker) return c.json({ error: 'No token tracker.' }, 400);
    return c.json(tokenTracker.budgetStatus);
  });

  app.get('/api/projects', async (c) => {
    const cfg = await configStore.load();

    if (projectRegistry) {
      projectRegistry.loadFromConfigs(cfg.projects);
      return c.json({
        projects: projectRegistry.summaries(),
        tags: projectRegistry.allTags(),
      });
    }

    const projects = Object.values(cfg.projects).map((project) => ({
      ...project,
      status: project.status ?? 'idle',
      threadCount: 0,
      activeThreadCount: 0,
      createdAt: 0,
      lastActiveAt: 0,
    }));
    const tags = [...new Set(projects.flatMap((project) => project.tags ?? []))].sort();
    return c.json({ projects, tags });
  });

  app.get('/api/projects/:id', async (c) => {
    const id = c.req.param('id');
    if (projectRegistry) {
      const project = projectRegistry.get(id);
      if (!project) return c.json({ error: 'not found' }, 404);
      return c.json(project.summary());
    }

    const cfg = await configStore.load();
    const project = cfg.projects[id];
    if (!project) return c.json({ error: 'not found' }, 404);
    return c.json(project);
  });

  // Every setting with its value and where it comes from, for Search (a project's too, given one).
  app.get('/api/settings/index', async (c) => {
    const cfg = await configStore.load();
    const projectId = c.req.query('projectId');
    const project = projectId
      ? (projectRegistry?.get(projectId)?.summary() ?? cfg.projects[projectId])
      : undefined;
    if (projectId && !project) return c.json({ error: 'project not found' }, 404);
    return c.json({
      settings: settingsIndex(cfg, project ? { id: projectId!, path: project.path } : undefined),
    });
  });

  app.get('/api/projects/:id/about', async (c) => {
    const id = c.req.param('id');
    const cfg = await configStore.load();
    const project = projectRegistry?.get(id)?.summary() ?? cfg.projects[id];
    if (!project) return c.json({ error: 'not found' }, 404);
    return c.json(
      await projectAbout(project, cfg.kingdomAccess ?? [], cfg.projects[id]?.kingdomProject),
    );
  });

  app.post('/api/projects', async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    if (typeof body.path !== 'string') {
      return c.json({ error: 'path is required' }, 400);
    }
    if (body.path.length > 500) {
      return c.json({ error: 'path too long (max 500 chars)' }, 400);
    }

    await configStore.load();

    // Agents, layers and sources are inherited from global by id; a project adds its own explicitly.
    const projectConfig = createProject(body.path, {
      label: typeof body.label === 'string' ? body.label : undefined,
      tags: Array.isArray(body.tags)
        ? body.tags.filter((tag): tag is string => typeof tag === 'string')
        : undefined,
      description: typeof body.description === 'string' ? body.description : undefined,
    });

    await configStore.patch('projects', { [projectConfig.id]: projectConfig });
    if (projectRegistry && !projectRegistry.get(projectConfig.id)) {
      projectRegistry.register(fromSettingsConfig(projectConfig));
    }

    return c.json(projectConfig, 201);
  });

  // Rename (`label`) or archive/unarchive (`status`: archived | active) a project.
  app.patch('/api/projects/:id', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json<Record<string, unknown>>();
    const { label, status } = body;
    if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 200))
      return c.json({ error: 'label must be a non-empty string (max 200 chars)' }, 400);
    if (status !== undefined && status !== 'archived' && status !== 'active')
      return c.json({ error: 'status must be archived or active' }, 400);
    // A project's settings (threadOnMerge and the rest) are set through PUT /api/projects/:id/setting.
    if (label === undefined && status === undefined)
      return c.json({ error: 'nothing to change: send label or status' }, 400);
    await configStore.load();
    if (!Object.hasOwn(configStore.config.projects, id))
      return c.json({ error: 'project not found' }, 404);
    const next = await configStore.update((draft) => {
      const project = draft.projects[id]!;
      if (typeof label === 'string') project.label = label.trim();
      if (status === 'archived') project.status = 'archived';
      else if (status === 'active') delete project.status;
    });
    const live = projectRegistry?.get(id);
    if (live) {
      if (typeof label === 'string') live.label = label.trim();
      if (status !== undefined) live.setArchived(status === 'archived');
    }
    return c.json(next.projects[id]);
  });

  // Any project setting at a dotted path (Aron 2026-10-16: every setting is set for me or for
  // everyone): this machine's value (`projects[id]`), the repository's (`.foundry/project.json`),
  // Foundry's at the same path where Foundry has one, the layer in effect, and why a machine or
  // person setting has no "for everyone" form.
  app.get('/api/projects/:id/setting', async (c) => {
    const id = c.req.param('id');
    const path = c.req.query('path') ?? '';
    if (
      !SETTING_PATH.test(path) ||
      path.split('.').some((part) => UNSAFE_SETTING_SEGMENTS.has(part))
    )
      return c.json({ error: 'path must be a dotted setting path' }, 400);
    await configStore.load();
    const config = configStore.config;
    const project = config.projects[id];
    if (!project) return c.json({ error: 'project not found' }, 404);
    const read = readRepositorySettings(project.path);
    // The cascade decides whether the checkout's settings build here; its verdict is the problem.
    effectiveProject(config, id);
    const problem = repositorySettingsProblem(project.path);
    // Unreadable: none of the file applies. Unbuildable here: only conversations, steer and blueprintDiagrams do.
    const applies =
      !problem ||
      (problem.kind === 'unbuildable' && SELF_LAYERED_SETTINGS.has(path.split('.')[0]!));
    const repository = applies ? read : undefined;
    const at = (root: unknown) =>
      path
        .split('.')
        .reduce<unknown>(
          (node, key) =>
            node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined,
          root,
        );
    const mine = at(project);
    const theirs = at(repository);
    const foundry = at(config);
    return c.json({
      path,
      value: mine ?? theirs ?? foundry ?? null,
      from:
        mine === undefined && theirs === undefined && foundry !== undefined
          ? 'foundry'
          : settingLayer(mine !== undefined, theirs !== undefined),
      mine: mine ?? null,
      repository: theirs ?? null,
      foundry: foundry ?? null,
      notForEveryone: notForEveryone(path) ?? null,
      ...(read ? { repositoryFile: read.file } : {}),
      ...(problem && !applies ? { repositoryError: problem.message } : {}),
      // An object's keys that are this machine's or this person's alone (never set for everyone).
      personalKeys: personalKeysOf(path, mine ?? theirs),
    });
  });

  // Set project settings for me (this machine's settings, validated like every settings change) or
  // for everyone (the repository's committed file, checked by the same rules); `null` drops the value
  // from that layer. Several paths in one call apply together (a worker and its model).
  app.put('/api/projects/:id/setting', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      scope?: unknown;
      values?: unknown;
    } | null;
    const scope = body?.scope;
    if (scope !== 'me' && scope !== 'everyone')
      return c.json({ error: 'scope must be me or everyone' }, 400);
    const values = body?.values;
    if (
      !values ||
      typeof values !== 'object' ||
      Array.isArray(values) ||
      !Object.keys(values).length
    )
      return c.json({ error: 'values must map setting paths to values' }, 400);
    const entries = Object.entries(values as Record<string, unknown>);
    for (const [path] of entries) {
      const parts = path.split('.');
      if (!SETTING_PATH.test(path) || parts.some((part) => UNSAFE_SETTING_SEGMENTS.has(part)))
        return c.json({ error: `${path} is not a dotted setting path` }, 400);
      const refused = scope === 'everyone' ? notForEveryone(path) : undefined;
      if (refused) return c.json({ error: `${path} can't be set for everyone: ${refused}` }, 400);
      // Set here: what the settings pages show. Registration, capacity and Kingdom links have their own flows.
      if (!SETTABLE_PROJECT_ROOTS.has(parts[0]!))
        return c.json({ error: `${parts[0]} is not set here` }, 400);
    }
    const id = c.req.param('id');
    await configStore.load();
    const project = configStore.config.projects[id];
    if (!project) return c.json({ error: 'project not found' }, 404);
    try {
      if (scope === 'me')
        await configStore.update((draft) => {
          const mine = draft.projects[id];
          if (!mine) throw Error('project not found');
          for (const [path, value] of entries)
            setAtPath(mine as unknown as Record<string, unknown>, path.split('.'), value);
        });
      else {
        writeRepositorySettings(project.path, entries);
      }
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400);
    }
    return c.json({ ok: true });
  });

  app.delete('/api/projects/:id', async (c) => {
    const id = c.req.param('id');
    await configStore.load();
    try {
      await configStore.deleteItem('projects', id);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
    if (projectRegistry) projectRegistry.remove(id);
    deps.threadsChanged();
    return c.json({ ok: true });
  });

  app.get('/api/projects/:id/config', async (c) => {
    const id = c.req.param('id');
    await configStore.load();
    const resolved = configStore.resolveProject(id);
    if (!resolved) return c.json({ error: 'project not found' }, 404);
    return c.json(resolved);
  });

  // -- Project-scoped settings --

  app.patch('/api/projects/:id/settings/:section', async (c) => {
    const id = c.req.param('id');
    const section = c.req.param('section');
    const body = await c.req.json<Record<string, unknown>>();
    await configStore.load();
    if (!Object.hasOwn(configStore.config.projects, id))
      return c.json({ error: 'project not found' }, 404);
    if (
      section !== 'sources' &&
      section !== 'defaults' &&
      section !== 'agents' &&
      section !== 'layers'
    )
      return c.json({ error: `unknown section: ${section}` }, 400);

    try {
      const next = await configStore.update((draft) => {
        const project = draft.projects[id];
        if (!project) throw Error('project not found');
        Object.assign(project, { [section]: { ...project[section], ...body } });
      });
      return c.json({ ok: true, project: next.projects[id] });
    } catch (err) {
      return c.json({ error: (err as Error).message }, 400);
    }
  });

  app.delete('/api/projects/:id/settings/:section/:itemId', async (c) => {
    const id = c.req.param('id');
    const section = c.req.param('section');
    const itemId = c.req.param('itemId');
    if (section !== 'sources' && section !== 'agents' && section !== 'layers')
      return c.json({ error: `unknown section: ${section}` }, 400);
    await configStore.load();
    const projects = configStore.config.projects;
    const items = Object.hasOwn(projects, id) ? projects[id]?.[section] : undefined;
    if (!items || !Object.hasOwn(items, itemId))
      return c.json({ error: `${section} item not found` }, 404);
    const next = await configStore.update((draft) => {
      const items = draft.projects[id]?.[section];
      if (items) delete items[itemId];
    });
    return c.json({ ok: true, project: next.projects[id] });
  });

  app.get('/api/projects/:id/resolved/layers', async (c) => {
    const id = c.req.param('id');
    await configStore.load();
    const layers = configStore.inspectResolvedLayers(id);
    if (!layers) return c.json({ error: 'project not found' }, 404);
    return c.json({ projectId: id, layers });
  });

  // Each agent's resolved definition, with where every composed chunk came from.
  app.get('/api/projects/:id/resolved/agents', async (c) => {
    const id = c.req.param('id');
    await configStore.load();
    const view = configStore.resolveProjectView(id);
    if (!view) return c.json({ error: 'project not found' }, 404);
    return c.json({ projectId: id, agents: view.agents });
  });

  // The project's chorus: whether its threads have Wardens (read live: enabled here, and a hosted
  // Chorus serving it), why not, and its host as last reported.
  app.get('/api/projects/:id/chorus', async (c) => {
    const id = c.req.param('id');
    await configStore.load();
    if (!configStore.config.projects[id]) return c.json({ error: 'project not found' }, 404);
    const chorus = deps.chorusStatus(id);
    const host = deps.chorusHosts?.()[id];
    return c.json({ projectId: id, chorus, ...(host ? { host } : {}) });
  });

  // The project's Oracle progress and live Appraiser metrics, read live through Kingdom's Signet
  // integration execute path (`progress.read` and `appraisal.read`).
  app.get('/api/projects/:id/oracle', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id');
    await configStore.load();
    if (!configStore.config.projects[id]) return c.json({ error: 'project not found' }, 404);
    const oracle: ProjectOracleSnapshot = deps.oracleRead
      ? await deps.oracleRead(id)
      : { on: false, reason: 'this viewer is not connected to a running Foundry' };
    return c.json({ projectId: id, oracle });
  });

  app.post('/api/projects/:id/oracle/run', async (c) => {
    c.header('Cache-Control', 'no-store');
    const id = c.req.param('id');
    await configStore.load();
    if (!configStore.config.projects[id]) return c.json({ error: 'project not found' }, 404);
    if (!deps.oracleRun)
      throw new RequestRefusedError(503, 'this viewer is not connected to a running Foundry');
    const result = await deps.oracleRun(id);
    return c.json({ projectId: id, result });
  });

  app.get('/api/settings/history', async (c) => {
    await configStore.load();
    return c.json({ history: await configStore.history(c.req.query('subject') || undefined) });
  });

  // -- Browse filesystem (for project folder + file picker) --

  app.get('/api/browse', async (c) => {
    const { readdirSync } = await import('node:fs');
    const { resolve, dirname, basename } = await import('node:path');
    const { homedir } = await import('node:os');

    const raw = c.req.query('path') || homedir();
    const includeFiles = c.req.query('files') === '1';
    const current = resolve(raw);
    const parent = dirname(current);

    try {
      const entries = readdirSync(current, { withFileTypes: true });
      const dirs = entries
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

      const files = includeFiles
        ? entries
            .filter((e) => e.isFile() && !e.name.startsWith('.'))
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
        : [];

      const allNames = new Set(entries.map((e) => e.name));
      const isRepo =
        allNames.has('.git') ||
        allNames.has('package.json') ||
        allNames.has('Cargo.toml') ||
        allNames.has('go.mod');

      return c.json({
        current,
        parent: parent !== current ? parent : null,
        dirs,
        files,
        isRepo,
        name: basename(current),
      });
    } catch {
      return c.json({ error: 'Cannot read directory', current }, 400);
    }
  });

  // -- File read/write (gated to project roots) --

  const fileAccess = protectedConfig;
  fileAccess.remember(configStore.config);
  const OUTSIDE_ROOTS = 'Path is outside allowed roots or contains private configuration';
  /** The path inside the allowed roots; null when it is outside them or private. */
  const gatedPath = (rawPath: string): Promise<string | null> =>
    configStore
      .load()
      .then((config) => fileAccess.resolve(rawPath, config))
      .catch(() => null);

  app.get('/api/files', async (c) => {
    const rawPath = c.req.query('path');
    if (!rawPath) return c.json({ error: 'path query required' }, 400);
    const abs = await gatedPath(rawPath);
    if (!abs) return c.json({ error: OUTSIDE_ROOTS }, 403);

    const { open } = await import('node:fs/promises');
    try {
      const file = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const s = await file.stat();
        if (!s.isFile() || s.nlink !== 1)
          return c.json({ error: 'Not a regular project file' }, 400);
        if (s.size > 2_000_000) return c.json({ error: 'File too large (>2MB)' }, 400);
        const content = await file.readFile('utf8');
        return c.json({
          path: resolveFilePath(rawPath.replace(/^file:\/\//, '')),
          content,
          size: s.size,
          mtime: s.mtimeMs,
        });
      } finally {
        await file.close();
      }
    } catch (err) {
      return c.json({ error: `Cannot read file: ${(err as Error).message}` }, 404);
    }
  });

  app.put('/api/files', async (c) => {
    const body = await c.req.json<Record<string, unknown>>();
    if (typeof body.path !== 'string') return c.json({ error: 'path required' }, 400);
    if (typeof body.content !== 'string')
      return c.json({ error: 'content required (string)' }, 400);
    if (body.content.length > 2_000_000) return c.json({ error: 'Content too large (>2MB)' }, 400);

    const abs = await gatedPath(body.path);
    if (!abs) return c.json({ error: OUTSIDE_ROOTS }, 403);

    const { open, mkdir } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    try {
      await mkdir(dirname(abs), { recursive: true });
      const checked = await gatedPath(body.path);
      if (!checked) return c.json({ error: OUTSIDE_ROOTS }, 403);
      const file = await open(
        checked,
        constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        const before = await file.stat();
        if (!before.isFile() || before.nlink !== 1)
          return c.json({ error: 'Not a regular project file' }, 400);
        await file.truncate(0);
        await file.writeFile(body.content, 'utf8');
        const s = await file.stat();
        return c.json({
          ok: true,
          path: resolveFilePath(body.path.replace(/^file:\/\//, '')),
          size: s.size,
          mtime: s.mtimeMs,
        });
      } finally {
        await file.close();
      }
    } catch (err) {
      return c.json({ error: `Cannot write file: ${(err as Error).message}` }, 500);
    }
  });

  app.get('/api/prompts', (c) => {
    if (!actionQueue) return c.json({ prompts: [], count: 0 });
    const threadId = c.req.query('threadId');
    const prompts = threadId ? actionQueue.forThread(threadId) : actionQueue.pending();
    return c.json({ prompts, count: actionQueue.pendingCount(threadId) });
  });

  app.get('/api/prompts/count', (c) => {
    if (!actionQueue) return c.json({ count: 0, byThread: {} });
    const threads = new Map<string, number>();
    for (const prompt of actionQueue.pending()) {
      threads.set(prompt.threadId, (threads.get(prompt.threadId) ?? 0) + 1);
    }
    return c.json({
      count: actionQueue.pendingCount(),
      byThread: Object.fromEntries(threads),
    });
  });

  app.post('/api/prompts/:id/resolve', async (c) => {
    if (!actionQueue) return c.json({ error: 'No action queue configured.' }, 400);
    const id = c.req.param('id');
    const idErr = validateId(id, 'prompt ID');
    if (idErr) return c.json({ error: idErr }, 400);

    const body = await c.req.json<Record<string, unknown>>();
    if (typeof body.action !== 'string') {
      return c.json({ error: 'action is required' }, 400);
    }

    const prompt = actionQueue.get(id);
    // A held conversation send or post is answered on its own route, which validates the answer.
    if (prompt?.meta?.conversationHeld)
      return c.json(
        {
          error: `Answer a held item at /api/conversations/held/${(prompt.meta.conversationHeld as { heldId: string }).heldId}/answer`,
        },
        409,
      );
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 4000) : '';
    const ok = actionQueue.resolve(id, body.action, {
      by: 'human',
      input: typeof body.input === 'string' ? body.input : undefined,
      ...(note ? { note } : {}),
    });
    if (!ok || !prompt) return c.json({ error: 'Prompt not found or already resolved.' }, 404);
    // "Always": the same answer for this kind of call in this thread from now on (a thread-scoped
    // policy). Never for a structural ask, which is the user's own rule and is asked every time.
    const key = alwaysKey(prompt);
    if (body.always === true && key && prompt.meta?.structural !== true) {
      const action = body.action;
      actionQueue.addPolicy((next) =>
        next.threadId === prompt.threadId &&
        next.meta?.structural !== true &&
        alwaysKey(next) === key
          ? { by: 'policy', action, timestamp: Date.now() }
          : null,
      );
    }

    return c.json({ ok: true, promptId: id, action: body.action, ...(note ? { note } : {}) });
  });
}
