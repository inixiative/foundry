import '../helpers/isolate-archive';
import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import {
  ContextLayer,
  ContextStack,
  EventStream,
  Harness,
  InterventionLog,
  type LLMMessage,
  type NativeEvidence,
  Thread,
} from '@inixiative/foundry-core';
import { buildAgents, ThreadFactory } from '../../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../../src/agents/thread-runtime';
import { ConfigStore, starterConfig } from '../../src/viewer/config';
import { createViewer } from '../../src/viewer/server';
import { releaseAll } from '../helpers/release-all';

// Opt-in browser evidence (FOUNDRY_QA_PLAYWRIGHT). Production runtime, viewer,
// HTTP, SQLite and WebSocket with a controlled executor: proves an open observer
// sees externally admitted work. Not native latency, model or retention evidence.
const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

async function fixture(name: string, withNative = false) {
  const output = resolve('.foundry/qa', `${name}-${new Date().toISOString().replaceAll(':', '-')}`);
  mkdirSync(output, { recursive: true });
  const setupCleanup: import('../helpers/release-all').ReleaseStep[] = [];
  try {
    const config = starterConfig('controlled', 'controlled');
    config.setupComplete = true;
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
    config.layers = {
      conventions: {
        id: 'conventions',
        prompt: 'Configured domain instructions',
        sourceIds: [],
        staleness: 0,
        enabled: true,
      },
    };
    const layer = new ContextLayer({ id: 'conventions', prompt: 'Configured domain instructions' });
    layer.set('Configured domain knowledge');
    const stack = new ContextStack([layer]);
    const events = new EventStream();
    const inputs: LLMMessage[][] = [];
    let native: NativeEvidence | undefined;
    const manager = new ThreadRuntimeManager({
      config,
      log() {},
      warn() {},
      eventStream: events,
    });
    const factory = new ThreadFactory({
      stack,
      runtime: manager,
      agents: buildAgents(config, stack, {
        provider: {
          id: 'controlled',
          nativeOwnership: withNative ? 'required-prewrite' : undefined,
          async complete(messages, opts) {
            inputs.push(structuredClone(messages));
            if (withNative && opts?.nativeObservation) {
              native = {
                schema: 1,
                owner: opts.nativeObservation.owner,
                admissionId: `controlled-${inputs.length}`,
                nativeOutcome: 'unknown',
                localOutcome: 'pending',
                dispatch: 'not-dispatched',
              };
              await opts.nativeObservation.register(native);
              native = { ...native, dispatch: 'attempted', localOutcome: 'resolved' };
              await opts.nativeObservation.observe(native);
            }
            return {
              model: 'controlled',
              content: `OBSERVED_WORK_${inputs.length}`,
              ...(native ? { native } : {}),
            };
          },
        },
      }),
    });
    const thread = factory.create('main');
    setupCleanup.push(['runtime', () => manager.disposeAll()]);
    const harness = new Harness(thread);
    harness.setDefaultExecutor('worker');
    const configDir = join(output, 'state');
    const configStore = new ConfigStore(configDir);
    await configStore.save(config);
    const viewer = createViewer({
      harness,
      eventStream: events,
      interventions: new InterventionLog(),
      configStore,
      configDir,
      threadFactory: factory,
    });
    setupCleanup.unshift(['store', () => viewer.localStore?.close()]);
    viewer.directory.restore([
      { id: 'side', meta: { ...thread.meta, description: 'Side thread' } },
    ]);
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: viewer.fetch,
      websocket: viewer.websocket,
    });
    const origin = `http://127.0.0.1:${server.port}`;
    setupCleanup.unshift(['server', () => server.stop(true)]);
    const send = async (threadId: string, id: string) => {
      const response = await fetch(`${origin}/api/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId, id, message: `External work ${id}` }),
      });
      const body = await response.text();
      if (response.status !== 200)
        throw new Error(
          `POST /api/messages ${threadId}/${id} returned ${response.status}: ${body.slice(0, 600)}`,
        );
      return JSON.parse(body);
    };
    const browser = await chromium.launch({ headless: true });
    setupCleanup.unshift(['browser', () => browser.close()]);
    const report: any = {
      passed: false,
      output,
      checks: [],
      errors: [] as string[],
      scope:
        'Production HTTP/SQLite/WebSocket viewer with a controlled executor; not native evidence.',
    };
    const page = async (width = 1440) => {
      const p = await browser.newPage({ viewport: { width, height: 900 } });
      p.setDefaultTimeout(8_000);
      p.on('pageerror', (e: Error) => report.errors.push(`pageerror: ${e.message}`));
      p.on('console', (m: any) => {
        if (
          m.type() === 'error' &&
          /store\.js|conversation-state|inspector-data|detail-drawer|SyntaxError|ReferenceError|TypeError/.test(
            m.text(),
          )
        )
          report.errors.push(`console: ${m.text()}`);
      });
      return p;
    };
    const close = async () => {
      const failures = await releaseAll([
        ['browser', () => browser.close()],
        ['server', () => server.stop(true)],
        ['runtime', () => manager.disposeAll()],
        ['store', () => viewer.localStore?.close()],
      ]);
      report.cleanupFailures = failures;
      writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
      if (failures.length) throw new Error(`cleanup failures: ${failures.join('; ')}`);
    };
    return {
      origin,
      send,
      page,
      viewer,
      inputs,
      report,
      output,
      close,
      appendTerminal() {
        if (!native) throw Error('No controlled admission');
        viewer.localStore!.appendNative(thread, {
          ...native,
          nativeOutcome: 'completed',
          terminal: { type: 'controlled_terminal' },
        });
        events.push({
          kind: 'journal',
          threadId: thread.id,
          turnId: native.owner!.messageId!,
          timestamp: Date.now(),
        });
      },
    };
  } catch (error) {
    const cleanupFailures = await releaseAll(setupCleanup);
    writeFileSync(
      join(output, 'report.json'),
      JSON.stringify(
        { passed: false, phase: 'partial-setup', error: String(error), cleanupFailures },
        null,
        2,
      ),
    );
    throw error;
  }
}

const agentCount = (p: any, text: string) =>
  p.locator('.chat-agent').filter({ hasText: text }).count();

test('an open native inspector receives late journal terminal without changing historical delivery or sending again', async () => {
  const f = await fixture('observer-native-terminal', true);
  try {
    const observer = await f.page();
    await observer.goto(`${f.origin}/#thread=main`);
    await observer.locator('.header .status-dot.on').waitFor();
    await f.send('main', 'native-history');
    const message = observer.locator('.chat-agent').filter({ hasText: 'OBSERVED_WORK_1' });
    await message.locator('.chat-trace-btn').click();
    await observer.locator('.native-journal-evidence').filter({ hasText: 'unknown' }).waitFor();
    const before = JSON.stringify(f.viewer.localStore!.traceForTurn('native-history'));
    f.appendTerminal();
    await observer.locator('.native-journal-evidence').filter({ hasText: 'completed' }).waitFor();
    expect(JSON.stringify(f.viewer.localStore!.traceForTurn('native-history'))).toBe(before);
    expect(f.inputs).toHaveLength(1);
    expect(f.report.errors).toEqual([]);
    f.report.passed = true;
  } finally {
    await f.close();
  }
}, 30_000);

test('pre-dispatch failure on an inactive thread is fetched on return and visible without re-execution', async () => {
  const f = await fixture('observer-inactive-predispatch');
  try {
    const empty = new Thread('no-executor', new ContextStack());
    f.viewer.directory.add(empty);
    const page = await f.page();
    let ownedRefresh = 0;
    page.on('request', (request: any) => {
      const url = new URL(request.url());
      if (
        url.pathname === '/api/threads/no-executor/history' ||
        (url.pathname === '/api/messages' && url.searchParams.get('threadId') === 'no-executor')
      )
        ownedRefresh++;
    });
    const historyLoaded = page.waitForResponse(
      (response: any) => new URL(response.url()).pathname === '/api/threads/no-executor/history',
    );
    await page.goto(`${f.origin}/#thread=no-executor`);
    await page.locator('.header .status-dot.on').waitFor();
    await historyLoaded;
    await page.evaluate(() => {
      location.hash = '#thread=main';
    });
    await page.locator('.chat-input').waitFor();
    ownedRefresh = 0;
    const response = await fetch(`${f.origin}/api/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'before-provider',
        threadId: 'no-executor',
        message: 'Controlled refusal',
      }),
    });
    expect(response.status).toBe(500);
    // Its stream is closed while inactive: nothing is fetched for it until the operator returns.
    await Bun.sleep(600);
    expect(ownedRefresh).toBe(0);
    await page.evaluate(() => {
      location.hash = '#thread=no-executor';
    });
    for (let n = 0; n < 60 && ownedRefresh === 0; n++) await Bun.sleep(50);
    expect(ownedRefresh).toBeGreaterThan(0);
    await page.locator('.chat-agent').waitFor();
    expect(f.inputs).toHaveLength(0);
    expect(f.viewer.localStore!.messages('no-executor')).toHaveLength(2);
    f.report.passed = true;
  } finally {
    await f.close();
  }
}, 30000);

test('an open observer sees externally admitted work without reload, without duplicates, across active and inactive threads', async () => {
  const f = await fixture('observer-live');
  try {
    const observer = await f.page();
    await observer.goto(`${f.origin}/#thread=main`);
    await observer.locator('.header .status-dot.on').waitFor();
    await observer.locator('.chat-input').waitFor();
    // Externally admitted work appears in the open tab without reload.
    await f.send('main', 'external-one');
    await observer
      .locator('.chat-agent')
      .filter({ hasText: 'OBSERVED_WORK_1' })
      .waitFor({ timeout: 4_000 });
    f.report.checks.push({ case: 'external-work-live', passed: true });
    // Own submission then another external one: exactly one row per turn, one provider call per submission.
    await observer.locator('.chat-input').fill('Own submitted work');
    await observer.locator('.chat-input').press('Enter');
    await observer
      .locator('.chat-agent')
      .filter({ hasText: 'OBSERVED_WORK_2' })
      .waitFor()
      .catch(async (error: Error) => {
        // On a miss, say what the tab shows and what the server ran, so a CI failure is readable.
        const store = f.viewer.localStore!;
        const turns = store
          .recentTurnIds('main', 10)
          .map((id) => store.turn(id))
          .map((t) => `${t?.id}:${t?.status}${t?.error ? `(${t.error})` : ''}`);
        const shown = await observer.locator('.chat-user, .chat-agent').allInnerTexts();
        const page = await observer.evaluate(async () => {
          const store = await import(`${location.origin}/ui/store.js`);
          return {
            hash: location.hash,
            active: store.activeThreadId?.value,
            body: document.body.innerText.replace(/\s+/g, ' ').slice(0, 900),
          };
        });
        throw Error(
          `${error.message}\nprovider calls: ${f.inputs.length}\nturns: ${turns.join(', ')}\nshown: ${JSON.stringify(shown).slice(0, 1500)}\npage: ${JSON.stringify(page)}\npage errors: ${f.report.errors.join(' | ')}`,
        );
      });
    await observer.waitForFunction(
      async () => (await import(`${location.origin}/ui/store.js`)).inflight.value === 0,
    );
    await f.send('main', 'external-two');
    await observer
      .locator('.chat-agent')
      .filter({ hasText: 'OBSERVED_WORK_3' })
      .waitFor({ timeout: 4_000 });
    await observer.waitForTimeout(700); // one debounced reconcile window after the last event
    expect(await observer.locator('.chat-agent:not(.chat-thinking)').count()).toBe(3);
    expect(await observer.locator('.chat-user').count()).toBe(3);
    expect(await agentCount(observer, 'OBSERVED_WORK_2')).toBe(1);
    expect(f.inputs).toHaveLength(3);
    f.report.checks.push({ case: 'no-duplicate-rows-or-submissions', passed: true });
    // Inactive thread: cache the side thread, return to main, admit work on side, switch back.
    await observer.evaluate(() => {
      location.hash = '#thread=side';
    });
    await observer.locator('.conv-empty').waitFor();
    await observer.evaluate(() => {
      location.hash = '#thread=main';
    });
    await observer.locator('.chat-agent').filter({ hasText: 'OBSERVED_WORK_3' }).waitFor();
    await f.send('side', 'external-side');
    await observer.waitForTimeout(700);
    expect(await agentCount(observer, 'OBSERVED_WORK_4')).toBe(0); // never cross-written into main
    await observer.evaluate(() => {
      location.hash = '#thread=side';
    });
    await observer
      .locator('.chat-agent')
      .filter({ hasText: 'OBSERVED_WORK_4' })
      .waitFor({ timeout: 4_000 });
    expect(await observer.locator('.chat-agent:not(.chat-thinking)').count()).toBe(1);
    // Late fetch after a quick double switch lands in the right cache only.
    await observer.evaluate(() => {
      location.hash = '#thread=main';
    });
    await observer.evaluate(() => {
      location.hash = '#thread=side';
    });
    await observer.waitForTimeout(700);
    expect(await agentCount(observer, 'OBSERVED_WORK_3')).toBe(0);
    expect(await agentCount(observer, 'OBSERVED_WORK_4')).toBe(1);
    await observer.evaluate(() => {
      location.hash = '#thread=main';
    });
    await observer.waitForTimeout(700);
    expect(await observer.locator('.chat-agent:not(.chat-thinking)').count()).toBe(3);
    f.report.checks.push({ case: 'inactive-thread-and-late-switch', passed: true });
    await observer.screenshot({ path: join(f.output, 'observer.png'), fullPage: true });
    expect(f.report.errors).toEqual([]);
    f.report.passed = true;
  } finally {
    await f.close();
  }
}, 90_000);

test('a reply on the thread you have open stays in it while its seen mark is still on the way', async () => {
  const f = await fixture('observer-seen-race');
  try {
    const observer = await f.page();
    // Hold the seen mark: the tab's own copy of the list still calls the open thread a new arrival.
    let held = 0;
    await observer.route('**/api/threads/main/seen', () => {
      held++;
    });
    await observer.goto(`${f.origin}/#thread=main`);
    await observer.locator('.header .status-dot.on').waitFor();
    await observer.locator('.chat-input').waitFor();
    await f.send('main', 'external-one');
    await observer.locator('.chat-agent').filter({ hasText: 'OBSERVED_WORK_1' }).waitFor();
    for (let n = 0; n < 60 && held === 0; n++) await Bun.sleep(50);
    expect(held).toBeGreaterThan(0);
    // A save on the server pushes the thread's list entry, with the server's older seenAt, before the
    // reply: the tab must still know its person has read this completion.
    const renamed = await fetch(`${f.origin}/api/threads/main`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed while read' }),
    });
    expect(renamed.status).toBe(200);
    await observer.locator('.context-bar-title', { hasText: 'Renamed while read' }).waitFor();
    f.report.checks.push({ case: 'list-pushed-before-reply', passed: true });
    await observer.locator('.chat-input').fill('Own submitted work');
    await observer.locator('.chat-input').press('Enter');
    await observer.locator('.chat-agent').filter({ hasText: 'OBSERVED_WORK_2' }).waitFor();
    await observer.waitForFunction(
      async () => (await import(`${location.origin}/ui/store.js`)).inflight.value === 0,
    );
    await observer.waitForTimeout(300);
    // Still the conversation, not the project page a dealt-with Attention thread leaves to.
    // The message sent from outside comes with the thread's next history refresh.
    await observer.locator('.chat-user').nth(1).waitFor();
    expect(await observer.locator('.chat-agent:not(.chat-thinking)').count()).toBe(2);
    expect(await observer.locator('.chat-user').count()).toBe(2);
    expect(f.report.errors).toEqual([]);
    f.report.passed = true;
  } finally {
    await f.close();
  }
}, 60_000);
