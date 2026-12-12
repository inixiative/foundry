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
import { draftAsk } from '../../src/scheduler/draft-asks';
import { ConfigStore, defaultAgents, starterConfig } from '../../src/viewer/config';
import { createViewer } from '../../src/viewer/server';
import { type ReleaseStep, releaseAll } from '../helpers/release-all';

const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

// The Scheduled workspace view (Aron, 11-29: "I should be able to look at the scheduler and see
// less about individual runs… and more about processes that I'm trying to interact with over a long
// timescale"): each schedule one card with its health strip, a schedule whose newest run needs the
// owner under Needs you and that run promoted into Attention, an agent's draft counted on the
// Scheduled button until accepted, past runs each opening their thread, the run thread's "scheduled
// ·" pill opening the schedule back, pause and resume, and + New schedule.
test('the Scheduled view shows schedules as processes, promotes the run that needs you, and makes new ones', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-schedules-'));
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
    const dueAt = Date.UTC(2026, 10, 13, 9, 0);
    // Yesterday's triage finished; today's asks a decision, so it is the schedule's newest run that
    // needs the owner.
    const earlier = new Thread('earlier-run', new ContextStack(), {
      description: 'Morning triage · Nov 12',
      projectId: 'shop',
    });
    earlier.meta.status = 'idle';
    earlier.meta.scheduledBy = {
      scheduleId: 'morning-triage',
      runId: `schedule:morning-triage:${dueAt - 86_400_000}`,
      dueAt: dueAt - 86_400_000,
    };
    project.addThread(earlier);
    const run = new Thread('triage-run', new ContextStack(), {
      description: 'Morning triage · Nov 13',
      projectId: 'shop',
    });
    run.meta.status = 'idle';
    run.meta.agentStatus = { state: 'needs-you', text: 'Which error first?', at: Date.now() };
    run.meta.scheduledBy = {
      scheduleId: 'morning-triage',
      runId: `schedule:morning-triage:${dueAt}`,
      dueAt,
    };
    project.addThread(run);
    const proposer = new Thread('proposer', new ContextStack(), {
      description: 'Feedback sweep',
      projectId: 'shop',
    });
    proposer.meta.status = 'idle';
    project.addThread(proposer);

    const queue = new ActionQueue();
    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    config.scheduler = {
      schedules: [
        {
          id: 'morning-triage',
          name: 'Morning triage',
          prompt: 'Scheduled run: triage the overnight errors and summarise them.',
          when: { every: '1d' },
          since: Date.now(),
        },
        {
          id: 'inbox-sweep',
          name: 'Weekly inbox sweep',
          prompt: 'Scheduled run: archive answered feedback.',
          when: { cron: '0 9 * * 1', tz: 'UTC' },
          scope: 'feedback',
          since: Date.now(),
          draft: { threadId: 'proposer' },
        },
      ],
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
      actionQueue: queue,
    });
    cleanup.unshift(['store', () => viewer.localStore?.close()]);
    const store = viewer.localStore;
    if (!store) throw Error('the viewer has no journal store');
    for (const [threadId, at] of [
      ['earlier-run', dueAt - 86_400_000],
      ['triage-run', dueAt],
    ] as const) {
      const id = `schedule:morning-triage:${at}`;
      store.claimScheduleRun({ id, scheduleId: 'morning-triage', dueAt: at, manual: false });
      store.settleScheduleRun(id, 'started', { threadId });
    }
    const skipped = `schedule:morning-triage:${dueAt + 86_400_000}`;
    store.claimScheduleRun({
      id: skipped,
      scheduleId: 'morning-triage',
      dueAt: dueAt + 86_400_000,
      manual: false,
    });
    store.settleScheduleRun(skipped, 'skipped', { reason: 'the previous run was still working' });

    // Starting the socket asks the proposer about its draft and ticks the scheduler, as the daemon
    // does at start; the ledger is written first, as a real run's row is before its thread is seen.
    viewer.startSocket();
    cleanup.unshift(['socket', () => viewer.stopSocket()]);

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
    page.on('dialog', (d: { accept(): Promise<void> }) => d.accept());

    // The proposing thread asks Accept or Reject, as a structural prompt on its own conversation.
    await page.goto(`http://127.0.0.1:${server.port}/#thread=proposer`);
    await page
      .locator('.prompt-card-message', { hasText: draftAsk('Weekly inbox sweep') })
      .waitFor();
    const draftPrompts = () => queue.pending().filter((p) => p.meta?.scheduleDraft);
    expect(draftPrompts().map((p) => p.threadId)).toEqual(['proposer']);
    await page.goto(`http://127.0.0.1:${server.port}/#thread=main`);
    // A schedule's runs stay out of Open; its newest run, which needs a decision, is in Attention.
    const railNames = async (): Promise<string[]> =>
      page
        .locator('.active-rail .tree-node')
        .evaluateAll((els: Element[]) => els.map((e) => (e as HTMLElement).innerText));
    const picker = page.locator('.rail-toggle-btn.is-active');
    await picker.click();
    const open = page.locator('.rail-toggle-btn:not(.is-active)[data-rail-id="open"]');
    const openCount = await open.locator('.rail-toggle-badge').innerText();
    expect(await page.locator('.rail-toggle-btn[data-rail-id="scheduled"]').count()).toBe(0);
    await open.click();
    await page.locator('.active-rail .tree-node', { hasText: 'Feedback sweep' }).waitFor();
    expect((await railNames()).filter((name) => name.includes('Morning triage'))).toEqual([]);
    expect(openCount).toBe(String((await railNames()).length));
    await picker.click();
    await page.locator('.rail-toggle-btn[data-rail-id="attention"]').click();
    await page.locator('.active-rail .tree-node', { hasText: 'Morning triage · Nov 13' }).waitFor();
    expect((await railNames()).some((name) => name.includes('Nov 12'))).toBe(false);

    // The Scheduled button counts the draft and the schedule that needs you; d opens it.
    const button = page.locator('.ws-custom-button[data-view-id="scheduled"]');
    await button.locator('.ws-custom-badge', { hasText: '2' }).waitFor();
    await page.locator('body').click();
    await page.keyboard.press('Alt+KeyD');
    const view = page.locator('.scheduled-view');
    await view.waitFor();
    expect(await button.getAttribute('class')).toContain('is-active');
    const sections = () =>
      view
        .locator('.scheduled-section')
        .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('aria-label')));
    expect(await sections()).toEqual(['Needs you', 'Drafts', 'Loops']);
    const needs = view.locator('.scheduled-section[aria-label="Needs you"]');
    const triage = view.locator('.scheduled-card[data-schedule="morning-triage"]');
    const sweep = view.locator('.scheduled-card[data-schedule="inbox-sweep"]');
    expect(await needs.locator('.scheduled-card').count()).toBe(1);
    await needs
      .locator('.scheduled-card-reason', { hasText: 'its latest run needs you' })
      .waitFor();
    // The result is the run's own status text.
    await triage.locator('.scheduled-card-latest', { hasText: 'Which error first?' }).waitFor();
    expect(await triage.locator('.schedule-state').getAttribute('data-state')).toBe('on');
    expect(await triage.locator('.schedule-state').innerText()).toStartWith('next ');
    // The health strip, oldest on the left: finished, asked you, skipped.
    expect(
      await triage
        .locator('.health-cell')
        .evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-outcome'))),
    ).toEqual(['clean', 'asked', 'skipped']);
    expect(await sweep.locator('.schedule-state').innerText()).toBe('draft · waits for you');

    // Open the triage: its prompt and past runs, newest first, each run's thread one click away.
    await triage.locator('.scheduled-card-main').click();
    await triage.locator('.schedule-prompt', { hasText: 'triage the overnight errors' }).waitFor();
    const runs = triage.locator('.schedule-runs li');
    await runs.nth(2).waitFor();
    expect(
      await runs.evaluateAll((els: Element[]) => els.map((e) => e.getAttribute('data-outcome'))),
    ).toEqual(['skipped', 'started', 'started']);
    await runs.first().locator('.schedule-run-reason', { hasText: 'still working' }).waitFor();
    await runs.nth(2).locator('.schedule-link', { hasText: 'open thread' }).click();
    await page.waitForFunction(() => location.hash.includes('thread=earlier-run'));
    await view.waitFor({ state: 'detached' });
    // The run thread's pill opens its schedule back in the Scheduled view.
    await page.locator('.band-toggle').click();
    const pill = page.locator('.band-pill', { hasText: 'scheduled ·' });
    await pill.locator('b', { hasText: 'Morning triage' }).waitFor();
    await pill.click();
    await triage.locator('.schedule-detail').waitFor();
    // A health cell opens its run's thread too.
    await triage.locator('.health-cell[data-outcome="asked"]').click();
    await page.waitForFunction(() => location.hash.includes('thread=triage-run'));
    await button.click();
    await triage.locator('.schedule-detail').waitFor();

    // Pause, then resume.
    const triageActions = triage.locator('.schedule-detail .schedule-actions');
    await triageActions.locator('button', { hasText: 'Pause' }).click();
    await triage.locator('.schedule-state[data-state="paused"]').waitFor();
    await triageActions.locator('button', { hasText: 'Resume' }).click();
    await triage.locator('.schedule-state[data-state="on"]').waitFor();
    expect(configStore.config.scheduler?.schedules?.[0]?.paused).toBeUndefined();

    // The draft: no Run now or Pause, only Accept, Edit, Reject. Accepting moves it to Schedules,
    // drops it from the button's count and withdraws the proposing thread's prompt.
    await sweep.locator('.scheduled-card-main').click();
    await sweep.locator('.schedule-draft-note').waitFor();
    const sweepActions = sweep.locator('.schedule-detail .schedule-actions button');
    expect(
      await sweepActions.evaluateAll((els: Element[]) =>
        els.map((e) => (e as HTMLElement).innerText),
      ),
    ).toEqual(['Accept', 'Edit', 'Reject']);
    await sweepActions.filter({ hasText: 'Accept' }).click();
    await sweep.locator('.schedule-state[data-state="on"]').waitFor();
    await view
      .locator(
        '.scheduled-section[aria-label="Schedules"] .scheduled-card[data-schedule="inbox-sweep"]',
      )
      .waitFor();
    await button.locator('.ws-custom-badge', { hasText: '1' }).waitFor();
    for (let i = 0; i < 50 && draftPrompts().length > 0; i++) await Bun.sleep(20);
    expect(draftPrompts()).toEqual([]);
    expect(proposer.meta.agentStatus).toBeUndefined();
    expect(
      configStore.config.scheduler?.schedules?.find((s) => s.id === 'inbox-sweep')?.draft,
    ).toBeUndefined();

    // + New schedule in the view's head: a once-only Global schedule, then remove it.
    const newSchedule = view.locator('.scheduled-head button', { hasText: '+ New schedule' });
    await newSchedule.click();
    expect(await newSchedule.count()).toBe(0);
    const form = view.locator('form[aria-label="New schedule"]');
    await form.locator('label', { hasText: 'Name' }).locator('input').fill('Release notes');
    await form
      .locator('label', { hasText: 'Prompt' })
      .locator('textarea')
      .fill('Scheduled run: draft the release notes.');
    await form.locator('label', { hasText: 'When' }).locator('select').selectOption('at');
    await form.locator('input[type="datetime-local"]').fill('2027-01-04T09:00');
    await form.locator('button[type="submit"]').click();
    const created = view.locator('.scheduled-card[data-schedule="release-notes"]');
    await created.locator('.scheduled-card-where', { hasText: 'once,' }).waitFor();
    expect(await view.locator('form').count()).toBe(0);
    await created.locator('.schedule-detail').waitFor();
    expect(
      configStore.config.scheduler?.schedules?.find((s) => s.id === 'release-notes')?.when,
    ).toEqual({
      at: await page.evaluate(() => new Date('2027-01-04T09:00').toISOString()),
    });
    await created
      .locator('.schedule-detail .schedule-actions button', { hasText: 'Remove' })
      .click();
    await created.waitFor({ state: 'detached' });
    expect(configStore.config.scheduler?.schedules?.map((s) => s.id)).toEqual([
      'morning-triage',
      'inbox-sweep',
    ]);
    // d again goes back to Threads.
    await page.locator('body').click();
    await page.keyboard.press('Alt+KeyD');
    await view.waitFor({ state: 'detached' });
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 60_000);
