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
import { startViewer } from '../../src/viewer/server';
import { type ReleaseStep, releaseAll } from '../helpers/release-all';

const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

// The narrow-screen rule (design review 11-02): the centre never drops below 560 px. The left list
// folds to its strip; the right panel's shares always fit beside it from 1100 px, so it keeps its
// column. Picking Projects never folds the rail: its wider list takes only what the centre spares.
// Widening the window restores the layout you chose.
test('the centre keeps 560 px: the rail folds and the right panel keeps its column', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-narrow-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const viewer = await startViewer({
      port: 0,
      configDir: dir,
      localStore: null,
      harness: new Harness(new Thread('main', new ContextStack())),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      projectRegistry: new ProjectRegistry(),
    });
    cleanup.unshift(['viewer', () => viewer.server.stop(true)]);
    const origin = `http://127.0.0.1:${viewer.server.port}`;
    await fetch(`${origin}/api/setup/complete`, { method: 'POST' });
    const browser = await chromium.launch({ headless: true });
    cleanup.unshift(['browser', () => browser.close()]);
    const page = await (
      await browser.newContext({ viewport: { width: 1600, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    const centre = () =>
      page.locator('.panel-center').evaluate((el: Element) => el.getBoundingClientRect().width);
    const panels = page.locator('.panels');

    await page.goto(`${origin}/#thread=main&detail=1`);
    await page.locator('textarea.chat-input').waitFor();
    expect(await panels.getAttribute('class')).not.toContain('panels--left-folded');
    // 1150: the open rail and panel would leave the centre under 560, so the rail folds first.
    await page.setViewportSize({ width: 1150, height: 900 });
    await page.waitForFunction(() =>
      document.querySelector('.panels')?.classList.contains('panels--left-folded'),
    );
    // The columns animate: wait for them to settle.
    await page.waitForFunction(
      () => (document.querySelector('.panel-center')?.getBoundingClientRect().width ?? 0) >= 559,
    );
    expect(await centre()).toBeGreaterThanOrEqual(559);
    // Widened, the right panel steps to wide: a third of the window (its 440 px floor here) still
    // fits beside the folded rail, so it stays in its column (sides are shares of the window, 11-14).
    await page.locator('body').click({ position: { x: 600, y: 5 } });
    await page.keyboard.press('Alt+Shift+BracketRight');
    await page.waitForFunction(() =>
      getComputedStyle(document.querySelector('.panels')!).gridTemplateColumns.endsWith(' 440px'),
    );
    // The columns animate: wait for them to settle.
    await page.waitForFunction(
      () => (document.querySelector('.panel-center')?.getBoundingClientRect().width ?? 0) >= 559,
    );
    expect(await centre()).toBeGreaterThanOrEqual(559);
    // Back to a normal right panel at 1200: the rail opens again, and picking Projects (whose list is
    // wider) does not fold it; the list takes only what the centre can spare.
    await page.keyboard.press('Alt+BracketRight');
    await page.setViewportSize({ width: 1200, height: 900 });
    await page.waitForFunction(
      () => !document.querySelector('.panels')?.classList.contains('panels--left-folded'),
    );
    await page.goto(`${origin}/#thread=main&detail=1&rail=projects`);
    await page.locator('textarea.chat-input').waitFor();
    await page.waitForFunction(
      () => (document.querySelector('.panel-center')?.getBoundingClientRect().width ?? 0) >= 559,
    );
    expect(await panels.getAttribute('class')).not.toContain('panels--left-folded');
    await page.locator('.rail-toggle-btn.is-active').waitFor({ state: 'visible' });
    expect(await page.locator('.rail-toggle-btn.is-active').innerText()).toContain('Projects');
    // A wide window restores both.
    await page.setViewportSize({ width: 1700, height: 900 });
    await page.waitForFunction(() => {
      const c = document.querySelector('.panels')?.classList;
      return c && !c.contains('panels--left-folded');
    });
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 60_000);

test('compact navigation puts every view in one row and both panes return to chat', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-tabs-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const viewer = await startViewer({
      port: 0,
      configDir: dir,
      localStore: null,
      harness: new Harness(new Thread('main', new ContextStack())),
      eventStream: new EventStream(),
      interventions: new InterventionLog(),
      tokenTracker: new TokenTracker(),
      projectRegistry: new ProjectRegistry(),
    });
    cleanup.unshift(['viewer', () => viewer.server.stop(true)]);
    const origin = `http://127.0.0.1:${viewer.server.port}`;
    await fetch(`${origin}/api/setup/complete`, { method: 'POST' });
    const browser = await chromium.launch({ headless: true });
    cleanup.unshift(['browser', () => browser.close()]);
    const page = await (
      await browser.newContext({ viewport: { width: 900, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));

    await page.goto(`${origin}/#thread=main`);
    await page.locator('textarea.chat-input').waitFor();
    const nav = page.getByRole('navigation', { name: 'Main navigation' });
    const pane = (name: string) => nav.getByRole('button', { name, exact: true });
    const back = pane('Back to chat');
    for (const width of [1099, 887, 810]) {
      await page.setViewportSize({ width, height: 900 });
      await nav.locator('.page-nav a').last().waitFor();
      expect(
        await nav.evaluate((el: HTMLElement) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
      expect(
        await page.locator('.header').evaluate((el: HTMLElement) => el.offsetHeight),
      ).toBeLessThan(64);
    }
    await page.setViewportSize({ width: 887, height: 900 });
    for (const name of ['Browse', 'Panels']) {
      const button = pane(name);
      const shown = page.locator(`#${await button.getAttribute('aria-controls')}`);
      await button.press('Enter');
      await shown.waitFor();
      expect((await shown.boundingBox())?.width ?? 0).toBeGreaterThan(800);
      await back.press('Space');
      await page.locator('.panel-center textarea.chat-input').waitFor();
      // why: a press returns focus to the message box twice, the second time 60 ms later; a key pressed before that is lost.
      await page.evaluate(() => new Promise((settled) => setTimeout(settled, 100)));
    }
    await pane('Panels').click();
    await page.keyboard.press('Alt+BracketRight');
    await page.locator('.rp-content').waitFor();
    await nav.locator('.board-button').click();
    await page.locator('.board').waitFor();
    await nav.getByRole('button', { name: /^Threads/ }).click();
    await pane('Browse').click();
    await page.locator('.rail-toggle-btn.is-active').waitFor({ state: 'visible' });
    // Plan lives in the right panel (Aron 11-15): its key shows the panel's pane, 1 brings the thread back.
    await back.click();
    await page.locator('body').click({ position: { x: 450, y: 5 } });
    await page.keyboard.press('Alt+Digit2');
    await page.locator('.right-panel .plan').waitFor({ state: 'visible' });
    expect(await page.locator('.panels').getAttribute('data-compact-panel')).toBe('detail');
    await page.keyboard.press('Alt+Digit1');
    await page.locator('.panel-center textarea.chat-input').waitFor({ state: 'visible' });
    expect(await page.locator('.panels').getAttribute('data-compact-panel')).toBe('conversation');

    // At phone width neither picker may clip its options. Graph opens the centre from Panels.
    await page.setViewportSize({ width: 390, height: 680 });
    const menu = page.locator('.panel-menu:popover-open');
    const menuFits = () =>
      menu.evaluate((el: Element) => {
        const rect = el.getBoundingClientRect();
        return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
      });
    for (const width of [320, 333, 390]) {
      await page.setViewportSize({ width, height: 680 });
      await nav.locator('.view-menu').click();
      await menu.getByRole('link', { name: 'Analytics' }).waitFor();
      expect(await menuFits()).toBe(true);
      await page.keyboard.press('Tab');
      expect(await menu.locator(':focus').count()).toBe(1);
      expect(await menu.locator('.ws-seg > button, .page-nav a').count()).toBe(6);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
    }
    await pane('Browse').click();
    await page.locator('.rail-toggle-btn.is-active').click();
    await page.locator('.rail-toggle-btn[data-rail-id="projects"]').waitFor();
    expect(await menuFits()).toBe(true);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await pane('Panels').click();
    await page.locator('.rp-all').click();
    await page.locator('.rp-option[data-rtab-id="feedback"]').waitFor();
    expect(await menuFits()).toBe(true);
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    await page.locator('.rp-graph').click();
    await page.locator('.panel-center .graph-panel').waitFor();
    await pane('Panels').click();
    await pane('Back to graph').click();
    await page.locator('.graph-back').click();
    const composer = page.locator('.panel-center textarea.chat-input');
    await composer.waitFor({ state: 'attached' });
    expect(
      await composer.evaluate((el: Element) => el.getBoundingClientRect().width),
    ).toBeGreaterThan(0);
    await composer.fill('Back in chat');
    expect(await composer.inputValue()).toBe('Back in chat');
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 60_000);
