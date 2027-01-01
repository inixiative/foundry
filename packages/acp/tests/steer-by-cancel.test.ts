import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { InitializeRequest } from '@agentclientprotocol/sdk';
import { liveWatchFixture } from '../../foundry/tests/helpers/live-watch-fixture';
import { serveDaemon, spawnFoundryAcp, until } from './helpers/acp-host';

// T3 has no ACP steer: it cancels and sends the new prompt about 50 ms later. On 2026-12-31 that stopped
// the work it meant to steer, three times in one thread. Whether it steers is the harness's to say.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

const INITIALIZE: InitializeRequest = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 't3-code', version: '0.0.0' },
};

/** A T3-like host with one prompt running on the harness. */
async function running(options: Parameters<typeof liveWatchFixture>[1] = {}) {
  await mkdir(resolve('.foundry/qa'), { recursive: true });
  const dir = await mkdtemp(resolve('.foundry/qa/acp-steer-'));
  const f = await liveWatchFixture(dir, options);
  const daemon = serveDaemon(f.viewer);
  cleanup.push(async () => {
    daemon.stop();
    await f.close();
  });
  const h = spawnFoundryAcp(daemon.launchPath);
  cleanup.push(() => h.close());
  await h.agent.request('initialize', INITIALIZE);
  const { sessionId } = await h.agent.request('session/new', {
    cwd: join(dir, 'P'),
    mcpServers: [],
  });
  const prompt = (text: string) =>
    h.agent.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  const cancel = () => h.agent.notify('session/cancel', { sessionId });
  const said = () =>
    h
      .updates(sessionId)
      .map((u) =>
        u.sessionUpdate === 'agent_message_chunk' && u.content.type === 'text'
          ? u.content.text
          : '',
      )
      .join('');
  const first = prompt('one');
  await until(() => f.attempts[0]?.native.dispatch === 'attempted', 'first dispatched');
  const attempt = f.attempts[0];
  const say = (text: string) => attempt.emit({ kind: 'text_delta', itemId: 'answer', text });
  say('Working. ');
  await until(() => said().includes('Working.'), 'first output shown');
  return { f, h, sessionId, prompt, cancel, said, first, attempt, say };
}

test('cancel then a new prompt steers a harness that can: the turn runs on and the new prompt carries the rest of it', async () => {
  const { f, prompt, cancel, said, first, attempt, say } = await running();
  await cancel();
  expect(await first).toEqual({ stopReason: 'cancelled' });
  say('Between. ');
  await Bun.sleep(50);
  // No prompt of the host's is open, so nothing is sent to it.
  expect(said()).not.toContain('Between.');
  const second = prompt('two');
  await until(() => f.pushes.includes('two'), 'steered into the running turn');
  say('After.');
  await until(() => said().includes('After.'), 'output after the steer');
  expect(said()).toContain('Working. Between. After.');
  await Bun.sleep(700);
  expect(f.interrupts).toEqual([]);
  expect(f.attempts).toHaveLength(1);
  attempt.finish(false, 'done');
  expect(await second).toEqual({ stopReason: 'end_turn' });
});

test('a second steer goes into the same turn', async () => {
  const { f, prompt, cancel, said, first, attempt, say } = await running();
  await cancel();
  const second = prompt('two');
  expect(await first).toEqual({ stopReason: 'cancelled' });
  await until(() => f.pushes.includes('two'), 'first steer');
  await cancel();
  const third = prompt('three');
  expect(await second).toEqual({ stopReason: 'cancelled' });
  await until(() => f.pushes.includes('three'), 'second steer');
  say('Both.');
  await until(() => said().includes('Both.'), 'output after both');
  attempt.finish(false, 'done');
  expect(await third).toEqual({ stopReason: 'end_turn' });
  expect(f.interrupts).toEqual([]);
  expect(f.attempts).toHaveLength(1);
});

test('cancel with no prompt after it stops the turn, and a steered one too', async () => {
  const { f, prompt, cancel, first, attempt } = await running();
  await cancel();
  const second = prompt('two');
  await first;
  await until(() => f.pushes.includes('two'), 'steered');
  await cancel();
  expect(await second).toEqual({ stopReason: 'cancelled' });
  await until(() => f.interrupts.length > 0, 'stopped');
  expect(f.interrupts).toEqual([attempt.native.admissionId]);
});

test('a harness that refuses the message is stopped and the prompt runs next', async () => {
  const { f, prompt, cancel, first } = await running();
  f.sessions[0].push = async () => ({ outcome: 'ignored', reason: 'refused' });
  await cancel();
  const second = prompt('two');
  expect(await first).toEqual({ stopReason: 'cancelled' });
  await until(() => f.attempts.length === 2, 'the prompt runs after the stopped turn');
  expect(f.interrupts).toHaveLength(1);
  f.attempts[1].finish(false, 'two done');
  expect(await second).toEqual({ stopReason: 'end_turn' });
});

test('a session set to queue is stopped at once', async () => {
  const { f, h, sessionId, prompt, cancel, first } = await running();
  await h.agent.request('session/set_config_option', {
    sessionId,
    configId: 'steer',
    value: 'queue',
  });
  await cancel();
  const second = prompt('two');
  expect(await first).toEqual({ stopReason: 'cancelled' });
  await until(() => f.attempts.length === 2, 'the prompt runs after the stopped turn');
  expect(f.pushes).toEqual([]);
  f.attempts[1].finish(false, 'two done');
  expect(await second).toEqual({ stopReason: 'end_turn' });
});

test("the steered turn's failure reaches the prompt that is still open", async () => {
  const { f, prompt, cancel, first, attempt } = await running();
  await cancel();
  const second = prompt('two').then(
    () => 'answered',
    (error: Error) => error.message,
  );
  await first;
  await until(() => f.pushes.includes('two'), 'steered');
  attempt.finish(true);
  expect(await second).toContain('Foundry turn failed');
});

test('a command after a cancel is no steer: the turn is stopped', async () => {
  const { f, prompt, cancel, first } = await running();
  await cancel();
  await first;
  expect(await prompt('/feedback')).toEqual({ stopReason: 'end_turn' });
  await until(() => f.interrupts.length === 1, 'stopped');
});

test('closing the session or the host right after a cancel still stops the turn', async () => {
  const closed = await running();
  await closed.cancel();
  await closed.h.agent.request('session/close', { sessionId: closed.sessionId });
  expect(closed.f.interrupts).toHaveLength(1);

  const gone = await running();
  await gone.cancel();
  await gone.first;
  gone.h.endInput();
  await until(() => gone.f.interrupts.length === 1, 'stopped after the host left');
});
