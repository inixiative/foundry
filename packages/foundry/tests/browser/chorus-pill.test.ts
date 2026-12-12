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
import type { ProjectHostState } from '../../src/providers/project-warden-hosts';
import { ConfigStore, defaultAgents, starterConfig } from '../../src/viewer/config';
import { createViewer } from '../../src/viewer/server';
import { projectHostActivity } from '../../src/viewer/system-activity';
import { type ReleaseStep, releaseAll } from '../helpers/release-all';

const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

const host = (patch: Partial<ProjectHostState>): ProjectHostState => ({
  status: 'serving',
  expected: 4,
  held: 4,
  failures: 0,
  resets: {},
  generation: 1,
  ...patch,
});

// Aron, 2026-11-28: "They should be above the thread and graph area, next to the participants… a
// status check for reloading, for connected, for not connected… have them emit events". The pill
// reads the host activity pushed over /ws on every state change; no poll.
test('the thread header shows the chorus status in the Run row, live from host events', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-chorus-pill-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const projects = new ProjectRegistry();
    projects
      .register({
        id: 'shop',
        label: 'acme-shop',
        path: join(dir, 'shop'),
        tags: [],
        runtime: 'claude-code',
      })
      .addThread(
        new Thread('shop-1', new ContextStack(), {
          description: 'Checkout errors',
          projectId: 'shop',
        }),
      );
    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    await configStore.save(config);
    const eventStream = new EventStream();
    const viewer = createViewer({
      harness: new Harness(new Thread('main', new ContextStack(), { description: 'Global' })),
      eventStream,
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
      await browser.newContext({ viewport: { width: 1440, height: 800 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    // The chorus route's answer for a project whose chorus is on in dev mode, served by a dev Chorus.
    await page.route('**/api/projects/shop/chorus', (route: { fulfill: (r: object) => unknown }) =>
      route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          chorus: { on: true, remote: 'http://127.0.0.1:4650' },
          dev: { on: true },
        }),
      }),
    );
    const push = (state: ProjectHostState) =>
      eventStream.pushActivity(projectHostActivity('shop', 'acme-shop', state));

    push(host({ status: 'starting', reason: 'start', held: 0 }));
    await page.goto(`http://127.0.0.1:${server.port}/#thread=shop-1`);
    await page.locator('.band-toggle').click();
    const pill = page.locator('.band-runs .band-chorus');
    await pill.filter({ hasText: 'Loading' }).waitFor();
    expect(await pill.innerText()).toContain('Chorus');
    expect(await pill.locator('.band-chorus-count').textContent()).toBe('0/4');
    expect(await pill.locator('.chorus-dev-badge').textContent()).toBe('dev');

    // Aron, 2026-11-29: "As long as at least one is reloaded, it should be that": one held Warden is Ready.
    push(host({ status: 'starting', reason: 'start', held: 1 }));
    await pill.locator('.band-chorus-count', { hasText: '1/4' }).waitFor();
    expect(await pill.getAttribute('data-chorus')).toBe('ready');
    await pill.hover();
    expect(await pill.locator('.band-popover').innerText()).toMatch(
      /Layer 1[\s\S]*1\/4 · 3 reloading/,
    );

    push(host({}));
    push(host({ lane: 'claude-sonnet-5-5 at low' }));
    await pill.locator('.band-chorus-count', { hasText: '8/8' }).waitFor();
    const pop = await pill.locator('.band-popover').innerText();
    expect(pop).toMatch(
      /CHORUS · READY · 8\/8 WARDENS[\s\S]*Layer 1[\s\S]*4\/4[\s\S]*4 Wardens are ready[\s\S]*Layer 2 · claude-sonnet-5-5 at low[\s\S]*4\/4/,
    );
    expect(pop).not.toContain('reloading');
    expect(pop).toMatch(/Served by[\s\S]*http:\/\/127\.0\.0\.1:4650/);
    expect(pop).toMatch(/Dev mode[\s\S]*no Kingdom/);
    // The controls wrap in a narrow row. Hover content stays within the header.
    const squeeze = await page.addStyleTag({
      content: '.band-runs .band-pills { max-width: 220px; }',
    });
    await pill.hover();
    const shown = await pill.evaluate((pillEl: HTMLElement) => {
      const popover = pillEl.querySelector('.band-popover') as HTMLElement;
      const r = popover.getBoundingClientRect();
      const band = pillEl.closest('.band-grid')!.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        onTop: popover.contains(hit),
        fits: r.left >= band.left && r.right <= band.right + 1,
      };
    });
    expect(shown).toEqual({ onTop: true, fits: true });
    await squeeze.evaluate((tag: HTMLElement) => tag.remove());
    await page.screenshot({ path: join(dir, 'ready.png') });
    if (process.env.FOUNDRY_QA_SHOTS)
      await page.screenshot({ path: join(process.env.FOUNDRY_QA_SHOTS, 'chorus-pill-ready.png') });

    // Layer 2 lost: Layer 1's Wardens still answer, so Ready at half; the popover names the failure.
    push(host({ lane: 'claude-sonnet-5-5 at low', status: 'failed', held: 0 }));
    await pill.locator('.band-chorus-count', { hasText: '4/8' }).waitFor();
    expect(await pill.getAttribute('data-chorus')).toBe('ready');
    expect(await pill.locator('.chorus-dev-badge--failing').count()).toBe(1);
    expect(await pill.locator('.band-popover').innerText()).toMatch(
      /Layer 2 · claude-sonnet-5-5 at low[\s\S]*0\/4 · 4 down[\s\S]*could not start[\s\S]*Not connected/,
    );

    // No Warden held anywhere: the worst state wins.
    push(host({ status: 'failed', held: 0 }));
    await pill.locator('.band-chorus-count', { hasText: '0/8' }).waitFor();
    expect(await pill.getAttribute('data-chorus')).toBe('failed');
    expect(await pill.locator('.chorus-dev-badge--failing').count()).toBe(1);
    if (process.env.FOUNDRY_QA_SHOTS)
      await page.screenshot({ path: join(process.env.FOUNDRY_QA_SHOTS, 'chorus-pill-failed.png') });

    // Everything closed: resting.
    push(host({ status: 'closed', held: 0 }));
    push(host({ lane: 'claude-sonnet-5-5 at low', status: 'closed', held: 0 }));
    await pill.filter({ hasText: 'Resting' }).waitFor();
    expect(await pill.locator('.band-chorus-count').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    const failures = await releaseAll(cleanup);
    expect(failures).toEqual([]);
  }
}, 120_000);
