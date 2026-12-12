import '../helpers/isolate-archive';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ContextStack,
  EventStream,
  Harness,
  InterventionLog,
  Thread,
  TokenTracker,
} from '@inixiative/foundry-core';
import { ProjectRegistry } from '../../src/agents/project';
import { ConfigStore, defaultAgents, starterConfig } from '../../src/viewer/config';
import { createViewer } from '../../src/viewer/server';
import { liveWatchFixture, until } from '../helpers/live-watch-fixture';
import { type ReleaseStep, releaseAll } from '../helpers/release-all';

const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

test('the left column is navigation: pinned scopes, a scrolling project list, and the selected scope’s threads', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-workspace-layout-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const projects = new ProjectRegistry();
    const main = new Thread('main', new ContextStack(), { description: 'Global work' });
    for (let i = 0; i < 30; i++) {
      const project = projects.register({
        id: `p${i}`,
        path: join(dir, `p${i}`),
        label: i === 0 ? 'Checkout service' : `Project ${i}`,
        tags: [],
        runtime: 'claude-code',
      });
      if (i === 0)
        for (const name of ['Fix the cart total', 'Refund webhook'])
          project.addThread(
            new Thread(`t-${name.length}`, new ContextStack(), {
              description: name,
              projectId: 'p0',
            }),
          );
    }
    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    await configStore.save(config);
    const viewer = createViewer({
      harness: new Harness(main),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      configStore,
      configDir: dir,
      projectRegistry: projects,
    });
    cleanup.unshift(['store', () => viewer.localStore?.close()]);
    // A Forge Master thread: listed under its scope, never under Global.
    viewer.directory.add(
      new Thread('forge-1', new ContextStack(), {
        description: 'Tune the chorus',
        role: 'scope:forge',
      }),
    );
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: viewer.fetch,
      websocket: viewer.websocket,
    });
    cleanup.unshift(['server', () => server.stop(true)]);
    const browser = await chromium.launch({ headless: true });
    cleanup.unshift(['browser', () => browser.close()]);
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.port}/#project=p0`);

    const column = page.locator('.panel-projects');
    // The pinned scopes open the Projects list, above a divider and the projects; threads come below.
    const pinned = column.locator('.proj-list .nav-pinned .proj-item');
    expect(await pinned.allInnerTexts()).toEqual([
      expect.stringContaining('Global'),
      expect.stringContaining('Forge Master'),
      expect.stringContaining('Feedback'),
    ]);
    const threads = column.locator('.nav-threads .tree-label');
    await threads.first().waitFor();
    expect((await threads.allInnerTexts()).sort()).toEqual([
      'Fix the cart total',
      'Refund webhook',
    ]);
    const order = await page.evaluate(() =>
      [
        '.proj-list .nav-pinned',
        '.proj-list .proj-list-divider',
        '.proj-list > .proj-item:not(.proj-global)',
      ].map((sel) => document.querySelector(sel)!.getBoundingClientRect().top),
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The threads sit beside the projects, not below them (Aron, 11-14).
    const beside = await page.evaluate(() => {
      const projects = document.querySelector('.nav-projects')!.getBoundingClientRect();
      const threads = document.querySelector('.nav-threads')!.getBoundingClientRect();
      return { sameTop: threads.top === projects.top, right: threads.left >= projects.right - 1 };
    });
    expect(beside).toEqual({ sameTop: true, right: true });

    // The project list scrolls on its own; the threads half stays in view beside it.
    const scroll = await page.evaluate(() => {
      const list = document.querySelector('.proj-list')!;
      const threadsHalf = document.querySelector('.nav-threads')!.getBoundingClientRect();
      return {
        scrolls: list.scrollHeight > list.clientHeight,
        threadsVisible: threadsHalf.top < innerHeight && threadsHalf.height > 100,
      };
    });
    expect(scroll).toEqual({ scrolls: true, threadsVisible: true });
    // Threads get ~60% of the column's width, projects ~40%.
    const split = await page.evaluate(() => {
      const width = (sel: string) => document.querySelector(sel)!.getBoundingClientRect().width;
      return width('.nav-threads') / (width('.nav-threads') + width('.nav-projects'));
    });
    expect(split).toBeGreaterThan(0.55);
    expect(split).toBeLessThan(0.65);
    expect(await column.locator('.proj-sidebar-count').innerText()).toBe('30');

    // Collapsing the project list keeps its count and the pinned scopes, and hands the space to the threads.
    await column.getByRole('button', { name: 'Projects 30', exact: true }).click();
    expect(await column.locator('.proj-list > .proj-item:not(.proj-global)').count()).toBe(0);
    expect(await column.locator('.proj-list .nav-pinned .proj-item').count()).toBe(3);
    expect(await column.locator('.proj-sidebar-count').innerText()).toBe('30');
    await column.getByRole('button', { name: 'Projects 30', exact: true }).click();

    // No runtime panels in the column: they live in Settings.
    expect(
      await column.locator('.layer-item, .agent-item, .live-event-row, .sidebar-mid').count(),
    ).toBe(0);
    expect(await column.innerText()).not.toMatch(/LAYERS|AGENTS|ACTIVITY/);
    expect(await page.locator('.panel-left').count()).toBe(0);

    // The top bar's middle holds the Board, centred; it no longer repeats the selected scope, which
    // the rail's selected row and the thread header already show.
    expect(await page.locator('.header-scope').count()).toBe(0);
    expect(await column.locator('.proj-item.proj-active .proj-item-label').innerText()).toBe(
      'Checkout service',
    );
    const centered = await page.evaluate(() => {
      const header = document.querySelector('.header')!.getBoundingClientRect();
      // The centre group (Board · Watchtower) is centred as one, as in the mockup.
      const parts = [...document.querySelectorAll('.header-center > *')].map((el) =>
        el.getBoundingClientRect(),
      );
      const left = Math.min(...parts.map((r) => r.left));
      const right = Math.max(...parts.map((r) => r.right));
      return Math.abs((left + right) / 2 - (header.left + header.width / 2));
    });
    expect(centered).toBeLessThan(2);

    // Forge Master is a scope of threads (Aron 11-14): its threads show in the threads half.
    await pinned.filter({ hasText: 'Forge Master' }).click();
    await column.locator('.nav-threads .tree-label', { hasText: 'Tune the chorus' }).waitFor();
    expect(await column.locator('.nav-threads .tree-label').allInnerTexts()).toEqual([
      'Tune the chorus',
    ]);
    expect(await pinned.filter({ hasText: 'Forge Master' }).getAttribute('class')).toContain(
      'proj-active',
    );

    // Feedback shows its inbox in the centre, beside the scope's threads.
    await pinned.filter({ hasText: 'Feedback' }).click();
    await page.locator('.feedback-scope .feedback-scope-inbox').waitFor();
    // The Board is chosen on purpose, so it shows over the Feedback scope, and closes back to it.
    await page.locator('.board-button').click();
    await page.locator('.board').waitFor();
    expect(await page.locator('.feedback-scope').count()).toBe(0);
    await page.locator('.board-button').click();
    await page.locator('.feedback-scope .feedback-scope-inbox').waitFor();

    // Global lists the unscoped threads, even when the page first opened in a project.
    await pinned.filter({ hasText: 'Global' }).click();
    await column.locator('.nav-threads .tree-label', { hasText: 'Global work' }).waitFor();
    expect(await column.locator('.nav-threads .tree-label').allInnerTexts()).not.toContain(
      'Tune the chorus',
    );
    expect(await pinned.filter({ hasText: 'Global' }).getAttribute('class')).toContain(
      'proj-active',
    );

    // Layers, Agents and Activity are Settings sections now.
    for (const section of ['Layers', 'Agents', 'Activity']) {
      await page.goto(`http://127.0.0.1:${server.port}/settings/${section.toLowerCase()}`);
      await page.locator('h1.settings-title', { hasText: section }).waitFor();
    }
    expect(errors).toEqual([]);
  } finally {
    expect(await releaseAll(cleanup)).toEqual([]);
  }
}, 60_000);

test('a new thread is selected and takes the first send; one status line while it runs; the answer shows once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'foundry-workspace-turn-'));
  const f = await liveWatchFixture(dir);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: f.viewer.fetch,
    websocket: f.viewer.websocket,
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await (
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.port}/#project=P`);
    const threads = page.locator('.nav-threads .tree-node');
    await threads.filter({ hasText: 'Watched work' }).waitFor();
    const before = await threads.count();

    // Project actions sit above Feedback and open the New thread picker for this project.
    const listRows: string[] = await page
      .locator('.thread-list > *')
      .evaluateAll((els: Element[]) => els.map((el) => el.className));
    expect(listRows).toContain('scope-actions');
    expect(listRows.indexOf('scope-actions')).toBeLessThan(
      listRows.findIndex((c) => c.includes('feedback-strip')),
    );
    // Starting it creates the thread and selects it: an unnamed thread reads "New thread · HH:MM", its id in the tooltip.
    await page.locator('.thread-list .rail-new-thread--block').click();
    await page.locator('.new-thread-modal [data-run="start"]:not([disabled])').click();
    const selected = page.locator('.nav-threads .tree-node.selected .tree-label');
    await selected.filter({ hasText: /^New thread · \d{1,2}:\d{2}/ }).waitFor();
    expect(await selected.getAttribute('class')).toContain('tree-label--unnamed');
    const created = (await selected.getAttribute('title'))!;
    expect(created).not.toBe(f.thread.id);
    expect(new URL(page.url()).hash).toContain(`thread=${encodeURIComponent(created)}`);
    expect(await page.locator('.context-bar-title').innerText()).toMatch(/^New thread · /);

    // The first send goes to that thread; no second thread appears.
    const sent = page.waitForRequest((r: any) => r.url().endsWith('/api/messages/send'));
    await page.locator('.chat-input').fill('Run the tests');
    await page.locator('.chat-send-btn').click();
    expect(JSON.parse((await sent).postData()!).threadId).toBe(created);
    await until(() => f.attempts.length === 1, 'turn dispatched');
    // Started from Projects, the first send takes the rail back to Attention (`afterProjectStart`);
    // the thread you have open stays listed there while it works.
    await page.locator('.rail-toggle-btn.is-active', { hasText: 'Attention' }).waitFor();
    await page.locator('.active-rail .tree-node.selected').waitFor();
    await page.locator('.rail-toggle-btn.is-active').click();
    await page.locator('.rail-toggle-btn[data-rail-id="projects"]').click();
    expect(await threads.count()).toBe(before + 1);

    // One status line for the actual stage; no separate "Processing" bubble.
    const agent = page.locator('.chat-agent').last();
    await agent.locator('.live-work-status', { hasText: 'Waiting for the model…' }).waitFor();
    expect(await page.locator('.live-work-status').count()).toBe(1);
    expect(await page.locator('.chat-thinking').count()).toBe(0);
    expect(await page.getByText(/Queued|Processing|native detail/).count()).toBe(0);

    const attempt = f.attempts[0];
    attempt.emit({ kind: 'text', itemId: 'narration', text: 'Running the suite first.' });
    attempt.emit({ kind: 'tool_use', callId: 'c1', toolName: 'Bash' });
    attempt.emit({ kind: 'tool_result', callId: 'c1' });
    attempt.emit({ kind: 'text', itemId: 'answer', text: 'All tests pass.' });
    await agent.locator('.live-work-status', { hasText: /^Running/ }).waitFor();
    expect(await agent.locator('.live-work-progress small').first().innerText()).toBe(
      'Live output',
    );
    expect(await agent.innerText()).not.toContain('phase unavailable');

    // Completed: the answer shows once, as the message; the work folds into a closed log.
    attempt.finish(false, 'All tests pass.');
    const log = agent.locator('details.live-work-log');
    await log.waitFor();
    expect(await log.getAttribute('open')).toBeNull();
    expect(await log.locator('summary').innerText()).toBe('Work log · Bash ×1');
    expect(await agent.locator('.chat-msg-content').innerText()).toBe('All tests pass.');
    const text = await agent.innerText();
    expect(text.split('All tests pass.').length - 1).toBe(1);
    expect(text).not.toMatch(/Observed native|RPC|Cleanup is separate|Completed/);
    await log.locator('summary').click();
    expect(await log.locator('.live-work-progress').allInnerTexts()).toEqual([
      'Live output\nRunning the suite first.',
    ]);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
    server.stop(true);
    await f.close();
  }
}, 60_000);
