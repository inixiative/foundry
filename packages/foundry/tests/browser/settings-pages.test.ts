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

// Settings and analytics are pages, Foundry-wide or per project; Forge Master is a workspace default.
const { chromium } = createRequire(import.meta.url)(
  process.env.FOUNDRY_QA_PLAYWRIGHT ?? 'playwright',
);

test('settings and analytics are addressable pages scoped to Foundry or a project', async () => {
  const cleanup: ReleaseStep[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'foundry-settings-pages-'));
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
    const created = await fetch(`${origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dir, label: 'Scratch' }),
    });
    const project = (await created.json()) as { id: string };
    await fetch(`${origin}/api/setup/complete`, { method: 'POST' });

    const browser = await chromium.launch({ headless: true });
    cleanup.unshift(['browser', () => browser.close()]);
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(15_000);
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(e.message));

    const nav = (name: string | RegExp) =>
      page.locator('.settings-nav').getByRole('link', { name, exact: typeof name === 'string' });
    // Profile comes first; the nav groups Integrations and Advanced, Dev mode sits at the bottom.
    await page.goto(`${origin}/settings`);
    await page.locator('h1.settings-title', { hasText: 'Profile' }).waitFor();
    // Asking the Forge Master opens a new thread in its scope, drafted with the page it came from
    // (Aron 11-14: Forge Master is threads, not a side chat).
    expect(await page.locator('.settings-chat').count()).toBe(0);
    await page.getByRole('button', { name: 'Ask the Forge Master' }).click();
    const modal = page.locator('.new-thread-modal');
    await modal.waitFor();
    expect(await modal.locator('[data-run="where"]').inputValue()).toBe('@forge');
    await page.keyboard.press('Escape');
    await modal.waitFor({ state: 'detached' });
    await page.goto(`${origin}/settings`);
    await page.locator('h1.settings-title', { hasText: 'Profile' }).waitFor();
    expect(
      (await page.locator('.settings-sections li').allInnerTexts()).map((t: string) => t.trim()),
    ).toEqual([
      'Profile',
      'Appearance',
      'Message box',
      'Providers',
      'INTEGRATIONS',
      'Kingdom',
      'Archive',
      'GitHub',
      'Linear',
      'Threads',
      'Devices',
      'Keychain',
      'Loops',
      'Skills',
      'ADVANCED',
      'Layers',
      'Agents',
      'Activity',
      'Feedback',
      'About',
    ]);
    await page.locator('#installation-name').fill('Studio Foundry');
    await page.getByRole('button', { name: 'Save name' }).click();
    await page.getByRole('button', { name: /Use the default/ }).waitFor();
    expect((await (await fetch(`${origin}/api/settings`)).json()).installationName).toBe(
      'Studio Foundry',
    );
    expect(await page.locator('.profile-card').innerText()).toContain('Pair a Kingdom');

    // Kingdom: what it is and a link to it; the URL field only in dev mode, which persists.
    await nav('Kingdom').click();
    await page.locator('.kingdom-pair', { hasText: 'Pairs as Studio Foundry' }).waitFor();
    expect(await page.locator('.kingdom-home').getAttribute('href')).toBe(
      'https://api.kingdom.inixiative.com/dashboard',
    );
    expect(await page.locator('#kingdom-api-url').count()).toBe(0);
    await page.getByRole('switch', { name: 'Dev mode' }).check();
    await page.locator('#kingdom-api-url').waitFor();
    await page.reload();
    await page.locator('#kingdom-api-url').waitFor();
    await page.getByRole('switch', { name: 'Dev mode' }).uncheck();
    expect(await page.locator('#kingdom-api-url').count()).toBe(0);

    // GitHub and Linear: what is connected; the account lives in Kingdom (pair one to manage it).
    await nav('GitHub').click();
    const pair = page.locator('.integration-card').getByRole('link', { name: 'Pair a Kingdom' });
    await pair.waitFor();
    expect(await pair.getAttribute('href')).toBe('/settings/kingdom');
    expect(await page.locator('.integration-card .coming-soon').count()).toBe(0);

    // Devices without Kingdom says what peers are for.
    await nav('Devices').click();
    await page.locator('.devices-kingdom', { hasText: 'Peers need Kingdom' }).waitFor();

    // Advanced sections explain themselves; an unwrapped Foundry has no layers.
    await nav('Layers').click();
    expect(await page.locator('.settings-empty').innerText()).toContain('unwrapped');

    // An unknown section lands on the first one; old addresses have no aliases.
    await page.goto(`${origin}/settings/models`);
    await page.locator('h1.settings-title', { hasText: 'Profile' }).waitFor();
    expect(new URL(page.url()).pathname).toBe('/settings/profile');
    await page.goto(`${origin}/settings/providers`);
    await page.locator('h1.settings-title', { hasText: 'Providers' }).waitFor();

    // One row per vendor, the five main labs first; subscription and API are modes of one row.
    const vendors = page.locator('.vendor-row');
    await vendors.first().waitFor();
    expect(
      (await vendors.locator('.vendor-name').allTextContents())
        .slice(0, 5)
        .map((t: string) => t.trim()),
    ).toEqual([
      '▸ Anthropic (Claude)',
      '▸ OpenAI (Codex, GPT)',
      '▸ Google (Gemini)',
      '▸ Meta (Muse)',
      '▸ xAI (Grok)',
    ]);
    const xai = page.locator('.vendor-row[data-vendor="xai"]');
    expect(await xai.locator('.mode-chip').first().textContent()).toBe('Subscription: coming soon');
    const google = page.locator('.vendor-row[data-vendor="google"]');
    expect(await google.locator('.mode-chip').first().textContent()).toBe('Subscription: off');
    expect(await page.locator('.decision-hint').textContent()).toContain('Wardens');

    // Expanding a vendor shows each mode's models; a model becomes the default in one click.
    const openai = page.locator('.vendor-row[data-vendor="openai"]');
    await openai.locator('.vendor-name').click();
    const subscription = openai.locator('.vendor-mode[data-mode="subscription"]');
    const astra = subscription.locator('.vendor-model', { hasText: 'gpt-6-astra' });
    await astra.getByRole('button', { name: 'Set as default model' }).click();
    await page
      .locator('.model-selection-value[data-choice="default"]', { hasText: 'GPT-6 Astra' })
      .waitFor();
    await astra.locator('.model-badge.default').waitFor();
    const settings = await (await fetch(`${origin}/api/settings`)).json();
    expect(settings.defaults).toMatchObject({ provider: 'codex', model: 'gpt-6-astra' });
    // API decisions need API keys on; the button says so instead of failing.
    const apiLuna = openai
      .locator('.vendor-mode[data-mode="api"] .vendor-model', { hasText: 'gpt-6-luna' })
      .getByRole('button', { name: 'Set as decision model' });
    expect(await apiLuna.isDisabled()).toBe(true);

    // A vendor's switch turns all its modes off; the setting is saved per vendor, and the vendor
    // moves under "Add a provider".
    await page.locator('.vendor-row[data-vendor="xai"] .vendor-head .switch input').uncheck();
    await page
      .locator('.vendor-add .vendor-row[data-vendor="xai"].vendor-off')
      .waitFor({ state: 'attached' });
    await page.locator('.vendor-add > summary', { hasText: 'Add a provider' }).waitFor();
    expect((await (await fetch(`${origin}/api/settings`)).json()).vendors.xai.enabled).toBe(false);

    await page.getByRole('link', { name: 'Project', exact: true }).click();
    expect(new URL(page.url()).pathname).toBe(`/projects/${project.id}/settings/integrations`);
    await page.locator('.settings-breadcrumb', { hasText: 'Scratch' }).waitFor();
    // Gloss is coming soon (marked in the nav, no controls); Overrides lists what the project sets.
    expect(await page.locator('.settings-section .coming-soon').count()).toBe(1);
    await nav(/Gloss/).click();
    await page.locator('.coming-soon-card').waitFor();
    expect(await page.locator('.settings-body input, .settings-body button').count()).toBe(0);
    await nav('Overrides').click();
    await page
      .locator('.project-overrides', { hasText: 'Everything not listed is inherited.' })
      .waitFor();
    await nav('Integrations').click();

    await page.getByRole('link', { name: 'Analytics' }).click();
    expect(new URL(page.url()).pathname).toBe(`/projects/${project.id}/analytics`);
    expect(await page.locator('.analytics-scope').inputValue()).toBe(project.id);
    await page.getByRole('link', { name: 'View Foundry usage and capacity' }).waitFor();
    expect(await page.locator('.an-range, .an-capacity, .an-tokens').count()).toBe(0);
    await page.locator('.analytics-tab', { hasText: 'Call log' }).click();
    await page.getByRole('link', { name: 'View Foundry usage and capacity' }).click();
    await page.locator('.analytics-tab.active', { hasText: 'Overview' }).waitFor();
    await page.locator('.an-range').waitFor();
    await page.goBack();

    await page.goBack();
    expect(new URL(page.url()).pathname).toBe(`/projects/${project.id}/settings/integrations`);

    // The chorus page shows how its Wardens classify: the default two-layer chain (Layer 1 on the
    // decision model escalating its yes within a quarter of the deadline, Layer 2 on Sonnet).
    await page.goto(`${origin}/projects/${project.id}/settings/chorus`);
    await page.locator('.settings-section-label', { hasText: 'Classification' }).waitFor();
    expect(await page.locator('.settings-body').innerText()).toContain(
      'Wardens: 2 stages, from the default. Heralds: not built.',
    );
    const cells = await page
      .locator('.chorus-table')
      .first()
      .locator('tbody tr td')
      .allInnerTexts();
    expect(cells).toEqual(
      expect.arrayContaining(['1', '2', 'point', 'knowledge.md', 'yes', '25%', '–', '75%']),
    );
    expect(cells.some((cell: string) => cell.includes('claude-sonnet-5-5'))).toBe(true);
    await page.goto(`${origin}/projects/${project.id}/settings/integrations`);

    await page.getByRole('link', { name: 'Workspace' }).click();
    // The pinned scopes live on the rail's Projects view.
    await page.locator('.rail-toggle-btn.is-active').click();
    await page.locator('.rail-toggle-btn[data-rail-id="projects"]').click();
    // Forge Master is a scope of threads: selecting it lists them, and the URL keeps it.
    await page.locator('.proj-item', { hasText: 'Forge Master' }).click();
    await page.waitForFunction(() => location.hash.includes('forge=1'));
    expect(await page.locator('.proj-item.proj-active', { hasText: 'Forge Master' }).count()).toBe(
      1,
    );

    await page.locator('.proj-item', { hasText: 'Global' }).click();
    await page.waitForFunction(() => !location.hash.includes('forge=1'));

    // No horizontal overflow on a narrow phone.
    await page.setViewportSize({ width: 333, height: 800 });
    await page.goto(`${origin}/settings/appearance`);
    const picker = page.getByRole('combobox', { name: 'Settings section' });
    await picker.waitFor();
    expect(await picker.inputValue()).toBe('appearance');
    expect(await picker.locator('optgroup[label="Integrations"] option').count()).toBe(4);
    expect(await picker.locator('option[value="dev"]').count()).toBe(0);
    await picker.focus();
    await page.keyboard.press('m');
    expect(await picker.inputValue()).toBe('messagebox');
    expect(await picker.evaluate((el: HTMLElement) => el === document.activeElement)).toBe(true);
    await picker.selectOption('providers');
    expect(await picker.evaluate((el: HTMLElement) => el === document.activeElement)).toBe(true);
    expect(await picker.inputValue()).toBe('providers');
    await page.locator('.settings-title', { hasText: 'Providers' }).waitFor({ state: 'attached' });
    expect(new URL(page.url()).pathname).toBe('/settings/providers');
    await page.goBack();
    await page.waitForFunction(
      () => document.querySelector<HTMLSelectElement>('.settings-picker')?.value === 'messagebox',
    );
    await page.getByRole('link', { name: 'Project', exact: true }).click();
    await picker.selectOption('chorus');
    await page.locator('.chorus-table').first().waitFor();
    expect(new URL(page.url()).pathname).toBe(`/projects/${project.id}/settings/chorus`);
    expect(
      await page
        .locator('.settings-body')
        .evaluate((el: HTMLElement) => el.scrollWidth <= el.clientWidth + 1),
    ).toBe(true);
    for (const path of [
      '/settings/profile',
      '/settings/providers',
      '/settings/kingdom',
      '/settings/devices',
      `/projects/${project.id}/settings/archive`,
      `/projects/${project.id}/settings/chorus`,
      '/analytics',
    ]) {
      await page.goto(`${origin}${path}`);
      await page.locator('.settings-page, .analytics-page').first().waitFor();
      expect({
        path,
        overflow: await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1),
      }).toEqual({ path, overflow: false });
    }

    expect(errors).toEqual([]);
  } finally {
    expect(await releaseAll(cleanup)).toEqual([]);
  }
}, 60_000);
