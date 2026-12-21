import '../helpers/isolate-archive';
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

// A done thread (its branch merged) reads light blue with its text on the row, the header and the
// Board; Settings › Threads sets what a merge does, Foundry-wide and per project; the project's
// About names its Kingdom project.
test('done threads, the merge setting, and the Kingdom project link', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-done-'));
  cleanup.push(['dir', () => rmSync(dir, { recursive: true, force: true })]);
  try {
    const projects = new ProjectRegistry();
    const shop = projects.register({
      id: 'shop',
      label: 'acme-shop',
      path: dir,
      tags: [],
      runtime: 'claude-code',
    });
    const merged = new Thread('shop-1', new ContextStack(), {
      description: 'Cap checkout retries',
      projectId: 'shop',
    });
    merged.meta.done = { kind: 'merged', text: 'Merged into main', at: Date.now() };
    shop.addThread(merged);

    const configStore = new ConfigStore(dir);
    const config = starterConfig('controlled', 'controlled');
    config.agents = defaultAgents();
    config.setupComplete = true;
    // A paired Kingdom for the project link to name (a dead loopback port: nothing is reached).
    config.kingdomIntegrations = [
      {
        url: 'http://127.0.0.1:9',
        owner: `OrganizationUser:${Bun.randomUUIDv7()}:${Bun.randomUUIDv7()}:`,
        integrationId: Bun.randomUUIDv7(),
        signetId: Bun.randomUUIDv7(),
      },
    ];
    config.projects.shop = {
      id: 'shop',
      path: dir,
      label: 'acme-shop',
      kingdomProject: {
        kingdom: 'http://127.0.0.1:9',
        projectId: '5b1c6a3e-1f2a-4b3c-8d4e-5f6a7b8c9d0e',
      },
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
    });
    cleanup.unshift(['store', () => viewer.localStore?.close()]);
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
      await browser.newContext({ viewport: { width: 1600, height: 900 } })
    ).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));

    // Done: the row, the header and the Board say "Merged into main".
    await page.goto(`${origin}/#thread=shop-1`);
    await page
      .locator('.band-status[data-state="done"]', { hasText: 'Merged into main' })
      .waitFor();
    await page
      .locator('.tree-node', { hasText: 'Cap checkout retries' })
      .locator('.row-done', { hasText: 'Merged into main' })
      .waitFor();
    await page.locator('.board-button').click();
    const board = page.locator('.board');
    await board
      .locator('.board-column--done .board-card', { hasText: 'Cap checkout retries' })
      .locator('.board-card-kind', { hasText: 'Merged into main' })
      .waitFor();

    // Settings › Threads: Foundry-wide, then a project's own over it.
    await page.goto(`${origin}/settings/threads`);
    const merge = page.locator('[data-setting="threadOnMerge"]');
    await merge.locator('select').selectOption('auto-archive');
    await page.waitForFunction(
      async (url: string) => (await (await fetch(url)).json()).threadOnMerge === 'auto-archive',
      `${origin}/api/settings`,
    );
    // The project's Work page: the row follows Foundry's until set here, and says where it comes from.
    await page.goto(`${origin}/projects/shop/settings/work`);
    await merge.locator('.setting-source', { hasText: 'Foundry’s' }).waitFor();
    expect(await merge.locator('select').inputValue()).toBe('auto-archive');
    await merge.locator('select').selectOption('done');
    await merge.locator('.setting-source', { hasText: 'Yours' }).waitFor();
    expect(
      JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).projects.shop.threadOnMerge,
    ).toBe('done');
    // ⋯ Set for everyone writes the repository's file; yours still wins over it.
    const menu = (row: typeof merge) =>
      row.getByRole('button', { name: /Set for me, for everyone, or reset/ }).click();
    await menu(merge);
    await merge.getByRole('menuitem', { name: /Set for everyone/ }).click();
    await merge.locator('.setting-source', { hasText: 'Yours · overrides team' }).waitFor();
    expect(JSON.parse(readFileSync(join(dir, '.foundry/project.json'), 'utf8'))).toEqual({
      threadOnMerge: 'done',
    });
    // Reset drops yours: the team's value is in effect.
    await menu(merge);
    await merge.getByRole('menuitem', { name: 'Reset' }).click();
    await merge.locator('.setting-source', { hasText: 'Team · .foundry/' }).waitFor();
    expect(
      JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).projects.shop,
    ).not.toHaveProperty('threadOnMerge');
    await page
      .locator('[data-setting="worktreeMode"] .setting-source', { hasText: 'From the repo' })
      .waitFor();
    // Agent: the worker and its model are chosen together; Enter (steer) has all three layers.
    await page.goto(`${origin}/projects/shop/settings/agent`);
    const worker = page.locator('[data-setting="defaults.provider"]');
    await worker.getByRole('combobox', { name: 'Model' }).waitFor();
    expect(await worker.getByRole('combobox', { name: 'Default worker' }).count()).toBe(1);
    const steer = page.locator('[data-setting="steer"]');
    await steer.locator('.setting-source').waitFor();
    await menu(steer);
    expect(await steer.getByRole('menuitem', { name: /Set for everyone/ }).isDisabled()).toBe(
      false,
    );
    await page.keyboard.press('Escape');
    // Overrides lists each group the project sets, the team's included, with where it comes from.
    await fetch(`${origin}/api/projects/shop/setting`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'everyone', values: { 'feedback.capture': true } }),
    });
    await page.goto(`${origin}/projects/shop/settings/overrides`);
    await page
      .locator('[data-setting="feedback"] .setting-source', { hasText: 'Team · .foundry/' })
      .waitFor();
    // Conversations: one row per field, each with its layer and ⋯.
    await page.goto(`${origin}/projects/shop/settings/conversations`);
    const floor = page.locator('[data-setting="conversations.floor"]');
    await floor.locator('.setting-source', { hasText: 'Default' }).waitFor();
    await floor.locator('select').selectOption('conch');
    await floor.locator('.setting-source', { hasText: 'Yours' }).waitFor();
    // Chorus: on or off, yours or the team's.
    await page.goto(`${origin}/projects/shop/settings/chorus`);
    await page.locator('[data-setting="chorus.enabled"] .setting-source').waitFor();
    // A person setting says why it has no "for everyone".
    await page.goto(`${origin}/projects/shop/settings/integrations`);
    const grants = page.locator('[data-setting="kingdomAccess"]');
    await menu(grants);
    expect(
      await grants.getByRole('menuitem', { name: /Set for everyone/ }).getAttribute('title'),
    ).toContain('Kingdom');
    await page.keyboard.press('Escape');

    // About names the Kingdom project.
    await page.goto(`${origin}/#project=shop&home=1`);
    const about = page.locator('.ph-about');
    await about.locator('dd', { hasText: '5b1c6a3e-1f2a-4b3c-8d4e-5f6a7b8c9d0e' }).waitFor();
    // The Kingdom by name (its owner, or its host when Kingdom hasn't described it), not the pairing id.
    await about.locator('dd', { hasText: 'in Kingdom at 127.0.0.1:9' }).waitFor();

    // Watching names each paired Kingdom readably, never by its raw owner key.
    await page.locator('.watchtower-button').click();
    await page.getByRole('button', { name: 'Watching ▾' }).click();
    const kingdoms = page.getByRole('region', { name: 'Kingdoms' });
    await kingdoms.locator('.wrow', { hasText: 'Kingdom at 127.0.0.1:9' }).waitFor();
    expect(await kingdoms.innerText()).not.toContain('OrganizationUser:');
    await page.goto(`${origin}/#project=shop&home=1`);
    await about.waitFor();
    expect(errors).toEqual([]);
  } finally {
    await releaseAll(cleanup);
  }
}, 60_000);
