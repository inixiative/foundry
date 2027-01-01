import './helpers/isolate-archive';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ContextStack,
  EventStream,
  Executor,
  Harness,
  InterventionLog,
  Thread,
} from '@inixiative/foundry-core';
import {
  CANCELLED_BEFORE_DISPATCH,
  CANCELLED_BEFORE_START,
  RESTART_RESUME_NOTE,
} from '../src/turns/turn-service';
import { createViewer } from '../src/viewer/server';
import { connectStreams } from './helpers/data-stream';
import { liveWatchFixture, until } from './helpers/live-watch-fixture';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/**
 * A viewer whose `main` executor records each turn as it starts and holds it until released. The
 * executor can also ask for native admission, which runs the turn's real native preflight.
 */
function heldViewer() {
  const dir = mkdtempSync(join(tmpdir(), 'foundry-turns-'));
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const preflights: Array<{ payload: string; error?: string }> = [];
  // A turn named `steerable…` takes steers (recorded; `refuse` answers the next one ignored); one
  // named `unsteerable…` reports a runtime that can't steer.
  const steers: string[] = [];
  const steerAnswer: { next: 'steered' | 'unknown' | 'ignored' } = { next: 'steered' };
  const main = new Thread('main', new ContextStack());
  main.register(
    new Executor({
      id: 'worker',
      stack: main.stack,
      handler: async (_context, payload, meta) => {
        started.push(String(payload));
        const observation = meta?.nativeObservation;
        if (String(payload).startsWith('steerable'))
          observation?.steerable?.({
            push: async (text) => {
              const outcome = steerAnswer.next;
              steerAnswer.next = 'steered';
              if (outcome === 'ignored') return { outcome, reason: 'no owned in-flight turn' };
              steers.push(text);
              return { outcome };
            },
          });
        if (String(payload).startsWith('unsteerable'))
          observation?.steerable?.({
            reason: 'Fake runtime can’t take a message into a running turn',
          });
        await new Promise<void>((resolve) => gates.set(String(payload), resolve));
        if (String(payload).startsWith('native') && observation) {
          try {
            await observation.preflight?.(observation.owner);
            preflights.push({ payload: String(payload) });
          } catch (error) {
            preflights.push({ payload: String(payload), error: (error as Error).message });
            throw error;
          }
        }
        return `done:${payload}`;
      },
    }),
  );
  const harness = new Harness(main);
  harness.setDefaultExecutor('worker');
  const viewer = createViewer({
    harness,
    eventStream: new EventStream(),
    interventions: new InterventionLog(),
    configDir: dir,
  });
  const client = connectStreams(viewer);
  cleanup.push(async () => {
    for (const release of gates.values()) release();
    client.disconnect();
    await viewer.analyticsReady.catch(() => {});
    viewer.localStore?.close();
    rmSync(dir, { force: true, recursive: true });
  });
  const post = (path: string, body: unknown = {}) =>
    viewer.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return {
    main,
    viewer,
    client,
    started,
    preflights,
    steers,
    steerAnswer,
    post,
    release: (payload: string) => gates.get(payload)?.(),
    send: (id: string, extra: Record<string, unknown> = {}) =>
      post('/api/messages/send', {
        id,
        threadId: 'main',
        message: id,
        clientId: client.socket.data.clientId,
        ...extra,
      }),
    steer: (id: string, threadId = 'main') => post(`/api/threads/${threadId}/turns/${id}/steer`),
    interrupt: (id: string, threadId = 'main') =>
      post(`/api/threads/${threadId}/turns/${id}/interrupt`),
    terminal: (id: string) => client.terminal('main', id),
  };
}

test('a busy thread queues: the second turn is accepted at once and runs after the first settles', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  const first = await v.send('first');
  expect(first.status).toBe(202);
  expect(await first.json()).toMatchObject({ status: 'accepted', queued: false });
  await until(() => v.started.length === 1, 'first started');
  // The executor holds the first turn's input, so it is active; the second waits queued.
  expect(v.viewer.localStore!.turn('first')?.status).toBe('active');

  const second = await v.send('second');
  expect(second.status).toBe(202);
  expect(await second.json()).toMatchObject({ status: 'accepted', queued: true });
  // Accepted durably while queued: the journal holds it, the executor has not seen it.
  expect(v.viewer.localStore!.turn('second')?.status).toBe('queued');
  await Bun.sleep(50);
  expect(v.started).toEqual(['first']);

  v.release('first');
  expect((await v.terminal('first')).type).toBe('done');
  await until(() => v.started.length === 2, 'second started after first settled');
  expect(v.started).toEqual(['first', 'second']);
  v.release('second');
  expect(await v.terminal('second')).toMatchObject({ type: 'done', content: 'done:second' });
  expect(v.viewer.localStore!.turn('first')?.status).toBe('completed');
  expect(v.viewer.localStore!.turn('second')?.status).toBe('completed');
});

test('a turn the chorus chimed into records the chiming regions apart from its standing layers', async () => {
  const v = heldViewer();
  // Stands in for the pre-message flow: two Warden chimes and a routing block, as composeDecoration builds them.
  v.main.middleware.use('chorus', async (ctx, next) => {
    ctx.annotations.decoration = {
      input: { hash: 'h', capturedAt: 1 },
      blocks: [
        { role: 'content', id: 'decoration:routing', text: 'Routed.' },
        ...['permissions', 'data-model', 'permissions'].map((region, i) => ({
          role: 'content' as const,
          id: `decoration:${region}:${i}`,
          source: region,
          segment: 'domain-knowledge',
          placement: 'after-message' as const,
          text: `The ${region} Warden chimed in:\n- see its doc`,
        })),
      ],
      participants: [],
      omissions: [],
      conflicts: [],
    };
    return next();
  });
  await v.client.open('thread:main');
  expect((await v.send('chimed')).status).toBe(202);
  await until(() => v.started.length === 1, 'chimed started');
  v.release(v.started[0]!);
  expect((await v.terminal('chimed')).type).toBe('done');
  const reply = v.viewer
    .localStore!.messageIndex('main')
    .messages.find((m) => m.turnId === 'chimed' && m.actor !== 'user');
  // Each region once, in the order it chimed; routing is not a chime.
  expect(reply?.meta?.chorusChimes).toEqual(['permissions', 'data-model']);
});

test('the synchronous route runs through the same queue', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('streamed');
  await until(() => v.started.length === 1, 'streamed started');
  const sync = v.viewer.app.request('/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'sync', threadId: 'main', message: 'sync' }),
  });
  await Bun.sleep(50);
  expect(v.started).toEqual(['streamed']);
  v.release('streamed');
  await until(() => v.started.length === 2, 'sync started');
  v.release('sync');
  const response = await sync;
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ id: 'sync', content: 'done:sync' });
});

test('stopping a queued turn cancels it before it runs; it settles failed with cancelled evidence', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('running');
  await until(() => v.started.length === 1, 'running started');
  await v.send('queued');

  const stop = await v.interrupt('queued');
  expect(stop.status).toBe(200);
  expect(await stop.json()).toEqual({ outcome: 'cancelled' });
  // Settled at once, while the turn ahead of it still runs.
  const terminal = await v.terminal('queued');
  expect(terminal).toMatchObject({ type: 'error', error: CANCELLED_BEFORE_START, cancelled: true });
  expect(v.viewer.localStore!.turn('queued')?.status).toBe('failed');
  expect(v.viewer.localStore!.turn('running')?.status).toBe('active');

  v.release('running');
  expect((await v.terminal('running')).type).toBe('done');
  expect(v.started).toEqual(['running']);
  const turn = v.viewer.localStore!.turn('queued');
  expect(turn?.status).toBe('failed');
  const recorded = v.viewer
    .localStore!.messages('main')
    .find((message) => message.turnId === 'queued' && message.actor === 'agent');
  expect(recorded?.meta).toMatchObject({ cancelled: true, turnStatus: 'failed' });
});

test('a turn stopped before native dispatch is refused at its native preflight', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('native-turn');
  await until(() => v.started.length === 1, 'native turn in its executor');
  // No admission yet: the stop is recorded and takes effect at the native boundary.
  const stop = await v.interrupt('native-turn');
  expect(await stop.json()).toEqual({ outcome: 'requested' });
  v.release('native-turn');
  const terminal = await v.terminal('native-turn');
  expect(terminal).toMatchObject({ type: 'error', cancelled: true });
  expect(v.preflights).toEqual([{ payload: 'native-turn', error: CANCELLED_BEFORE_DISPATCH }]);
  expect(v.viewer.localStore!.turn('native-turn')?.status).toBe('failed');
});

test('the stop route names unknown and finished turns', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  expect((await v.interrupt('missing')).status).toBe(404);
  await v.send('done-turn');
  await until(() => v.started.length === 1, 'started');
  // The turn belongs to `main`, not another thread.
  expect((await v.interrupt('done-turn', 'elsewhere')).status).toBe(404);
  v.release('done-turn');
  await v.terminal('done-turn');
  const finished = await v.interrupt('done-turn');
  expect(finished.status).toBe(409);
  expect(((await finished.json()) as { error: string }).error).toContain('not running');
});

test('a dispatched native turn is stopped by its runtime; the thread then takes the next turn', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-stop-'));
  const f = await liveWatchFixture(dir);
  try {
    const first = f.send('native-first');
    expect((await first.response).status).toBe(202);
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    const stop = await f.viewer.app.request(
      `/api/threads/${f.thread.id}/turns/native-first/interrupt`,
      { method: 'POST' },
    );
    expect(await stop.json()).toEqual({ outcome: 'acknowledged' });
    expect(f.interrupts).toEqual([f.attempts[0].native.admissionId]);
    expect(await first.done).toMatchObject({ type: 'error', cancelled: true });
    expect(f.viewer.localStore!.turn('native-first')?.status).toBe('failed');

    const next = f.send('native-next');
    await until(() => f.attempts.length === 2, 'next turn admitted');
    f.attempts[1].finish();
    expect(await next.done).toMatchObject({ type: 'done', content: 'FINAL_ONLY' });
  } finally {
    await f.close();
  }
});

test('a restart pauses a dispatched native turn: stopped, its continuation held for the next boot', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-pause-'));
  const f = await liveWatchFixture(dir);
  try {
    const first = f.send('native-paused');
    expect((await first.response).status).toBe(202);
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    const restarts: string[] = [];
    f.viewer.restartRoll.offerUpdate({
      candidate: 'cand',
      pauseAfterMs: 0,
      restart: () => restarts.push('cand'),
    });
    await until(() => restarts.length === 1, 'restarted after the pause');
    expect(f.interrupts).toEqual([f.attempts[0].native.admissionId]);
    expect(await first.done).toMatchObject({ type: 'error', cancelled: true });
    // Its continuation waits in the journal: Foundry's line, never the owner's message.
    const held = f.viewer.localStore!.heldForRestart();
    expect(held).toHaveLength(1);
    expect(held[0].threadId).toBe(f.thread.id);
    const resume = f.viewer
      .localStore!.messages(f.thread.id)
      .find((m) => m.turnId === held[0].turnId && m.actor === 'user');
    expect(resume?.content).toBe(RESTART_RESUME_NOTE);
    expect(resume?.meta).toMatchObject({ foundryLine: 'resumed after a restart' });
    // It resumes the paused turn, so it carries that turn's owner authority.
    expect(f.viewer.localStore!.restartContinuationOf(held[0].turnId)).toBe('native-paused');
    // Asked again (a later check), the paused turn gets no second continuation.
    f.viewer.restartRoll.check();
    expect(f.viewer.localStore!.heldForRestart()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test('a process told to stop pauses a dispatched native turn: its continuation is held for the next boot', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-pause-'));
  const f = await liveWatchFixture(dir);
  try {
    const first = f.send('native-killed');
    expect((await first.response).status).toBe(202);
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    await f.viewer.restartRoll.pauseForStop();
    expect(f.interrupts).toEqual([f.attempts[0].native.admissionId]);
    expect(await first.done).toMatchObject({ type: 'error', cancelled: true });
    const held = f.viewer.localStore!.heldForRestart();
    expect(held).toHaveLength(1);
    expect(f.viewer.localStore!.restartContinuationOf(held[0].turnId)).toBe('native-killed');
  } finally {
    await f.close();
  }
});

test('a restart pause that reaches a turn already finishing cancels its continuation once, and the turn ends on its own', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-pause-'));
  const f = await liveWatchFixture(dir);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    const first = f.send('native-finishing');
    expect((await first.response).status).toBe(202);
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    // The native answer has arrived, so the runtime has nothing left to stop.
    f.attempts[0].observeTerminal(false);
    f.sessions[0].interruptNative = async () => 'no-turn';
    f.viewer.restartRoll.offerUpdate({ candidate: 'cand', pauseAfterMs: 0, restart: () => {} });
    await until(() => f.viewer.localStore!.heldForRestart().length === 0, 'continuation cancelled');
    f.attempts[0].finish();
    expect(await first.done).toMatchObject({ type: 'done' });
    // The finished turn stops its continuation again; one already cancelled needs no stop.
    await Bun.sleep(20);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await f.close();
  }
});

test('a runtime that cannot stop a turn is not paused: nothing is queued, it runs on', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-pause-'));
  const f = await liveWatchFixture(dir, { interruptible: false });
  try {
    const first = f.send('native-runs-on');
    expect((await first.response).status).toBe(202);
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    const restarts: string[] = [];
    f.viewer.restartRoll.offerUpdate({
      candidate: 'cand',
      pauseAfterMs: 0,
      restart: () => restarts.push('cand'),
    });
    // Asked once, answered that it can't: never shown as pausing, and nothing restarts.
    await Bun.sleep(50);
    expect(f.viewer.restartRoll.status().pausing).toEqual([]);
    expect(restarts).toEqual([]);
    expect(f.viewer.localStore!.heldForRestart()).toEqual([]);
    f.attempts[0].finish();
    expect(await first.done).toMatchObject({ type: 'done' });
    await until(() => restarts.length === 1, 'restarted once it finished');
    expect(f.viewer.localStore!.heldForRestart()).toEqual([]);
  } finally {
    await f.close();
  }
});

test('a stop that arrives while the native session is still starting refuses its admission: nothing is sent', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-stop-'));
  const f = await liveWatchFixture(dir);
  try {
    f.holdConstruction();
    const turn = f.send('starting');
    expect((await turn.response).status).toBe(202);
    await until(() => f.sessions.length === 1, 'native session constructing');
    const stop = await f.viewer.app.request(
      `/api/threads/${f.thread.id}/turns/starting/interrupt`,
      { method: 'POST' },
    );
    expect(await stop.json()).toEqual({ outcome: 'requested' });
    f.releaseConstruction();
    expect(await turn.done).toMatchObject({ type: 'error', cancelled: true });
    expect(f.interrupts).toEqual([]);
    expect(f.attempts.every((a) => a.native.dispatch === 'not-dispatched')).toBe(true);
  } finally {
    await f.close();
  }
});

test('a runtime that cannot stop a turn says so, and the turn runs to its end', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-stop-'));
  const f = await liveWatchFixture(dir, { interruptible: false });
  try {
    const turn = f.send('unstoppable');
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    const stop = await f.viewer.app.request(
      `/api/threads/${f.thread.id}/turns/unstoppable/interrupt`,
      { method: 'POST' },
    );
    expect(await stop.json()).toEqual({ outcome: 'unsupported' });
    f.attempts[0].finish();
    expect(await turn.done).toMatchObject({ type: 'done', content: 'FINAL_ONLY' });
    expect(f.viewer.localStore!.turn('unstoppable')?.status).toBe('completed');
  } finally {
    await f.close();
  }
});

test('live tool rows carry bounded input and output; text rows carry exactly the appended text', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-rows-'));
  const f = await liveWatchFixture(dir);
  try {
    const turn = f.send('rows');
    await until(() => f.attempts.length === 1, 'admission');
    const a = f.attempts[0];
    a.emit({ kind: 'text_delta', itemId: 'answer', text: 'Hello ' });
    a.emit({ kind: 'text_delta', itemId: 'answer', text: 'world' });
    a.emit({ kind: 'text', itemId: 'answer', text: 'Hello world' });
    a.emit({
      kind: 'tool_use',
      callId: 'c1',
      toolName: 'Read',
      toolInput: { file_path: '/x/a.ts' },
    });
    a.emit({ kind: 'tool_result', callId: 'c1', toolName: 'Read', toolOutput: 'contents' });
    a.emit({
      kind: 'tool_use',
      callId: 'c2',
      toolName: 'Write',
      toolInput: { file_path: '/x/big.ts', content: 'x'.repeat(5000) },
    });
    await until(
      () =>
        turn.client
          .data(`thread:${f.thread.id}`)
          .some((frame) => frame.payload.kind === 'activity' && frame.payload.row.callId === 'c2'),
      'rows delivered',
    );
    const rows = turn.client
      .data(`thread:${f.thread.id}`)
      .filter((frame) => frame.payload.kind === 'activity')
      .map((frame) => frame.payload);
    expect(rows.filter((p) => p.row.kind === 'text').map((p) => p.appended)).toEqual([
      'Hello ',
      'world',
    ]);
    const read = rows.filter((p) => p.row.callId === 'c1').map((p) => p.row);
    expect(read[0]).toMatchObject({ state: 'running', input: { file_path: '/x/a.ts' } });
    expect(read.at(-1)).toMatchObject({
      state: 'completed',
      output: 'contents',
      input: { file_path: '/x/a.ts' },
    });
    // Input too large to carry whole is omitted rather than cut.
    expect(rows.find((p) => p.row.callId === 'c2')!.row.input).toBeUndefined();
    a.finish();
    await turn.done;
  } finally {
    await f.close();
  }
});

test('executor thinking streams as live thought rows and is never journalled', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-thoughts-'));
  const f = await liveWatchFixture(dir);
  try {
    const turn = f.send('thoughts');
    await until(() => f.attempts.length === 1, 'admission');
    const a = f.attempts[0];
    a.emit({ kind: 'thinking', text: 'Checking the parser ' });
    a.emit({ kind: 'thinking', text: 'first.' });
    a.emit({ kind: 'text_delta', itemId: 'answer', text: 'Done' });
    a.emit({ kind: 'thinking', text: 'Second thought' });
    await until(
      () =>
        turn.client
          .data(`thread:${f.thread.id}`)
          .filter(
            (frame) => frame.payload.kind === 'activity' && frame.payload.row.kind === 'thought',
          ).length === 3,
      'thought rows delivered',
    );
    const thoughts = turn.client
      .data(`thread:${f.thread.id}`)
      .filter((frame) => frame.payload.kind === 'activity' && frame.payload.row.kind === 'thought')
      .map((frame) => frame.payload);
    expect(thoughts.map((p) => p.appended)).toEqual([
      'Checking the parser ',
      'first.',
      'Second thought',
    ]);
    expect(thoughts[1]!.row).toMatchObject({ id: 'thought:0', text: 'Checking the parser first.' });
    expect(thoughts[2]!.row.id).toBe('thought:1');
    a.finish();
    await turn.done;
    const detail = f.viewer.localStore!.turnDetail(f.thread.id, 'thoughts')!;
    expect(JSON.stringify(detail)).not.toContain('Checking the parser');
  } finally {
    await f.close();
  }
});

test('host instruction wrappers reach the executor verbatim; the journal and dispatch observation see only the user words', async () => {
  const v = heldViewer();
  const observed: string[] = [];
  v.main.signals.on('dispatch', (signal) => {
    observed.push((signal.content as { payload: string }).payload);
  });
  await v.client.open('thread:main');
  const prompt =
    '<t3_code_instructions>\nUse the T3 browser tools.\n</t3_code_instructions>\n\n<user_request>\nFix the flaky test\n</user_request>';
  const response = await v.viewer.app.request('/api/messages/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      id: 'wrapped',
      threadId: 'main',
      message: prompt,
      clientId: v.client.socket.data.clientId,
    }),
  });
  expect(response.status).toBe(202);
  await until(() => v.started.length === 1, 'wrapped started');
  expect(v.started).toEqual([prompt]);
  v.release(prompt);
  expect((await v.terminal('wrapped')).type).toBe('done');
  const user = v.viewer
    .localStore!.messages('main')
    .find((m) => m.turnId === 'wrapped' && m.actor === 'user')!;
  expect(user.content).toBe('Fix the flaky test');
  expect(user.meta).toEqual({
    hostInstructions: [{ tag: 't3_code_instructions', text: 'Use the T3 browser tools.' }],
  });
  expect(observed).toEqual(['Fix the flaky test']);
});

// CORE-001: steering a message into the running turn.

test('steering is on by default: a send during a running turn goes into it, and nothing runs on its own', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('steerable-running');
  await until(() => v.started.length === 1, 'running started');
  const sent = await v.send('a correction');
  expect(sent.status).toBe(202);
  expect(await sent.json()).toMatchObject({
    status: 'steered',
    queued: false,
    steer: { steered: true, into: 'steerable-running', native: 'steered' },
  });
  expect(v.steers).toEqual(['a correction']);
  // Its sender hears it went in; the journal keeps the message where it was sent, settled steered.
  expect(await v.terminal('a correction')).toMatchObject({
    type: 'steered',
    into: 'steerable-running',
  });
  const store = v.viewer.localStore!;
  expect(store.turn('a correction')?.status).toBe('steered');
  expect(store.phasesOf('main', 'steered')).toMatchObject([
    { turnId: 'a correction', record: { into: 'steerable-running', native: 'steered' } },
  ]);
  const messages = store.messages('main').filter((m) => m.turnId === 'a correction');
  expect(messages.map((m) => [m.actor, m.content])).toEqual([['user', 'a correction']]);

  v.release('steerable-running');
  expect((await v.terminal('steerable-running')).type).toBe('done');
  await Bun.sleep(50);
  expect(v.started).toEqual(['steerable-running']);
});

test('⌘↵ queues (delivery: queue); "Steer now" then sends the queued message into the running turn', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('steerable-running');
  await until(() => v.started.length === 1, 'running started');
  const sent = await v.send('later', { delivery: 'queue' });
  expect(await sent.json()).toMatchObject({ status: 'accepted', queued: true });
  expect(v.steers).toEqual([]);
  expect(v.viewer.localStore!.turn('later')?.status).toBe('queued');

  const steer = await v.steer('later');
  expect(steer.status).toBe(200);
  expect(await steer.json()).toEqual({
    steered: true,
    into: 'steerable-running',
    native: 'steered',
  });
  expect(v.steers).toEqual(['later']);
  expect(v.viewer.localStore!.turn('later')?.status).toBe('steered');
  // No longer queued: it can be neither steered nor stopped again.
  expect((await v.steer('later')).status).toBe(409);
  expect((await v.interrupt('later')).status).toBe(409);
  v.release('steerable-running');
  await v.terminal('steerable-running');
  await Bun.sleep(50);
  expect(v.started).toEqual(['steerable-running']);
});

test('with steering off a send queues; a queued message can still be steered in', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  const off = await v.viewer.app.request('/api/settings/threads', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ steer: false }),
  });
  expect(off.status).toBe(200);
  await v.send('steerable-running');
  await until(() => v.started.length === 1, 'running started');
  const sent = await v.send('waits');
  const body = (await sent.json()) as Record<string, unknown>;
  expect(body).toMatchObject({ status: 'accepted', queued: true });
  expect(body.steer).toBeUndefined();
  expect(v.steers).toEqual([]);
  expect(await (await v.steer('waits')).json()).toMatchObject({ steered: true });
  expect(v.steers).toEqual(['waits']);
});

test('a runtime that can’t steer: the message queues with the reason, "Steer now" says the same, and it runs next', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('unsteerable-running');
  await until(() => v.started.length === 1, 'running started');
  const sent = await v.send('next');
  expect(await sent.json()).toMatchObject({
    status: 'accepted',
    queued: true,
    steer: { steered: false, reason: 'Fake runtime can’t take a message into a running turn' },
  });
  expect(await (await v.steer('next')).json()).toEqual({
    steered: false,
    reason: 'Fake runtime can’t take a message into a running turn',
  });
  // The running turn's live projection says so too, for the viewer's hint and button.
  expect(
    v.client.data('thread:main').some((f) => f.payload?.turn?.steer?.available === false),
  ).toBe(true);
  v.release('unsteerable-running');
  await v.terminal('unsteerable-running');
  await until(() => v.started.length === 2, 'queued turn runs next');
  v.release('next');
  expect(await v.terminal('next')).toMatchObject({ type: 'done', content: 'done:next' });
});

test('a running turn that hasn’t reached its runtime yet, or whose runtime refuses the steer, keeps the message queued', async () => {
  const v = heldViewer();
  await v.client.open('thread:main');
  await v.send('plain-running');
  await until(() => v.started.length === 1, 'running started');
  expect(await (await v.send('early')).json()).toMatchObject({
    queued: true,
    steer: { steered: false, reason: 'the running turn hasn’t reached its runtime yet' },
  });
  v.release('plain-running');
  await v.terminal('plain-running');
  await until(() => v.started.length === 2, 'early runs');
  v.release('early');
  await v.terminal('early');

  await v.send('steerable-second');
  await until(() => v.started.length === 3, 'second running');
  v.steerAnswer.next = 'ignored';
  expect(await (await v.send('refused')).json()).toMatchObject({
    queued: true,
    steer: { steered: false, reason: 'no owned in-flight turn' },
  });
  expect(v.viewer.localStore!.turn('refused')?.status).toBe('queued');
  v.release('steerable-second');
  await v.terminal('steerable-second');
  await until(() => v.started.length === 4, 'refused runs as its own turn');
  v.release('refused');
  expect((await v.terminal('refused')).type).toBe('done');
});

test('through the native provider: a send during a dispatched turn steers into its session', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-steer-'));
  const f = await liveWatchFixture(dir);
  try {
    const first = f.send('native-running');
    expect((await first.response).status).toBe(202);
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    const second = f.send('native-steer', true, { message: 'Also check the tests' });
    expect(await (await second.response).json()).toMatchObject({
      status: 'steered',
      steer: { steered: true, into: 'native-running', native: 'steered' },
    });
    expect(await second.done).toMatchObject({ type: 'steered', into: 'native-running' });
    expect(f.pushes).toEqual(['Also check the tests']);
    f.attempts[0].finish();
    expect(await first.done).toMatchObject({ type: 'done', content: 'FINAL_ONLY' });
    // One native turn: the steer opened none of its own.
    expect(f.attempts).toHaveLength(1);
    expect(f.viewer.localStore!.turn('native-steer')?.status).toBe('steered');
  } finally {
    await f.close();
  }
});

test('through the native provider: a transport that can’t steer queues the send, saying so', async () => {
  const dir = await mkdtemp(resolve('.foundry/qa/turn-steer-'));
  const f = await liveWatchFixture(dir, { push: 'none' });
  try {
    const first = f.send('native-running');
    await until(
      () => f.attempts.length === 1 && f.attempts[0].native.dispatch === 'attempted',
      'dispatched',
    );
    const second = f.send('native-queued');
    expect(await (await second.response).json()).toMatchObject({
      queued: true,
      steer: {
        steered: false,
        reason: 'Claude through the Agent SDK can’t take a message into a running turn',
      },
    });
    expect(f.pushes).toEqual([]);
    f.attempts[0].finish();
    await first.done;
    await until(() => f.attempts.length === 2, 'queued turn runs as its own');
    f.attempts[1].finish();
    expect(await second.done).toMatchObject({ type: 'done' });
  } finally {
    await f.close();
  }
});
