import '../helpers/isolate-archive';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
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
import { type ReleaseStep, releaseAll } from '../helpers/release-all';

const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

test('saved tab placement survives hidden controls, shortcuts and restore, while safe UI ignores it', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-cross-pane-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const projects = new ProjectRegistry();
    const project = projects.register({
      id: 'shop',
      label: 'acme-shop',
      path: join(dir, 'shop'),
      tags: [],
      runtime: 'claude-code',
    });
    const thread = new Thread('shop-1', new ContextStack(), {
      description: 'Checkout redesign',
      projectId: 'shop',
    });
    thread.meta.plan = {
      outcomes: [
        { text: 'Plan renders in Left Rail', status: 'done' },
        { text: 'Status renders in Right Panel', status: 'todo' },
      ],
      pains: [],
      strategy: [{ text: 'Let users arrange panels on either side' }],
      reasons: [],
      technical: [],
      updatedAt: Date.now(),
    };
    project.addThread(thread);

    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    config.projects.shop = { id: 'shop', path: join(dir, 'shop'), label: 'acme-shop' };
    config.ui = { panelPlacement: { plan: 'left', status: 'right' } };
    await configStore.save(config);

    const viewer = createViewer({
      harness: new Harness(new Thread('main', new ContextStack(), { description: 'Global' })),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      configStore,
      configDir: dir,
      projectRegistry: projects,
      localStore: null,
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: viewer.fetch,
      websocket: viewer.websocket,
    });
    cleanup.unshift(['server', () => server.stop(true)]);
    const origin = `http://127.0.0.1:${server.port}`;

    const browser = await chromium.launch({ headless: true });
    cleanup.unshift(['browser', () => browser.close()]);
    const page = await (
      await browser.newContext({ viewport: { width: 1500, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));

    // Saved choices still apply while the configuration controls are hidden.
    await page.goto(`${origin}/settings/appearance`);
    await page.locator('h1.settings-title', { hasText: 'Appearance' }).waitFor();
    expect(await page.locator('[data-move-tab]:visible, [data-reset-tab]:visible').count()).toBe(0);

    await page.goto(`${origin}/#thread=shop-1&detail=1`);
    await page.locator('textarea.chat-input').waitFor();
    const railMenu = page.locator('.rail-toggle-btn.is-active');
    const allPanels = page.locator('.rp-all');
    await railMenu.click();
    await page.locator('.rail-toggle-btn[data-rail-id="plan"]').waitFor();
    expect(await page.locator('.rail-toggle-btn[data-rail-id="status"]').count()).toBe(0);

    // Clicking Plan in Left Rail renders the thread's plan cleanly.
    await page.locator('.rail-toggle-btn[data-rail-id="plan"]').click();
    await page.locator('.nav-rail .plan', { hasText: 'Plan renders in Left Rail' }).waitFor();
    await page.locator('.nav-rail .rp-title', { hasText: 'Plan' }).waitFor();

    // Pressing Alt+2 (Plan's hotkey) activates Plan in Left Rail even after switching tabs or folding the rail.
    await railMenu.click();
    await page.locator('.rail-toggle-btn[data-rail-id="attention"]').click();
    await page.locator('.rail-toggle-btn.is-active[data-rail-id="attention"]').waitFor();
    await page.locator('.chat-input').focus();
    await page.keyboard.press('Alt+Digit2');
    await page.locator('.rail-toggle-btn.is-active[data-rail-id="plan"]').waitFor();
    await page.locator('.nav-rail .plan', { hasText: 'Plan renders in Left Rail' }).waitFor();

    // Folding Left Rail to strip and pressing Alt+2 reopens Left Rail directly on Plan.
    await page.keyboard.press('Alt+BracketLeft');
    await page.locator('.panels--proj-closed').waitFor();
    await page.keyboard.press('Alt+Digit2');
    await page.locator('.rail-toggle-btn.is-active[data-rail-id="plan"]').waitFor();
    await page.locator('.nav-rail .plan', { hasText: 'Plan renders in Left Rail' }).waitFor();

    // Step Left Rail with Alt+Comma / Alt+Period cycles into moved Plan tab.
    await page.keyboard.press('Alt+Period');
    await page.locator('.rail-toggle-btn.is-active[data-rail-id="attention"]').waitFor();
    await page.keyboard.press('Alt+Comma');
    await page.locator('.rail-toggle-btn.is-active[data-rail-id="plan"]').waitFor();

    // Status moved to Right Panel renders in the full list and stays pinned while active.
    await allPanels.click();
    await page.locator('.rp-option[data-rtab-id="status"]').waitFor();
    expect(
      await page.locator('.rp-option[data-rtab-id="plan"],.rp-tab[data-rtab-id="plan"]').count(),
    ).toBe(0);
    await page.locator('.rp-option[data-rtab-id="status"]').click();
    await page.locator('.rp-tab.is-active[data-rtab-id="status"]').waitFor();
    await page.locator('.right-panel .rp-title', { hasText: 'Status' }).waitFor();
    await page
      .locator('.right-panel .rp-info', { hasText: 'This machine, daemon health, and resources' })
      .waitFor();
    await page.locator('.right-panel .machine-status').waitFor();

    await page.locator('body').click({ position: { x: 800, y: 300 } });
    await page.keyboard.press('Alt+BracketRight');
    const stripStatus = page.locator(
      '.right-panel--collapsed .rp-strip-tab[data-rtab-id="status"]',
    );
    await stripStatus.waitFor();
    await stripStatus.locator('svg.tab-icon').waitFor();
    await stripStatus.click();
    await page.locator('.right-panel .machine-status').waitFor();

    // With no thread open (empty thread list snapshot), moved Plan in Left Rail shows a clean
    // empty-state prompt instead of crashing, while moved Status in Right Panel remains usable.
    const noThreadPage = await (
      await browser.newContext({ viewport: { width: 1500, height: 900 } })
    ).newPage();
    noThreadPage.setDefaultTimeout(15_000);
    noThreadPage.on('pageerror', (e: Error) => errors.push(e.message));
    await noThreadPage.routeWebSocket(
      /\/ws/,
      (ws: {
        connectToServer: () => { onMessage: (fn: (msg: string | Buffer) => void) => void };
        send: (msg: string | Buffer) => void;
      }) => {
        const upstream = ws.connectToServer();
        upstream.onMessage((msg) => {
          if (typeof msg === 'string') {
            try {
              const frame = JSON.parse(msg) as {
                type?: string;
                stream?: string;
                action?: string;
                payload?: { threads?: unknown[] };
              };
              if (
                frame.type === 'data' &&
                typeof frame.stream === 'string' &&
                frame.stream.startsWith('threads') &&
                frame.action === 'snapshot' &&
                frame.payload
              ) {
                frame.payload.threads = [];
                ws.send(JSON.stringify(frame));
                return;
              }
            } catch {
              // Pass through non-JSON frames untouched.
            }
          }
          ws.send(msg);
        });
      },
    );
    await noThreadPage.goto(`${origin}/#rail=plan&rtab=status&detail=1`);
    await noThreadPage
      .locator('.nav-rail .rail-empty', { hasText: 'Select a thread to view Plan' })
      .waitFor();
    await noThreadPage.locator('.right-panel .machine-status').waitFor();
    await noThreadPage.close();

    // The palette offers neither move command. The active panel remains intact.
    await page.locator('.rp-tab[data-rtab-id="context"]').click();
    await page.locator('.right-panel .rp-title', { hasText: 'Context' }).waitFor();
    await page.keyboard.press('Alt+KeyK');
    await page.waitForFunction(() => document.activeElement?.classList.contains('command-input'));
    await page.locator('.command-input').fill('Move active');
    await page.locator('.command-empty').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('.rp-tab.is-active[data-rtab-id="context"]').waitFor();

    // Safe UI ignores panelPlacement. Check both menus, including tabs beyond the shortcuts.
    await page.goto(`${origin}/?safe-ui=1#thread=shop-1&detail=1`);
    await page.locator('textarea.chat-input').waitFor();
    await page.locator('.rp-tab[data-rtab-id="plan"]').waitFor();
    await railMenu.click();
    await page.locator('.rail-toggle-btn[data-rail-id="status"]').waitFor();
    expect(await page.locator('.rail-toggle-btn[data-rail-id="plan"]').count()).toBe(0);
    await page.keyboard.press('Escape');
    await allPanels.click();
    await page.locator('.rp-option[data-rtab-id="plan"]').waitFor();
    expect(await page.locator('.rp-option[data-rtab-id="status"]').count()).toBe(0);

    expect(errors).toEqual([]);
  } finally {
    expect(await releaseAll(cleanup)).toEqual([]);
  }
}, 120_000);

test('Projects moved to Right Panel filters threads per selected scope while threads:all streams and stays expanded when Left Rail folds', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-cross-pane-projects-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const projects = new ProjectRegistry();
    const shop = projects.register({
      id: 'shop',
      label: 'acme-shop',
      path: join(dir, 'shop'),
      tags: [],
      runtime: 'claude-code',
    });
    shop.addThread(
      new Thread('shop-1', new ContextStack(), {
        description: 'Checkout redesign',
        projectId: 'shop',
      }),
    );
    const billing = projects.register({
      id: 'billing',
      label: 'acme-billing',
      path: join(dir, 'billing'),
      tags: [],
      runtime: 'claude-code',
    });
    billing.addThread(
      new Thread('bill-1', new ContextStack(), {
        description: 'Invoice webhooks',
        projectId: 'billing',
      }),
    );

    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    config.projects.shop = { id: 'shop', path: join(dir, 'shop'), label: 'acme-shop' };
    config.projects.billing = { id: 'billing', path: join(dir, 'billing'), label: 'acme-billing' };
    config.ui = { panelPlacement: { projects: 'right' } };
    await configStore.save(config);

    const viewer = createViewer({
      harness: new Harness(
        new Thread('main', new ContextStack(), { description: 'Global scratch' }),
      ),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      configStore,
      configDir: dir,
      projectRegistry: projects,
      localStore: null,
    });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: viewer.fetch,
      websocket: viewer.websocket,
    });
    cleanup.unshift(['server', () => server.stop(true)]);
    const origin = `http://127.0.0.1:${server.port}`;

    const browser = await chromium.launch({ headless: true });
    cleanup.unshift(['browser', () => browser.close()]);
    const page = await (
      await browser.newContext({ viewport: { width: 1500, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));

    // Open with Left Rail on Attention (cross-project) and Right Panel on moved Projects tab.
    await page.goto(`${origin}/#thread=shop-1&detail=1&rtab=projects`);
    await page.locator('.right-panel .proj-sidebar').waitFor();
    await page.locator('.right-panel .nav-projects').waitFor();
    const rightThreads = page.locator('.right-panel .thread-list .tree-node');

    const composer = page.locator('textarea.chat-input');
    const destination = page.locator('.composer-destination');
    await composer.fill('/aside Keep this in Checkout redesign');
    expect(await destination.getAttribute('data-destination')).toBe('aside');
    // Selecting acme-shop filters Right Panel ThreadList to only shop's threads.
    await page.locator('.right-panel .nav-projects').getByText('acme-shop').click();
    await rightThreads.filter({ hasText: 'Checkout redesign' }).waitFor();
    expect(await rightThreads.filter({ hasText: 'Invoice webhooks' }).count()).toBe(0);
    expect(await rightThreads.filter({ hasText: 'Global scratch' }).count()).toBe(0);

    // Selecting acme-billing filters Right Panel ThreadList to only billing's threads (not overwritten by shop-1).
    await page.locator('.right-panel .nav-projects').getByText('acme-billing').click();
    await rightThreads.filter({ hasText: 'Invoice webhooks' }).waitFor();
    expect(await rightThreads.filter({ hasText: 'Checkout redesign' }).count()).toBe(0);
    expect(await rightThreads.filter({ hasText: 'Global scratch' }).count()).toBe(0);

    // Browsing a second project leaves the original conversation and draft untouched.
    expect(await page.locator('.context-bar-title').innerText()).toBe('Checkout redesign');
    expect(await composer.inputValue()).toBe('Keep this in Checkout redesign');
    expect(new URL(page.url()).hash).toContain('thread=shop-1');
    await page.locator('.right-panel .rail-new-thread--block').click();
    const picker = page.locator('.new-thread-modal');
    await picker.locator('[data-run="start"]', { hasText: 'Start in acme-billing' }).waitFor();
    expect(await picker.locator('[data-run="where"]').inputValue()).toBe('billing');
    await picker.getByRole('button', { name: /Cancel/ }).click();
    expect(await composer.inputValue()).toBe('Keep this in Checkout redesign');

    // Choosing a thread commits the switch. Drafts stay with the thread that owns them.
    await rightThreads.filter({ hasText: 'Invoice webhooks' }).click();
    await page.locator('.context-bar-title', { hasText: 'Invoice webhooks' }).waitFor();
    await page.waitForFunction(
      () => location.hash.includes('thread=bill-1') && location.hash.includes('project=billing'),
    );
    expect(await composer.inputValue()).toBe('');
    expect(await destination.getAttribute('data-destination')).toBe('thread');
    await composer.fill('A separate billing draft');
    await page.locator('.right-panel .nav-projects').getByText('acme-shop').click();
    await rightThreads.filter({ hasText: 'Checkout redesign' }).click();
    await page.locator('.context-bar-title', { hasText: 'Checkout redesign' }).waitFor();
    expect(await composer.inputValue()).toBe('Keep this in Checkout redesign');
    expect(await destination.getAttribute('data-destination')).toBe('aside');
    await page.reload();
    await page.locator('.context-bar-title', { hasText: 'Checkout redesign' }).waitFor();
    expect(await composer.inputValue()).toBe('Keep this in Checkout redesign');
    expect(await destination.getAttribute('data-destination')).toBe('aside');

    // Selecting Global filters Right Panel ThreadList to only global threads.
    await page.locator('.right-panel .nav-projects').getByText('Global').click();
    await rightThreads.filter({ hasText: 'Global scratch' }).waitFor();
    expect(await rightThreads.filter({ hasText: 'Checkout redesign' }).count()).toBe(0);
    expect(await rightThreads.filter({ hasText: 'Invoice webhooks' }).count()).toBe(0);

    // Folding Left Rail must NOT collapse Projects rendered inside the open Right Panel!
    await page.locator('body').click({ position: { x: 800, y: 300 } });
    await page.keyboard.press('Alt+BracketLeft');
    await page.locator('.panels--proj-closed').waitFor();
    await page.locator('.right-panel .proj-sidebar').waitFor({ state: 'visible' });
    await page.locator('.right-panel .nav-projects').waitFor({ state: 'visible' });
    await page.locator('.right-panel .thread-list').waitFor({ state: 'visible' });
    expect(await page.locator('.right-panel .collapsed-strip').count()).toBe(0);

    expect(errors).toEqual([]);
  } finally {
    expect(await releaseAll(cleanup)).toEqual([]);
  }
}, 120_000);
