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

// Analytics as designed in concept-v4 (design review 11-02): the capacity band first, per
// subscription login (5-hour and 7-day windows, the Status view's record), tokens over a chosen range,
// and "Coming soon" where Foundry records nothing yet.
const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

test('Analytics leads with each login’s windows and charts tokens over the chosen range', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-analytics-'));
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
      await browser.newContext({
        viewport: { width: 1440, height: 900 },
        timezoneId: 'America/Santiago',
        locale: 'en-US',
      })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    const json = (body: unknown) => ({
      contentType: 'application/json',
      body: JSON.stringify(body),
    });
    const resetsAt = new Date(Date.now() + 72 * 60_000).toISOString();
    await page.route('**/api/providers/accounts*', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill(
        json([{ provider: 'claude-code', source: 'login', detail: 'inixiative', ready: true }]),
      ),
    );
    await page.route('**/api/providers/limits', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill(
        json({
          limits: [
            {
              provider: 'claude-code',
              state: 'probed',
              snapshot: {
                plan: 'Claude Max',
                windows: [
                  { id: 'five_hour', windowMinutes: 300, usedPercent: 52, resetsAt },
                  { id: 'seven_day', windowMinutes: 10_080, usedPercent: 34 },
                ],
              },
            },
          ],
        }),
      ),
    );
    let dataState: 'ready' | 'unavailable' | 'empty' = 'ready';
    let asked = '';
    await page.route(
      '**/api/analytics/timeseries*',
      (route: { request: () => { url: () => string }; fulfill: (r: object) => unknown }) => {
        asked = route.request().url();
        if (dataState === 'unavailable')
          return route.fulfill({ status: 503, ...json({ error: 'Offline' }) });
        if (dataState === 'empty') return route.fulfill(json([]));
        const hourly = asked.includes('period=hourly');
        route.fulfill(
          json([
            {
              bucket: hourly ? '2026-12-11T00:00' : '2026-12-10',
              input: 600,
              output: 400,
              cost: 0,
              calls: 3,
            },
            {
              bucket: hourly ? '2026-12-11T01:00' : '2026-12-11',
              input: 1200,
              output: 800,
              cost: 0,
              calls: 5,
            },
          ]),
        );
      },
    );

    await page.goto(`${origin}/analytics`);
    const capacity = page.getByRole('region', { name: 'Capacity' });
    const row = capacity.locator('.an-cap-row', { hasText: 'inixiative' });
    await row.waitFor();
    expect(await row.innerText()).toContain('Claude Max');
    await row.locator('.an-meter', { hasText: '52%' }).waitFor();
    await row.locator('.an-meter', { hasText: '34%' }).waitFor();
    await row.locator('.an-cap-reset', { hasText: /resets in 1 h/ }).waitFor();
    // The date range belongs to token usage. Subscription windows and lifetime totals stay independent.
    await capacity.locator('.an-heading', { hasText: '52%' }).waitFor();
    await page.locator('.an-tokens .an-usage', { hasText: '3.0K' }).waitFor();
    await page.locator('.an-tokens .an-range').waitFor();
    const recorded = await page.locator('.an-recorded').innerText();
    const first = page.locator('.an-col').first();
    expect(await first.innerText()).toContain('Dec 10');
    await first.press('Enter');
    expect(await page.locator('.an-readout').innerText()).toContain('1,000 tokens · 3 calls');
    expect(await page.locator('.an-chart .an-col').count()).toBe(2);
    expect(asked).toContain('period=daily');
    // The series is fetched in an effect after the heading paints: wait for the request itself.
    const hourly = page.waitForRequest(/\/api\/analytics\/timeseries\?period=hourly/);
    await page.getByRole('group', { name: 'Range' }).getByRole('button', { name: 'Today' }).click();
    await page.waitForFunction(() =>
      document.querySelector('.an-tokens h3')?.textContent?.includes('Today'),
    );
    // Check the request that was awaited, not the shared `asked` (a later daily refetch can overwrite it).
    expect((await hourly).url()).toContain('period=hourly');
    await page.locator('.an-col small', { hasText: '12 AM' }).waitFor();
    expect(await page.locator('.an-recorded').innerText()).toBe(recorded);
    dataState = 'unavailable';
    await page.getByRole('button', { name: '30 days' }).click();
    await page.getByText('Token usage is unavailable.').waitFor();
    expect(await page.locator('.an-chart').count()).toBe(0);
    dataState = 'empty';
    await page.getByRole('button', { name: '7 days' }).click();
    await page.getByText('No calls recorded in this range.').waitFor();
    // Proposed metrics live on the Wardens tab, apart from measured totals.
    expect(await page.locator('.an-tiles .coming-soon').count()).toBe(0);
    await page.locator('.analytics-tab', { hasText: 'Wardens' }).click();
    await page
      .locator('.an-tile', { hasText: 'Warden overhead' })
      .locator('.coming-soon')
      .waitFor();
    await page.locator('.an-box', { hasText: 'Layer 1 and Layer 2' }).waitFor();
    // A failed pool read is different from a confirmed empty login list.
    await page.route('**/api/providers/accounts*', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill(json([])),
    );
    await page.route('**/api/providers/pools*', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill({ status: 503, ...json({ error: 'Offline' }) }),
    );
    await page.getByRole('button', { name: 'Overview' }).click();
    await capacity.getByText('Subscription usage is unavailable.').waitFor();
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 60_000);
