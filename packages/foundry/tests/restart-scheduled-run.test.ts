import './helpers/isolate-archive';
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActionQueue,
  ContextStack,
  EventStream,
  Harness,
  InterventionLog,
  type LLMMessage,
} from '@inixiative/foundry-core';
import { buildAgents, ThreadFactory } from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import type { TaskSink } from '../src/providers/session-backed';
import { ConfigStore, starterConfig } from '../src/viewer/config';
import { createViewer } from '../src/viewer/server';

const HOUR = 3_600_000;

async function setUp(dir: string) {
  const config = starterConfig('controlled', 'controlled');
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
  config.layers = {};
  config.setupComplete = true;
  await new ConfigStore(dir).save(config);
}

async function boot(dir: string, unloadable?: string) {
  const configStore = new ConfigStore(dir);
  const config = await configStore.load();
  const stack = new ContextStack([]);
  const eventStream = new EventStream();
  const heard: string[] = [];
  const provider = {
    id: 'controlled',
    async complete(messages: LLMMessage[]) {
      heard.push(JSON.stringify(messages.at(-1)));
      return { model: 'controlled', content: 'Started it.' };
    },
  };
  const factory = new ThreadFactory({
    stack,
    runtime: new ThreadRuntimeManager({ config, log() {}, warn() {}, eventStream }),
    agents: buildAgents(config, stack, { provider }),
  });
  const create = factory.create.bind(factory);
  factory.create = (id, ...rest) => {
    if (id === unloadable) throw Error('its worker is turned off');
    return create(id, ...rest);
  };
  const harness = new Harness(factory.create('main', { cwd: dir }));
  harness.setDefaultExecutor('worker');
  let observeTask: TaskSink = () => {};
  const viewer = createViewer({
    harness,
    eventStream,
    interventions: new InterventionLog(),
    configDir: dir,
    configStore,
    threadFactory: factory,
    actionQueue: new ActionQueue(),
    taskSources: [
      {
        observeTasks: (sink) => {
          observeTask = sink;
          return () => {};
        },
      },
    ],
  });
  return { viewer, heard, observeTask: (...task: Parameters<TaskSink>) => observeTask(...task) };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
  expect(done()).toBe(true);
};

/** A scheduled run leaves a command in the background, Foundry restarts, and the next run is due. */
async function restartMidRun(dir: string): Promise<string> {
  await setUp(dir);
  const { viewer, heard, observeTask } = await boot(dir);
  const scheduler = viewer.records.schedules?.scheduler;
  await scheduler?.save(
    { id: 'train', name: 'Train', prompt: 'Run the train', when: { every: '1h' } },
    { kind: 'global' },
  );
  const threadId = (await scheduler?.runNow('train'))?.threadId;
  if (!threadId) throw Error('the run did not start');
  await until(() => heard.length === 1 && viewer.liveTurns() === 0);
  observeTask(
    threadId,
    {
      phase: 'started',
      taskId: 'sh-1',
      taskType: 'local_bash',
      toolUseId: 'toolu_1',
      description: 'Run the release train',
    },
    1,
  );
  viewer.restartRoll.offerUpdate({ candidate: 'cand', restart: () => {} });
  viewer.localStore?.close();
  setSystemTime(new Date(Date.now() + HOUR + 60_000));
  return threadId;
}

const cleanup: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-run-'));
  cleanup.push(dir);
  return dir;
};

afterEach(() => {
  setSystemTime();
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('a scheduled run waiting on a background command is resumed after a restart, and no second run starts beside it', async () => {
  const dir = tempDir();
  await restartMidRun(dir);
  const { viewer, heard } = await boot(dir);
  const scheduler = viewer.records.schedules?.scheduler;
  // The scheduler's first tick comes before held turns resume.
  await scheduler?.tick();
  expect(scheduler?.runs('train').map((run) => run.outcome)).toEqual(['skipped', 'started']);
  await viewer.resumeHeldTurns();
  await until(() => heard.length === 1 && viewer.liveTurns() === 0);
  expect(heard[0]).toContain('- Run the release train');
  viewer.localStore?.close();
});

test("a held run whose thread can't load doesn't stop the schedule's next run", async () => {
  const dir = tempDir();
  const { viewer } = await boot(dir, await restartMidRun(dir));
  const scheduler = viewer.records.schedules?.scheduler;
  await scheduler?.tick();
  expect(scheduler?.runs('train').map((run) => run.outcome)).toEqual(['started', 'started']);
  await until(() => viewer.liveTurns() === 0);
  viewer.localStore?.close();
});
