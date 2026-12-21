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
  Thread,
} from '@inixiative/foundry-core';
import { ConfigStore, starterConfig } from '../../src/viewer/config';
import { createViewer } from '../../src/viewer/server';
import { releaseAll } from '../helpers/release-all';

// Opt-in (FOUNDRY_QA_PLAYWRIGHT). Actual viewer, store and browser over a
// controlled HTTP server: history responses are held and released in chosen
// orders. Proves request ownership in the store; no model, no native work.
const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

async function fixture(name: string) {
  const output = resolve('.foundry/qa', `${name}-${new Date().toISOString().replaceAll(':', '-')}`);
  mkdirSync(output, { recursive: true });
  const setupCleanup: import('../helpers/release-all').ReleaseStep[] = [];
  try {
    const config = starterConfig('controlled', 'controlled');
    config.setupComplete = true;
    const layer = new ContextLayer({ id: 'conventions' });
    layer.set('Controlled current layer');
    const main = new Thread('a', new ContextStack([layer]));
    const configDir = join(output, 'state');
    const configStore = new ConfigStore(configDir);
    await configStore.save(config);
    const viewer = createViewer({
      harness: new Harness(main),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      configStore,
      configDir,
    });
    setupCleanup.push(
      [
        'threads',
        () => {
          for (const thread of viewer.directory.all()) thread.dispose();
        },
      ],
      ['store', () => viewer.localStore?.close()],
    );
    viewer.directory.restore([{ id: 'b', meta: { ...main.meta, description: 'Thread B' } }]);
    // Controlled responders: each returns a JSON body or a promise of one; holds are explicit.
    const history = new Map<string, () => Promise<unknown> | unknown>();
    const requests: Array<{ path: string; at: number }> = [];
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 60,
      async fetch(request, server) {
        const url = new URL(request.url);
        // The store reads the history index route first; /api/messages is its fallback.
        const historyThread =
          url.pathname.match(/^\/api\/threads\/([^/]+)\/history$/)?.[1] ??
          (url.pathname === '/api/messages' ? url.searchParams.get('threadId') : null);
        if (request.method === 'GET' && historyThread && history.has(historyThread)) {
          requests.push({ path: `${url.pathname}?threadId=${historyThread}`, at: Date.now() });
          const body = await history.get(historyThread)!();
          return body instanceof Response ? body : Response.json(body);
        }
        return viewer.fetch(request, server);
      },
      websocket: viewer.websocket,
    });
    const origin = `http://127.0.0.1:${server.port}`;
    setupCleanup.unshift(['server', () => server.stop(true)]);
    const browser = await chromium.launch({ headless: true });
    setupCleanup.unshift(['browser', () => browser.close()]);
    const errors: string[] = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(8_000);
    page.on('pageerror', (e: Error) => errors.push(e.message));
    // Per thread: history fetches issued whose body the caller has not finished applying.
    await page.addInitScript(() => {
      const pending: Record<string, number> = {};
      (window as unknown as { __historyPending: Record<string, number> }).__historyPending =
        pending;
      const fetchOriginal = window.fetch.bind(window);
      window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const thread =
          url.pathname.match(/^\/api\/threads\/([^/]+)\/history$/)?.[1] ??
          (url.pathname === '/api/messages' ? url.searchParams.get('threadId') : null);
        if (!thread) return fetchOriginal(input, init);
        pending[thread] = (pending[thread] ?? 0) + 1;
        // A macrotask runs after the caller's await continuation has applied the body.
        const done = () => {
          setTimeout(() => {
            pending[thread] -= 1;
          }, 0);
        };
        try {
          const response = await fetchOriginal(input, init);
          const json = response.json.bind(response);
          response.json = () => json().finally(done);
          return response;
        } catch (error) {
          done();
          throw error;
        }
      }) as typeof fetch;
    });
    const report: any = {
      passed: false,
      output,
      errors,
      checks: [] as unknown[],
      responses: [] as unknown[],
      scope: 'Actual viewer/store/browser with controlled ordered HTTP responses; no native work.',
    };
    page.on('response', async (response: any) => {
      const url = response.url();
      if (!/\/api\/messages\?|\/history\?/.test(url)) return;
      let messages: unknown;
      try {
        const body = await response.json();
        messages = body?.messages?.length ?? body?.status;
      } catch {}
      report.responses.push({
        url: url.replace(origin, ''),
        status: response.status(),
        messages,
        at: Date.now(),
      });
    });
    const store = {
      select: (threadId: string) =>
        page.evaluate((id: string) => {
          location.hash = `#thread=${id}`;
        }, threadId),
      active: () =>
        page.evaluate(async () => {
          const s = await import(`${location.origin}/ui/store.js`);
          return {
            active: s.activeThreadId.value,
            contents: s.messages.value.map((m: any) => m.content),
          };
        }),
      historyIdle: (threadId: string) =>
        page.waitForFunction(
          (id: string) =>
            !(window as unknown as { __historyPending?: Record<string, number> })
              .__historyPending?.[id],
          threadId,
        ),
      settle: () =>
        page.evaluate(
          () => new Promise<void>((r) => setTimeout(() => requestAnimationFrame(() => r()), 50)),
        ),
    };
    // Every held response is released before the server stops, so a failed
    // assertion reports its evidence instead of hanging on an in-flight handler.
    const gates = new Set<() => void>();
    const held = <T>(value: T | (() => T)) => {
      let release!: () => void;
      let markStarted!: () => void;
      const gateP = new Promise<void>((r) => {
        release = r;
      });
      const started = new Promise<void>((r) => {
        markStarted = r;
      });
      gates.add(release);
      const responder = async () => {
        markStarted();
        await gateP;
        return typeof value === 'function' ? (value as () => T)() : value;
      };
      return { responder, release, started };
    };
    const close = async () => {
      for (const release of gates) release();
      report.finalCaptureFailures = await releaseAll(
        [
          [
            'final inspection',
            async () => {
              report.finalPanel = await page.locator('.panel-right').innerText({ timeout: 2_000 });
            },
          ],
        ],
        3_000,
      );
      report.cleanupFailures = await releaseAll([
        ['browser', () => browser.close()],
        ['server', () => server.stop(true)],
        [
          'threads',
          () => {
            for (const t of viewer.directory.all()) t.dispose();
          },
        ],
        ['store', () => viewer.localStore?.close()],
      ]);
      report.requests = requests;
      writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2));
      if (report.cleanupFailures.length)
        throw new Error(`cleanup failures: ${report.cleanupFailures.join('; ')}`);
    };
    return {
      origin,
      page,
      viewer,
      history,
      requests,
      report,
      store,
      output,
      errors,
      held,
      close,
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

test('a late history response after a thread switch writes only into its own thread and preserves browser-only rows', async () => {
  const f = await fixture('history-order-thread-switch');
  try {
    const row = (
      threadId: string,
      turnId: string,
      actor: string,
      content: string,
      ts: number,
      extra: Record<string, unknown> = {},
    ) => ({
      id: `${threadId}-${turnId}-${actor}`,
      threadId,
      turnId,
      actor,
      kind: 'text',
      content,
      timestamp: ts,
      ...extra,
    });
    f.history.set('a', () => ({
      messages: [
        row('a', 'a1', 'user', 'A first', 1),
        row('a', 'a1', 'agent', 'A_REPLY_1', 2, { traceId: 'ta1' }),
      ],
    }));
    f.history.set('b', () => ({
      messages: [
        row('b', 'b1', 'user', 'B first', 1),
        row('b', 'b1', 'agent', 'B_REPLY_1', 2, { traceId: 'tb1' }),
      ],
    }));
    await f.page.goto(`${f.origin}/#thread=a`);
    await f.page.getByText('A_REPLY_1').waitFor();
    // Hold A's late reconcile (with new external work), switch to B, then release: only A's cache changes.
    const lateA = f.held({
      messages: [
        row('a', 'a1', 'user', 'A first', 1),
        row('a', 'a1', 'agent', 'A_REPLY_1', 2, { traceId: 'ta1' }),
        row('a', 'a2', 'user', 'A second', 10),
        row('a', 'a2', 'agent', 'A_REPLY_2_LATE', 11, { traceId: 'ta2' }),
      ],
    });
    f.history.set('a', lateA.responder);
    await f.page.evaluate(async () => {
      const s = await import(`${location.origin}/ui/store.js`);
      s.requestReconcile('a', 0);
    });
    await lateA.started;
    await f.store.select('b');
    await f.page.getByText('B_REPLY_1').waitFor();
    lateA.release();
    await f.store.historyIdle('a');
    const activeB = await f.store.active();
    expect(activeB.active).toBe('b');
    expect(activeB.contents).toEqual(['B first', 'B_REPLY_1']);
    expect(activeB.contents).not.toContain('A_REPLY_2_LATE');
    await f.store.select('a');
    await f.page.getByText('A_REPLY_2_LATE').waitFor();
    expect((await f.store.active()).contents).toEqual([
      'A first',
      'A_REPLY_1',
      'A second',
      'A_REPLY_2_LATE',
    ]);
    expect(await f.page.locator('.chat-agent:not(.chat-thinking)').count()).toBe(2);
    f.report.checks.push({ case: 'late-history-own-thread-only', passed: true });
    // Older history response resolving after a newer one does not regress the cache.
    const olderA = f.held({
      messages: [
        row('a', 'a1', 'user', 'A first', 1),
        row('a', 'a1', 'agent', 'A_REPLY_1', 2, { traceId: 'ta1' }),
      ],
    });
    f.history.set('a', olderA.responder);
    await f.page.evaluate(async () => {
      const s = await import(`${location.origin}/ui/store.js`);
      s.requestReconcile('a', 0);
    });
    await olderA.started;
    f.history.set('a', () => ({
      messages: [
        row('a', 'a1', 'user', 'A first', 1),
        row('a', 'a1', 'agent', 'A_REPLY_1', 2, { traceId: 'ta1' }),
        row('a', 'a2', 'user', 'A second', 10),
        row('a', 'a2', 'agent', 'A_REPLY_2_LATE', 11, { traceId: 'ta2' }),
        row('a', 'a3', 'user', 'A third', 20),
        row('a', 'a3', 'agent', 'A_REPLY_3', 21, { traceId: 'ta3' }),
      ],
    }));
    await f.page.evaluate(async () => {
      const s = await import(`${location.origin}/ui/store.js`);
      s.requestReconcile('a', 0);
    });
    await f.page.getByText('A_REPLY_3').waitFor();
    olderA.release();
    await f.store.historyIdle('a');
    expect((await f.store.active()).contents).toContain('A_REPLY_3');
    expect(await f.page.locator('.chat-agent:not(.chat-thinking)').count()).toBe(3);
    f.report.checks.push({ case: 'older-history-response-dropped', passed: true });
    await f.page.screenshot({ path: join(f.output, 'history-order.png'), fullPage: true });
    expect(f.errors).toEqual([]);
    f.report.passed = true;
  } finally {
    await f.close();
  }
}, 90_000);
