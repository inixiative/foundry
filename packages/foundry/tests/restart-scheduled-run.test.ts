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

afterEach(() => {
  setSystemTime();
});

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

async function boot(dir: string) {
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

test('a scheduled run waiting on a background command is resumed after a restart, and no second run starts beside it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'restart-run-'));
  try {
    await setUp(dir);
    const before = await boot(dir);
    const train = before.viewer.records.schedules?.scheduler;
    if (!train) throw Error('no scheduler');
    await train.save(
      { id: 'train', name: 'Train', prompt: 'Run the train', when: { every: '1h' } },
      { kind: 'global' },
    );
    const { threadId } = await train.runNow('train');
    if (!threadId) throw Error('the run did not start');
    await until(() => before.heard.length === 1 && before.viewer.liveTurns() === 0);
    before.observeTask(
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
    before.viewer.restartRoll.offerUpdate({ candidate: 'cand', restart: () => {} });
    before.viewer.localStore?.close();

    // The next run is due by the time Foundry is back, and the scheduler ticks before turns resume.
    setSystemTime(new Date(Date.now() + HOUR + 60_000));
    const after = await boot(dir);
    const scheduler = after.viewer.records.schedules?.scheduler;
    await scheduler?.tick();
    expect(scheduler?.runs('train').map((run) => run.outcome)).toEqual(['skipped', 'started']);
    await after.viewer.resumeHeldTurns();
    await until(() => after.heard.length === 1 && after.viewer.liveTurns() === 0);
    expect(after.heard[0]).toContain('- Run the release train');
    after.viewer.localStore?.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
