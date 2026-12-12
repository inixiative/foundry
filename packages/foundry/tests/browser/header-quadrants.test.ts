import '../helpers/isolate-archive';
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ActionQueue,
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

test('the thread header keeps project, branch and status visible and reveals details on demand', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-header-'));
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
    project.addThread(
      new Thread('shop-1', new ContextStack(), {
        description: 'Checkout errors since 2:02',
        projectId: 'shop',
        branch: 'fix/checkout-retry',
      }),
    );
    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    await configStore.save(config);
    const viewer = createViewer({
      harness: new Harness(new Thread('main', new ContextStack(), { description: 'Global' })),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      configStore,
      configDir: dir,
      projectRegistry: projects,
      actionQueue: new ActionQueue(),
    });
    cleanup.unshift(['store', () => viewer.localStore?.close()]);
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
      await browser.newContext({ viewport: { width: 1280, height: 800 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.route('**/api/threads/shop-1/launch', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          threadId: 'shop-1',
          provider: 'claude-code',
          model: 'claude-opus-5-5',
          effort: 'high',
          permissionMode: null,
          options: { models: [], efforts: [] },
        }),
      }),
    );
    await page.goto(`http://127.0.0.1:${server.port}/#thread=shop-1`);
    const band = page.locator('.thread-band--pills');
    await band.locator('.context-bar-title', { hasText: 'Checkout errors since 2:02' }).waitFor();
    const toggle = band.locator('.band-toggle');
    expect(await toggle.getAttribute('aria-expanded')).toBe('false');
    expect(await toggle.locator('svg').getAttribute('data-toward')).toBe('down');
    expect(await band.locator('.band-status').isVisible()).toBe(true);
    expect(await band.locator('.band-shared').count()).toBe(0);
    expect(await band.locator('.band-runs').isVisible()).toBe(false);
    const compactHeight = (await band.boundingBox()).height;
    const where = await band.locator('.band-where .band-pill').allInnerTexts();
    expect(where[0]).toBe('acme-shop');
    expect(where).toContain('fix/checkout-retry');
    await toggle.click();
    expect(await toggle.getAttribute('aria-expanded')).toBe('true');
    expect(await toggle.locator('svg').getAttribute('data-toward')).toBe('up');
    expect((await band.boundingBox()).height).toBeGreaterThan(compactHeight);
    const bottom = band.locator('.band-who');
    expect(await band.locator('.band-status').count()).toBe(1);
    // Agents: the thread's agents, the host first; people: you first.
    await bottom.locator('.band-count').nth(1).hover();
    const agentsPop = bottom.locator('.band-count').nth(1).locator('.band-popover');
    expect(await agentsPop.innerText()).toMatch(/AGENTS · 1[\s\S]*Opus 5\.5[\s\S]*host/);
    await bottom.locator('.band-count').first().hover();
    expect(
      await bottom.locator('.band-count').first().locator('.band-popover').innerText(),
    ).toMatch(/PEOPLE · 1[\s\S]*You[\s\S]*acting as[\s\S]*trusted[\s\S]*Untrusted: everyone else/);
    // Either pill opens the right panel on Participants.
    await bottom.locator('.band-count').first().press('Enter');
    await page.locator('.rp-tab.is-active', { hasText: 'Participants' }).waitFor();
    const runs = band.locator('.band-runs .band-pills');
    await runs.locator('.band-pill', { hasText: 'high' }).first().waitFor();
    expect(await runs.innerText()).toMatch(/Opus 5\.5.*high/);
    // Nothing spills out of the band at 1280.
    const spill = await band.evaluate((el: Element) => el.scrollWidth - el.clientWidth);
    expect(spill).toBeLessThanOrEqual(1);
    await toggle.click();
    expect(await toggle.getAttribute('aria-expanded')).toBe('false');
    expect((await band.boundingBox()).height).toBe(compactHeight);
    expect(await band.locator('.band-status').isVisible()).toBe(true);
    expect(await page.locator('.rp-tab.is-active[data-rtab-id="participants"]').isVisible()).toBe(
      true,
    );
    expect(errors).toEqual([]);
  } finally {
    const failures = await releaseAll(cleanup);
    expect(failures).toEqual([]);
  }
}, 120_000);

test('expanded details follow the summary in three labeled rows, with no clipped controls', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-header-rows-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  const name =
    'Checkout errors since 2:02 when the retry limit and the payment provider disagree about refunds';
  try {
    const projects = new ProjectRegistry();
    const project = projects.register({
      id: 'shop',
      label: 'acme-shop-storefront',
      path: join(dir, 'shop'),
      tags: ['acme'],
      runtime: 'claude-code',
    });
    project.addThread(
      new Thread('shop-1', new ContextStack(), {
        description: name,
        projectId: 'shop',
        branch: 'fix/checkout-retry-limit-and-refund-reconciliation',
      }),
    );
    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    config.projects.shop = {
      id: 'shop',
      path: join(dir, 'shop'),
      label: 'acme-shop-storefront',
      tags: ['acme'],
    };
    await configStore.save(config);
    const viewer = createViewer({
      harness: new Harness(new Thread('main', new ContextStack(), { description: 'Global' })),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      configStore,
      configDir: dir,
      projectRegistry: projects,
      actionQueue: new ActionQueue(),
    });
    cleanup.unshift(['store', () => viewer.localStore?.close()]);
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
      await browser.newContext({ viewport: { width: 1920, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    await page.route('**/api/threads/shop-1/launch', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          threadId: 'shop-1',
          provider: 'claude-code',
          model: 'claude-opus-5-5',
          effort: 'high',
          permissionMode: null,
          options: { models: [], efforts: [] },
        }),
      }),
    );
    await page.goto(`http://127.0.0.1:${server.port}/#thread=shop-1`);
    await page.locator('.band-toggle').click();
    const grid = page.locator('.thread-band--pills .band-grid');
    await grid.locator('.band-run', { hasText: 'high' }).waitFor();
    const title = grid.locator('.context-bar-title');
    // With no Kingdom owner yet, the project's organisation tag sits beside it.
    await grid.locator('.band-org', { hasText: 'acme' }).waitFor();
    expect(await title.getAttribute('title')).toContain(name);
    expect(await grid.locator('.band-label').allInnerTexts()).toEqual([
      'Workspace',
      'Participants',
      'Run',
    ]);
    for (const width of [1920, 1680, 1440, 1280, 1100, 1024, 887, 390, 333]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      const shape = await grid.evaluate((el: Element) => {
        const box = el.getBoundingClientRect();
        const zoom = Number(getComputedStyle(document.querySelector('.app') as Element).zoom) || 1;
        const band = el.closest('.thread-band') as HTMLElement;
        const pills = [...el.querySelectorAll('.band-pills > .band-pill')].filter(
          (p) => (p as HTMLElement).offsetParent,
        );
        const rect = (selector: string) => {
          const element = el.querySelector(selector);
          if (!element) throw new Error(`Missing header element ${selector}`);
          return element.getBoundingClientRect();
        };
        const heading = rect('.band-heading');
        const summary = rect('.band-summary');
        const workspace = rect('.band-workspace');
        const who = rect('.band-who');
        const runs = rect('.band-runs');
        // A pill that shows sits wholly inside its group's visible box.
        const clipped = [...el.querySelectorAll('.band-pills')].flatMap((scroller) => {
          const r = scroller.getBoundingClientRect();
          return [...scroller.children]
            .filter((p) => !p.classList.contains('is-cut') && (p as HTMLElement).offsetParent)
            .filter((p) => {
              const q = p.getBoundingClientRect();
              return q.left < r.left - 1 || q.right > r.right + 1;
            })
            .map((p) => (p as HTMLElement).innerText);
        });
        return {
          height: Math.round(box.height / zoom),
          spill: band.scrollWidth - band.clientWidth,
          lowest: Math.max(...pills.map((p) => p.getBoundingClientRect().bottom - box.top)) / zoom,
          clipped,
          separateRows:
            heading.bottom <= summary.top &&
            summary.bottom <= workspace.top &&
            workspace.bottom <= who.top &&
            who.bottom <= runs.top,
          runText: (el.querySelector('.band-run') as HTMLElement).innerText,
        };
      });
      expect(shape.height).toBeLessThanOrEqual(width < 480 ? 370 : 280);
      expect(shape.spill).toBeLessThanOrEqual(1);
      expect(shape.lowest).toBeLessThanOrEqual(shape.height + 1);
      expect(shape.clipped).toEqual([]);
      expect(shape.separateRows).toBe(true);
      expect(shape.runText).toContain('Opus 5.5');
    }
    await page.setViewportSize({ width: 480, height: 900 });
    const branch = grid.locator('.context-bar-chip--branch > span');
    expect(await branch.innerText()).toBe('fix/checkout-retry-limit-and-refund-reconciliation');
    expect(await branch.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1)).toBe(
      true,
    );
    await grid.locator('.band-toggle').click();
    expect(
      await branch.evaluate(
        (el: HTMLElement) => el.clientWidth > 40 && el.scrollWidth > el.clientWidth,
      ),
    ).toBe(true);
    await grid.locator('.band-toggle').press('Enter');
    expect(await branch.evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1)).toBe(
      true,
    );
    expect(errors).toEqual([]);
  } finally {
    const failures = await releaseAll(cleanup);
    expect(failures).toEqual([]);
  }
}, 120_000);
