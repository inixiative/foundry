import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContextStack,
  EventStream,
  Harness,
  InterventionLog,
  type LLMProvider,
} from '@inixiative/foundry-core';
import { Hono } from 'hono';
import { ProjectRegistry } from '../src/agents/project';
import {
  buildAgents,
  buildLayers,
  type SourceResolver,
  ThreadFactory,
} from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import { LocalSessionStore } from '../src/persistence/local-session-store';
import { ConfigStore, starterConfig } from '../src/viewer/config';
import { registerRuntimeRoutes } from '../src/viewer/routes/runtime';
import { withStreams } from './helpers/data-stream';
import { fakeChorus } from './helpers/fake-chorus';

for (const operation of ['create', 'fork'] as const) {
  test(`HTTP ${operation} gives the thread its project, and so its project's hosted Chorus, before runtime ownership is captured`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'foundry-project-route-'));
    let runtime: ThreadRuntimeManager | undefined;
    try {
      const config = starterConfig('controlled', 'controlled');
      config.layers = {
        reference: {
          id: 'reference',
          domain: 'compatibility',
          segment: 'domain-knowledge',
          prompt: 'Compatibility evidence',
          sourceIds: [],
          staleness: 0,
          enabled: true,
        },
      };
      config.agents = {
        worker: {
          id: 'worker',
          kind: 'executor',
          prompt: '',
          provider: 'controlled',
          model: 'controlled',
          enabled: true,
        },
      };
      // The project's Wardens are its hosted Chorus's; the settings declare none.
      const chorus = fakeChorus(['compatibility']);
      config.projects.P = {
        id: 'P',
        path: dir,
        layers: { reference: { enabled: false } },
      };
      const store = new ConfigStore(dir);
      await store.save(config);
      const saved = await new ConfigStore(dir).load();
      let calls = 0;
      const llm: LLMProvider = {
        id: 'controlled',
        async complete() {
          calls++;
          throw Error('Creating a thread must not call a model');
        },
      };
      const events = new EventStream();
      const sourceResolver: SourceResolver = (id, cfg) => {
        const source = cfg.sources[id];
        return source?.type === 'markdown'
          ? { id, load: async () => Bun.file(source.uri).text() }
          : null;
      };
      const layerDeps = { sourceResolver };
      const stack = new ContextStack(buildLayers(saved, layerDeps));
      const agentDeps = { provider: llm };
      runtime = new ThreadRuntimeManager({
        config: saved,
        chorusRemote: (projectId) => (projectId === 'P' ? chorus.remote : undefined),
        eventStream: events,
        log() {},
        warn() {},
      });
      const factory = new ThreadFactory({
        stack,
        agents: buildAgents(saved, stack, agentDeps),
        runtime,
        configuration: { config: saved, layers: layerDeps, agents: agentDeps },
      });
      const main = factory.create('main');
      // Outside a project there is no chorus.
      expect(runtime.get(main.id)!.chorus()).toBeUndefined();
      const registry = new ProjectRegistry();
      const project = registry.register({
        id: 'P',
        path: dir,
        label: 'Project',
        tags: [],
        runtime: 'claude-code',
      });
      const source = factory.create('source', { projectId: project.id, cwd: dir });
      project.addThread(source);
      expect(runtime.get(source.id)!.chorus()).toBe(chorus.remote);
      const app = new Hono();
      registerRuntimeRoutes(
        app,
        withStreams({
          harness: new Harness(main),
          eventStream: events,
          interventions: new InterventionLog(),
          threadFactory: factory,
          projectRegistry: registry,
          configStore: store,
          // Forking runs on the local session store.
          localStore: new LocalSessionStore(':memory:'),
        }),
      );
      const response = await app.request(
        operation === 'create' ? '/api/threads' : '/api/threads/source/fork',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            operation === 'create' ? { id: 'created', projectId: project.id } : { atSeq: 0 },
          ),
        },
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { threadId: string };
      const thread = project.threads.get(body.threadId)!;
      expect(thread.meta.projectId).toBe(project.id);
      const owned = runtime.get(thread.id)!;
      expect(owned.chorus()).toBe(chorus.remote);
      expect(thread.stack.getLayer('reference')).toBeUndefined();
      expect(calls).toBe(0);
    } finally {
      runtime?.disposeAll();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
