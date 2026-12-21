import { describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { ChorusHostState, ProjectChorusStatus } from '../src/providers/chorus-remotes';
import { type ChorusHostsHealth, chorusHostsHealth } from '../src/viewer/chorus-hosts-health';
import { ConfigStore, starterConfig } from '../src/viewer/config';
import { registerChorusHostsHealthRoutes } from '../src/viewer/routes/chorus-hosts-health';

const host = (over: Partial<ChorusHostState> = {}): ChorusHostState =>
  ({
    status: 'serving',
    expected: 3,
    held: 3,
    failures: 0,
    generation: 1,
    remote: 'kingdom:k.example',
    ...over,
  }) as ChorusHostState;

const on: ProjectChorusStatus = { on: true, enabled: true, remote: 'kingdom:k.example' };
const project = (status: ProjectChorusStatus = on) => ({ projectId: 'p', label: 'P', status });
const now = new Date('2026-11-26T12:00:00Z');

describe('chorusHostsHealth', () => {
  test("a serving host is ready; one naming Wardens down is degraded and not healthy; another project's host is never this one's", () => {
    const ready = chorusHostsHealth([project()], { p: host(), q: host({ status: 'failed' }) }, now);
    expect(ready.projects[0]).toMatchObject({
      state: 'ready',
      ok: true,
      remote: 'kingdom:k.example',
      host: { status: 'serving', held: 3, expected: 3 },
    });
    expect(ready.ok).toBe(true);
    expect(ready.checkedAt).toBe(now.toISOString());
    const degraded = chorusHostsHealth(
      [project()],
      { p: host({ held: 2, wardensDown: ['security'], rosterRevision: 'r7' }) },
      now,
    );
    expect(degraded.projects[0]).toMatchObject({
      state: 'degraded',
      ok: false,
      host: { rosterRevision: 'r7' },
    });
    expect(degraded.ok).toBe(false);
  });

  test('a host not open yet rests, and resting or starting is healthy', () => {
    const resting = chorusHostsHealth([project()], {}, now).projects[0];
    expect(resting?.host).toMatchObject({ state: 'idle', status: 'not-open', held: 0 });
    expect(resting?.ok).toBe(true);
    const starting = chorusHostsHealth(
      [project()],
      { p: host({ status: 'starting', held: 0, reason: 'start' }) },
      now,
    );
    expect(starting.projects[0]?.state).toBe('working');
    expect(starting.ok).toBe(true);
  });

  test('a failed host is failed, its reason kept', () => {
    const health = chorusHostsHealth(
      [project()],
      { p: host({ status: 'failed', held: 0, failures: 2, reason: 'ECONNREFUSED' }) },
      now,
    );
    expect(health.projects[0]).toMatchObject({
      state: 'failed',
      ok: false,
      host: { status: 'failed', reason: 'ECONNREFUSED' },
    });
  });

  test('a project with no Wardens is healthy with no host, its reason kept', () => {
    const health = chorusHostsHealth(
      [
        project({
          on: false,
          enabled: false,
          reason: 'the chorus is not enabled for this project',
        }),
      ],
      { p: host({ status: 'failed' }) },
      now,
    );
    expect(health.projects[0]).toEqual({
      projectId: 'p',
      label: 'P',
      on: false,
      reason: 'the chorus is not enabled for this project',
      state: 'idle',
      ok: true,
    });
    expect(health.ok).toBe(true);
  });
});

describe('GET /api/chorus-hosts/health', () => {
  test('reads each project from settings, asks its hosted Chorus only on fresh=1 and only for a project with Wardens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'foundry-chorus-hosts-health-'));
    try {
      const config = starterConfig('controlled', 'controlled');
      config.projects = {
        on: { id: 'on', path: join(dir, 'on'), label: 'On' },
        off: { id: 'off', path: join(dir, 'off') },
      };
      const configStore = new ConfigStore(dir);
      await configStore.save(config);
      const checked: string[] = [];
      const app = new Hono();
      registerChorusHostsHealthRoutes(app, {
        configStore,
        status: (id) =>
          id === 'on' ? on : { on: false, enabled: false, reason: 'the chorus is not enabled' },
        hosts: () => ({ on: host() }),
        check: async (projectId) => {
          checked.push(projectId);
        },
      });
      const read = async (query: string) =>
        (await (await app.request(`/api/chorus-hosts/health${query}`)).json()) as ChorusHostsHealth;

      const all = await read('');
      expect(checked).toEqual([]);
      expect(all.ok).toBe(true);
      expect(all.projects.map((p) => [p.projectId, p.on])).toEqual([
        ['on', true],
        ['off', false],
      ]);
      expect(all.projects[0]).toMatchObject({ label: 'On', remote: 'kingdom:k.example' });
      expect(all.projects[1]?.reason).toBe('the chorus is not enabled');

      const fresh = await read('?fresh=1');
      expect(checked).toEqual(['on']);
      expect(fresh.projects).toHaveLength(2);

      const one = await read('?project=off&fresh=1');
      expect(one.projects.map((p) => p.projectId)).toEqual(['off']);
      expect(checked).toEqual(['on']);

      const missing = await app.request('/api/chorus-hosts/health?project=nope');
      expect(missing.status).toBe(404);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
