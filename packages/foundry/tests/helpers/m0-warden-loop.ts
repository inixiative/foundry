import { tmpdir } from 'node:os';
import './isolate-archive';
import { Database } from 'bun:sqlite';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type CompletionOpts,
  ContextLayer,
  ContextStack,
  EventStream,
  Harness,
  InterventionLog,
  type LLMMessage,
  type LLMProvider,
  type ScriptResult,
  type ScriptTool,
  type Signal,
  ToolRegistry,
  type ToolResult,
} from '@inixiative/foundry-core';
import { ProjectRegistry } from '../../src/agents/project';
import { buildAgents, ThreadFactory } from '../../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../../src/agents/thread-runtime';
import type { SessionAdapter } from '../../src/providers/session-adapter';
import { SessionBackedProvider } from '../../src/providers/session-backed';
import { ConfigStore, type FoundryConfig, starterConfig } from '../../src/viewer/config';
import { createViewer } from '../../src/viewer/server';
import { fakeChorus } from './fake-chorus';

export const domains = ['architecture', 'testing'] as const;
export type Domain = (typeof domains)[number];
export const instructions = (d: Domain) =>
  `INSTRUCTIONS_${d}: assess only your Warden interpretation; preserve compatibility.`;
export const domainKnowledge = (d: Domain) =>
  d === 'architecture'
    ? 'DOMAIN_ARCH: prefer additive schema evolution and maintain old readers.'
    : 'DOMAIN_TEST: verify legacy projections with an executable regression.';
export const interpretation = (thread: string, d: Domain) =>
  d === 'architecture'
    ? `ARCH_${thread}: preserve display_name alias while adding preferred_name; expand before contract.`
    : `TEST_${thread}: retain a display_name projection regression when preferred_name is populated.`;

export interface Call {
  phase: 'pre' | 'guard' | 'post' | 'central';
  thread: string;
  domain?: Domain;
  messages: LLMMessage[];
  options: Pick<
    CompletionOpts,
    'threadId' | 'model' | 'maxTokens' | 'tools' | 'timeout' | 'maxTurns'
  >;
  response?: string;
}
export function gate<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
export async function bounded<T>(promise: Promise<T>, label: string, ms = 1500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error(`M0 observation deadline: ${label}`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export async function until(predicate: () => boolean, label: string, ms = 1500) {
  const deadline = performance.now() + ms;
  while (!predicate()) {
    if (performance.now() >= deadline) throw Error(`M0 observation deadline: ${label}`);
    await Bun.sleep(1);
  }
}
export interface ScenarioOptions {
  failExecutor?: boolean;
  /** Run the executor on a native session through this adapter (warm-cache delivery) instead of the controlled provider. */
  session?: () => SessionAdapter;
  /** Change the scenario's settings before the viewer starts (a role's budget, say). */
  configure?: (config: FoundryConfig) => void;
}

/** No model calls. Production factory, tool loop, HTTP dispatch, runtime and SQLite; the
 * central model's answers, a hosted Chorus and the finite fixture migration tool are controlled. */
export async function m0Scenario(options: ScenarioOptions = {}) {
  // The test temp dir, not the checkout: a scenario's projects compose their instruction ladder from
  // every directory above them, and a checkout may sit under other CLAUDE.md files.
  const parent = process.env.FOUNDRY_M0_OUTPUT_DIR ?? tmpdir();
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, 'm0-warden-loop-'));
  const calls: Call[] = [],
    signals: Array<{ thread: string; signal: Signal }> = [],
    turns: unknown[] = [],
    checkpoints: unknown[] = [];
  const closers: Array<() => void> = [];
  const releases: Array<() => void> = [];
  let active: Awaited<ReturnType<typeof construct>>;
  async function construct() {
    const config = starterConfig('controlled', 'controlled');
    config.setupComplete = true;
    const projects = new ProjectRegistry();
    for (const id of ['P', 'Q']) {
      const path = join(dir, id);
      await mkdir(path, { recursive: true });
      config.projects[id] = { id, path, chorus: { enabled: true } };
      projects.register({ id, path, label: id, tags: [], runtime: 'claude-code' });
    }
    config.agents = {
      worker: {
        id: 'worker',
        kind: 'executor',
        provider: 'controlled',
        model: 'controlled',
        prompt: '',
        temperature: 0,
        enabled: true,
      },
    };
    options.configure?.(config);
    const stack = new ContextStack(
      domains.map((d) => {
        const layer = new ContextLayer({
          id: d,
          prompt: instructions(d),
          segment: 'domain-knowledge',
        });
        layer.set(domainKnowledge(d));
        return layer;
      }),
    );
    const tools = new ToolRegistry();
    const sql = new Database(join(dir, 'migration.sqlite'));
    sql.exec(
      'CREATE TABLE IF NOT EXISTS people (thread TEXT PRIMARY KEY, display_name TEXT NOT NULL)',
    );
    const migration: ScriptTool = {
      id: 'migration',
      kind: 'script',
      capability: 'data:write',
      async evaluate<T>(code: string): Promise<ToolResult<ScriptResult<T>>> {
        if (!/^migrate:(a|b|outside)$/.test(code)) throw Error('Unapproved fixture operation');
        const thread = code.slice(8);
        sql
          .query("INSERT OR IGNORE INTO people(thread,display_name) VALUES (?, 'Ada')")
          .run(thread);
        const columns = sql.query('PRAGMA table_info(people)').all() as { name: string }[];
        if (!columns.some((c) => c.name === 'preferred_name'))
          sql.exec('ALTER TABLE people ADD COLUMN preferred_name TEXT');
        sql.query('UPDATE people SET preferred_name=display_name WHERE thread=?').run(thread);
        const row = sql
          .query('SELECT display_name,preferred_name FROM people WHERE thread=?')
          .get(thread) as { display_name: string; preferred_name: string };
        if (row.display_name !== 'Ada' || row.preferred_name !== 'Ada')
          throw Error('Legacy-read regression failed');
        const observation = `MIGRATION_APPLIED owner=${thread}; legacy display_name=Ada; preferred_name=Ada; legacy-read=PASS`;
        return {
          ok: true,
          data: { result: { ...row, observation } as T, logs: [], durationMs: 0 },
          summary: observation,
        };
      },
    };
    tools.register(
      migration,
      'Finite controlled additive SQLite migration and legacy-read regression; no arbitrary evaluation',
    );
    const copyCall = (
      phase: Call['phase'],
      messages: LLMMessage[],
      opts: CompletionOpts = {},
      domain?: Domain,
    ): Call => {
      const call: Call = {
        phase,
        thread: opts.threadId?.split(':aux:')[0] ?? 'missing',
        domain,
        messages: structuredClone(messages),
        options: {
          threadId: opts.threadId,
          model: opts.model,
          maxTokens: opts.maxTokens,
          tools: opts.tools,
          timeout: opts.timeout,
          maxTurns: opts.maxTurns,
        },
      };
      calls.push(call);
      return call;
    };
    const controlled: LLMProvider = {
      id: 'controlled',
      async complete(messages, opts = {}) {
        const call = copyCall('central', messages, opts);
        if (options.failExecutor) throw Error('CONTROLLED_EXECUTOR_FAILURE');
        const user = messages.find((m) => m.role === 'user')?.content ?? '';
        const toolReply = messages.findLast(
          (m) => m.role === 'user' && m.content.startsWith('[Tool Result '),
        );
        // Wardens that chimed in follow the user's text in the same message.
        if (user.split('\n\n---\n\n')[0] === 'Perform the migration' && !toolReply)
          return {
            model: 'controlled',
            content: '',
            toolCalls: [
              {
                id: `migration-${opts.threadId}`,
                name: 'migration_evaluate',
                input: { code: `migrate:${opts.threadId}` },
              },
            ],
          };
        const result = toolReply?.content ?? 'CONTINUED_WITHOUT_REPEATING_MIGRATION';
        call.response = result;
        return { model: 'controlled', content: result };
      },
    };
    const provider: LLMProvider = options.session
      ? new SessionBackedProvider({
          id: 'controlled',
          adapter: options.session(),
          defaultModel: 'controlled',
        })
      : controlled;
    // The hosted Chorus: each Warden points at its own guidance and asks for its layer on a message;
    // the guard is all clear.
    const chorus = fakeChorus([...domains]);
    for (const d of domains) {
      chorus.speakOn['chorus.advise'] = {
        ...chorus.speakOn['chorus.advise'],
        [d]: [`${d} guidance: ${domainKnowledge(d)}`],
      };
      chorus.layers[d] = [d];
    }
    const call = chorus.remote.call.bind(chorus.remote);
    chorus.remote.call = (async (operation, input) => {
      calls.push({
        phase: operation === 'chorus.guard' ? 'guard' : 'pre',
        thread: 'chorus',
        messages: [{ role: 'user', content: JSON.stringify({ operation, input }) }],
        options: {},
      });
      return call(operation, input);
    }) as typeof chorus.remote.call;
    const events = new EventStream();
    const manager = new ThreadRuntimeManager({
      config,
      eventStream: events,
      log() {},
      warn() {},
      chorusRemote: () => chorus.remote,
    });
    const detach = manager.addSignalSink((signal, owner) => {
      signals.push({ thread: owner.threadId ?? 'missing', signal: structuredClone(signal) });
    });
    const factory = new ThreadFactory({
      stack,
      runtime: manager,
      agents: buildAgents(config, stack, { provider, tools }),
    });
    const main = factory.create('a', { projectId: 'P', cwd: join(dir, 'P') });
    projects.get('P')!.addThread(main);
    const harness = new Harness(main);
    harness.setDefaultExecutor('worker');
    const configStore = new ConfigStore(dir);
    await configStore.save(config);
    const viewer = createViewer({
      harness,
      eventStream: events,
      interventions: new InterventionLog(),
      configStore,
      configDir: dir,
      threadFactory: factory,
      projectRegistry: projects,
    });
    for (const [id, projectId] of [
      ['b', 'P'],
      ['outside', 'Q'],
    ])
      if (!manager.get(id)) {
        const thread = factory.create(id, { projectId, cwd: join(dir, projectId) });
        projects.get(projectId)!.addThread(thread);
        viewer.directory.add(thread);
      }
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      manager.disposeAll();
      detach();
      viewer.localStore?.close();
      sql.close();
    };
    closers.push(close);
    return { ...viewer, manager, factory, stack, close };
  }
  try {
    active = await construct();
  } catch (error) {
    for (const close of closers.reverse()) close();
    throw error;
  }
  const inspect = () => ({ calls, signals, turns, checkpoints });
  return {
    dir,
    calls,
    signals,
    turns,
    releases,
    get current() {
      return active;
    },
    async send(thread: string, id: string, message = 'Continue') {
      const response = await bounded(
        Promise.resolve(
          active.app.request('/api/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ threadId: thread, id, message }),
          }),
        ),
        id,
      );
      const body = await response.json();
      const record = {
        thread,
        id,
        message,
        status: response.status,
        body: structuredClone(body),
        trace: active.localStore!.traceForTurn(id),
      };
      turns.push(record);
      return record;
    },
    async checkpoint(label: string) {
      checkpoints.push({ label, at: Date.now() });
      await Bun.write(join(dir, 'evidence.json'), JSON.stringify(inspect(), null, 2));
    },
    async restart() {
      await this.checkpoint('before reconstruction');
      active.close();
      active = await construct();
      await this.checkpoint('after reconstruction');
    },
    async close() {
      for (const release of releases) release();
      await this.checkpoint('final before cleanup');
      for (const close of closers.reverse()) close();
      await Bun.write(
        join(dir, 'cleanup.json'),
        JSON.stringify({
          runtimesDisposed: ['a', 'b', 'outside'].every((id) => !active.manager.get(id)),
          journalAndSqlClosed: true,
        }),
      );
    },
  };
}
