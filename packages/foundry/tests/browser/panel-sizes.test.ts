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
import { until } from '../helpers/live-watch-fixture';
import { type ReleaseStep, releaseAll } from '../helpers/release-all';

// Panel sizes step: [ { for the left (hidden · strip · normal · wide), ] } for the right (hidden ·
// icons · normal · wide). A hidden side keeps a 0-width column with a restore tab; a strip
// keeps restore and any compact panel shortcuts. A separate collapse control folds an open side.
const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

test('mirrored chevrons resize both panels, collapse keeps the strip, and keyboard steps reach hidden and restore', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-sizes-'));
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
    const columns = (): Promise<string[]> =>
      page
        .locator('.panels')
        .evaluate((el: Element) => getComputedStyle(el).gridTemplateColumns.split(' '));
    const waitForWidth = (side: 'left' | 'right', px: number) =>
      until(
        async () => (await columns()).at(side === 'left' ? 0 : -1) === `${px}px`,
        `${side} panel reaches ${px}px`,
      );

    await page.goto(`${origin}/#thread=main&detail=1`);
    await page.locator('textarea.chat-input').waitFor();
    // Running folds to one line when nothing is live (sized to its content, 11-02).
    await page.locator('.running.is-folded').waitFor();
    await page.locator('body').click({ position: { x: 800, y: 5 } });

    // One plain chevron per panel. It points in the direction its inner edge moves.
    const control = (name: string) => page.getByRole('button', { name, exact: true });
    const toward = (name: string) => control(name).locator('svg').getAttribute('data-toward');
    for (const side of ['left', 'right']) {
      const controls = page.locator(`.size-controls--${side}`);
      expect(await controls.locator('.size-btn').count()).toBe(1);
      expect(await controls.locator('.size-btn svg > *').count()).toBe(1);
      expect(await controls.locator('.size-collapse').count()).toBe(1);
    }
    await waitForWidth('left', 288);
    await waitForWidth('right', 400);
    expect(await toward('Widen the left list')).toBe('right');
    expect(await toward('Widen the right panel')).toBe('left');
    await control('Widen the left list').click();
    await page.waitForFunction(() => location.hash.includes('lsize=wide'));
    await waitForWidth('left', 448);
    expect(await toward('Narrow the left list')).toBe('left');
    await control('Narrow the left list').click();
    await page.waitForFunction(() => !location.hash.includes('lsize=wide'));

    await waitForWidth('left', 288);
    await control('Widen the right panel').click();
    await waitForWidth('right', 528);
    expect(await toward('Narrow the right panel')).toBe('right');
    await control('Narrow the right panel').click();
    await waitForWidth('right', 400);

    // Left: normal → strip → hidden; the column stays, at 0, and the centre doesn't move left of it.
    await page.keyboard.press('Alt+BracketLeft');
    await waitForWidth('left', 32);
    expect(await control('Collapse the left list').count()).toBe(0);
    expect(await toward('Show the left list')).toBe('right');
    await page.keyboard.press('Alt+BracketLeft');
    await waitForWidth('left', 0);
    expect(await columns()).toHaveLength(3);
    const tab = page.getByRole('button', { name: 'Show the left list' });
    await tab.click();
    await waitForWidth('left', 32);

    // Up to wide: no "larger" left at the limit. Each open step is a share of the window: at 1600
    // the wide left list is 28% (448 px).
    await page.keyboard.press('Alt+Shift+BracketLeft');
    await page.keyboard.press('Alt+Shift+BracketLeft');
    await waitForWidth('left', 448);
    expect(await control('Widen the left list').count()).toBe(0);
    await control('Collapse the left list').click();
    await waitForWidth('left', 32);
    await control('Show the left list').click();
    await control('Widen the left list').waitFor();

    // Right: hidden gets its own restore tab on the right edge.
    await control('Collapse the right panel').click();
    expect(await toward('Show the right panel')).toBe('left');
    await page.keyboard.press('Alt+BracketRight');
    await waitForWidth('right', 0);
    await page.getByRole('button', { name: 'Show the right panel' }).click();
    await waitForWidth('right', 44);
    // The icon strip keeps the frequent panels in sight. All panels still lists every tab.
    const stripTabs = page.locator('.rp-strip-tab');
    expect(await stripTabs.count()).toBe(3);
    expect(await stripTabs.locator('svg.tab-icon').count()).toBe(3);
    await page.locator('.rp-all').click();
    const work = page.locator('.rp-option[data-rtab-id="work"]');
    await work.waitFor();
    expect(await page.locator('.rp-option').count()).toBe(10);
    await work.click();
    await page.locator('.right-panel .work').waitFor();
    await work.waitFor({ state: 'hidden' });

    // The unpinned active tab is reachable. Pinning keeps it after leaving and reloading.
    const workTab = page.locator('.rp-tab[data-rtab-id="work"]');
    expect(await workTab.getAttribute('aria-pressed')).toBe('true');
    await page.locator('.rp-tab[data-rtab-id="context"]').click();
    await workTab.waitFor({ state: 'detached' });
    await page.locator('.rp-all').click();
    await control('Pin Work').click();
    await control('Unpin Work').waitFor();
    await page.keyboard.press('Escape');
    await workTab.waitFor();
    await page.reload();
    await page.locator('.right-panel .rp-reference').waitFor();
    expect(await workTab.getAttribute('aria-pressed')).toBe('false');
    await page.locator('.rp-all').click();
    await control('Unpin Work').click();
    await page.keyboard.press('Escape');
    await workTab.waitFor({ state: 'detached' });
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 120_000);
