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

// FEAT-008: a Retry of a turn while the one before it still runs is answered 409 `busy`. The Wardens
// are being asked, so the thread says so; it is not a failed Retry.
const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

test('a Retry answered busy says the Wardens are already being asked, not that it failed', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-retry-busy-'));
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
      await browser.newContext({ viewport: { width: 1440, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));
    // The route's answer while a Retry of the turn is in flight.
    await page.route('**/api/threads/main/turns/turn-1/chorus/retry', (route: unknown) =>
      (route as { fulfill(answer: object): Promise<void> }).fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({ started: [], busy: ['phase_1'], unavailable: [] }),
      }),
    );
    await page.goto(`${origin}/#thread=main&detail=1`);
    await page.locator('.panel-center textarea.chat-input').waitFor();
    await page.evaluate(async () =>
      (
        (await import('/ui/store.js' as string)) as {
          chorusAction: (threadId: string, turnId: string, action: string) => Promise<unknown>;
        }
      ).chorusAction('main', 'turn-1', 'retry'),
    );
    await page.locator('.toast.ok', { hasText: 'Already asking again' }).waitFor();
    expect(await page.locator('.toast', { hasText: 'Retry failed' }).count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 120_000);
