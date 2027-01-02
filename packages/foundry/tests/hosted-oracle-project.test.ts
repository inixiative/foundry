import { describe, expect, test } from 'bun:test';
import {
  type OracleAppraisalResult,
  type OracleProgressResult,
  oracleResourceKind,
} from '@inixiative/integrations/contracts';
import { SignetHttpError } from '@inixiative/signet';
import { Hono } from 'hono';
import {
  fetchHostedOracleSnapshot,
  type HostedOracleTarget,
  hostedOracleProject,
  type OracleSignetHandle,
  triggerHostedOracleRun,
} from '../src/providers/hosted-oracle-project';
import {
  type KingdomInstallationConnections,
  kingdomIntegrationId,
} from '../src/providers/kingdom-installation-connection';
import { registerControlRoutes } from '../src/viewer/routes/control';

const kingdomProjectId = '01a22cfb-3376-7e71-9d06-46226f55040f';
const integrationId = '01a26a8c-52d0-7bf8-81cb-26731021a8aa';
const oracleResourceId = '01a26fed-1d96-7a18-a189-f460ef67f881';
const signetId = '01a26fed-1d96-7a18-a189-f460ef67f882';
const kingdomUrl = 'https://api.kingdom.example';

const sampleProgress: OracleProgressResult = {
  isRunning: false,
  lastFinishedAt: '2027-01-02T05:00:00.000Z',
  lastFinishedStatus: 'processed',
  schedule: 'nightly',
  schedulePause: null,
  documentationMerge: 'autoMerge',
  instructionsMerge: 'waitForApproval',
  tokensPerScheduledJob: 12000,
  weeks: [{ start: '2026-12-28', tokens: 24000, cachedTokens: 6000, experiments: 2 }],
  experimentCount: 2,
  lastExperimentAt: '2027-01-02T05:00:00.000Z',
  fixtureSizes: { small: 4, medium: 2, large: 1 },
  wardenRating: {
    at: '2027-01-02T05:00:00.000Z',
    tasks: 8,
    helped: 6,
    pointers: 10,
    used: 7,
  },
  wardensLiveSince: '2026-12-25T12:00:00.000Z',
  wardenWaits: null,
  automatonSetup: null,
};

const sampleAppraisal: OracleAppraisalResult = {
  summary: {
    at: '2027-01-02T06:00:00.000Z',
    sessionsAppraised: 5,
    chimes: {
      total: 12,
      spoke: 7,
      silent: 5,
      notSent: 0,
      failed: 0,
      unanswered: 0,
      helpful: 5,
      vague: 1,
      misleading: 1,
      followed: 5,
      reasonablyRejected: 1,
      ignored: 1,
      misread: 0,
    },
    corrections: {
      total: 2,
      withChime: 1,
      withoutChime: 1,
      byMissClass: {
        'knowledge-missing': 1,
        'knowledge-unrecognized': 0,
        'process-trigger-absent': 0,
        'region-too-broad': 1,
        'task-specific': 0,
      },
    },
    byCategory: {
      process: {
        regions: 1,
        chimesSpoke: 0,
        helpful: 0,
        vague: 0,
        misleading: 0,
        corrections: 0,
      },
      knowledge: {
        regions: 3,
        chimesSpoke: 7,
        helpful: 5,
        vague: 1,
        misleading: 1,
        corrections: 2,
      },
    },
  },
  regions: [
    {
      regionId: 'auth-flow',
      title: 'Auth flow',
      category: 'knowledge',
      spoke: 4,
      helpful: 3,
      vague: 0,
      misleading: 1,
      followed: 3,
      reasonablyRejected: 0,
      ignored: 1,
      misread: 0,
      corrections: 1,
    },
  ],
  recentCorrections: [
    {
      id: 'c1',
      appraisedAt: '2027-01-02T06:00:00.000Z',
      signal: 'explicit',
      missClass: 'knowledge-missing',
      regionId: 'auth-flow',
      regionTitle: 'Auth flow',
      withChime: false,
      theme: 'Signet private-project check',
    },
  ],
};

function makeHandle(options: { ops: readonly string[]; execute?: OracleSignetHandle['execute'] }): {
  handle: OracleSignetHandle;
  calls: Array<{ operation: string; input: unknown }>;
} {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const resources = [
    {
      id: oracleResourceId,
      name: 'Oracle',
      kind: oracleResourceKind,
      externalId: kingdomProjectId,
      integrationId,
      provider: 'oracle' as const,
    },
  ];
  const handle: OracleSignetHandle = {
    signetId,
    describe: async () => ({
      signetId,
      name: 'Foundry Pair',
      expiresAt: null,
      lifecycle: 'ongoing',
      taskId: null,
      currentRevision: 1,
      remainingRequests: null,
      dropped: [],
      operations: options.ops.map((key) => ({ key, name: key, resources })),
    }),
    execute:
      options.execute ??
      (async (request) => {
        calls.push({ operation: request.operation, input: request.input });
        if (request.operation === 'progress.read') {
          return { executionId: Bun.randomUUIDv7(), result: sampleProgress };
        }
        if (request.operation === 'appraisal.read') {
          return { executionId: Bun.randomUUIDv7(), result: sampleAppraisal };
        }
        return {
          executionId: Bun.randomUUIDv7(),
          result: {
            triggered: true,
            jobId: Bun.randomUUIDv7(),
            commit: 'a'.repeat(40),
            source: 'manual',
          },
        };
      }),
  };
  return { handle, calls };
}

describe('hostedOracleProject', () => {
  const paired = {
    url: kingdomUrl,
    integrationId,
    owner: 'org:1',
    signetId,
  };
  const pairedId = kingdomIntegrationId(paired);

  const mockConnections = (state: {
    revoked?: boolean;
    reached?: boolean;
    oracleGranted?: boolean;
  }): KingdomInstallationConnections =>
    ({
      get: (id: string) =>
        id === pairedId
          ? {
              isRevoked: Boolean(state.revoked),
              reached: state.reached ?? true,
              hasOracleGrant: (projectId: string) =>
                Boolean(state.oracleGranted) && projectId === kingdomProjectId,
            }
          : undefined,
    }) as unknown as KingdomInstallationConnections;

  test('resolves a linked project with an Oracle grant even when local Chorus is disabled', () => {
    const resolved = hostedOracleProject(
      {
        config: {
          projects: {
            p1: {
              id: 'p1',
              path: '/repo/p1',
              chorus: { enabled: false },
              kingdomProject: { kingdom: pairedId, projectId: kingdomProjectId },
            },
          },
          kingdomIntegrations: [paired],
        },
        connections: mockConnections({ oracleGranted: true }),
        fetchSignets: async () => [],
      },
      'p1',
    );
    expect(resolved.target).toMatchObject({
      endpoint: 'kingdom:api.kingdom.example',
      kingdomProjectId,
    });
  });

  test('explains clearly when Oracle is not granted on the paired Kingdom connection', () => {
    const resolved = hostedOracleProject(
      {
        config: {
          projects: {
            p1: {
              id: 'p1',
              path: '/repo/p1',
              kingdomProject: { kingdom: pairedId, projectId: kingdomProjectId },
            },
          },
          kingdomIntegrations: [paired],
        },
        connections: mockConnections({ oracleGranted: false }),
        fetchSignets: async () => [],
      },
      'p1',
    );
    expect(resolved.target).toBeUndefined();
    if (!resolved.target) {
      expect(resolved.reason).toContain('Oracle');
      expect(resolved.fix).toContain('Kingdom');
    }
  });
});

describe('fetchHostedOracleSnapshot & triggerHostedOracleRun', () => {
  const targetWith = (handle: OracleSignetHandle): { target: HostedOracleTarget } => ({
    target: {
      endpoint: 'kingdom:api.kingdom.example',
      kingdomProjectId,
      fetchSignets: async () => [handle],
    },
  });

  test('reads progress.read and appraisal.read via Signet execute with resourceId and exposes canRun', async () => {
    const { handle, calls } = makeHandle({
      ops: ['progress.read', 'appraisal.read', 'jobs.create'],
    });
    const snapshot = await fetchHostedOracleSnapshot(targetWith(handle));
    expect(snapshot.on).toBe(true);
    if (!snapshot.on) return;
    expect(snapshot.canRun).toBe(true);
    expect(snapshot.progress).toEqual(sampleProgress);
    expect(snapshot.appraisal).toEqual(sampleAppraisal);
    expect(snapshot.errors).toBeUndefined();
    expect(calls).toEqual([
      { operation: 'progress.read', input: { resourceId: oracleResourceId } },
      { operation: 'appraisal.read', input: { resourceId: oracleResourceId } },
    ]);
  });

  test('degrades cleanly when only appraisal.read is granted and canRun is false', async () => {
    const { handle } = makeHandle({ ops: ['appraisal.read'] });
    const snapshot = await fetchHostedOracleSnapshot(targetWith(handle));
    expect(snapshot.on).toBe(true);
    if (!snapshot.on) return;
    expect(snapshot.canRun).toBe(false);
    expect(snapshot.progress).toBeNull();
    expect(snapshot.appraisal).toEqual(sampleAppraisal);
  });

  test('rejects off-contract payloads cleanly into errors without crashing the snapshot', async () => {
    const { handle } = makeHandle({
      ops: ['progress.read', 'appraisal.read'],
      execute: async (request) => ({
        executionId: Bun.randomUUIDv7(),
        result: request.operation === 'appraisal.read' ? sampleAppraisal : { bogus: true },
      }),
    });
    const snapshot = await fetchHostedOracleSnapshot(targetWith(handle));
    expect(snapshot.on).toBe(true);
    if (!snapshot.on) return;
    expect(snapshot.progress).toBeNull();
    expect(snapshot.appraisal).toEqual(sampleAppraisal);
    expect(snapshot.errors?.[0]).toContain('progress.read');
  });

  test('triggers jobs.create when granted and maps ungranted / 429 cleanly', async () => {
    const { handle, calls } = makeHandle({ ops: ['jobs.create'] });
    const ok = await triggerHostedOracleRun(targetWith(handle));
    expect(ok.ok).toBe(true);
    expect(calls).toEqual([{ operation: 'jobs.create', input: { resourceId: oracleResourceId } }]);

    const readOnly = makeHandle({ ops: ['progress.read'] });
    const denied = await triggerHostedOracleRun(targetWith(readOnly.handle));
    expect(denied).toMatchObject({ ok: false, status: 403 });

    const throttled = makeHandle({
      ops: ['jobs.create'],
      execute: async () => {
        throw new SignetHttpError(429, 'Quota exhausted');
      },
    });
    const quota = await triggerHostedOracleRun(targetWith(throttled.handle));
    expect(quota).toMatchObject({ ok: false, status: 429 });
  });
});

describe('viewer Oracle routes', () => {
  const makeApp = (options: {
    oracleRead?: Parameters<typeof registerControlRoutes>[1]['oracleRead'];
    oracleRun?: Parameters<typeof registerControlRoutes>[1]['oracleRun'];
  }) => {
    const app = new Hono();
    const config = {
      projects: { p1: { id: 'p1', path: '/tmp/p1' } },
      sources: {},
      agents: {},
      defaults: { model: 'claude-sonnet-4-6' },
    };
    const configStore = {
      directory: '/tmp/foundry-test-oracle',
      config,
      load: async () => config,
    } as unknown as Parameters<typeof registerControlRoutes>[1]['configStore'];

    registerControlRoutes(app, {
      harness: {} as Parameters<typeof registerControlRoutes>[1]['harness'],
      actions: {} as Parameters<typeof registerControlRoutes>[1]['actions'],
      configStore,
      aiAssist: null,
      analyticsStore: null,
      actionQueue: null,
      chorusStatus: () => ({ on: false, enabled: false }),
      threadsChanged: () => {},
      ...options,
    });
    return app;
  };

  test('GET /api/projects/:id/oracle returns 404 for unknown project and 200 with no-store for known project', async () => {
    const app = makeApp({
      oracleRead: async () => ({
        on: true,
        endpoint: 'kingdom:api.kingdom.example',
        canRun: false,
        progress: sampleProgress,
        appraisal: sampleAppraisal,
      }),
    });
    expect((await app.request('/api/projects/missing/oracle')).status).toBe(404);

    const res = await app.request('/api/projects/p1/oracle');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      projectId: 'p1',
      oracle: {
        on: true,
        endpoint: 'kingdom:api.kingdom.example',
        canRun: false,
        progress: sampleProgress,
        appraisal: sampleAppraisal,
      },
    });
  });

  test('POST /api/projects/:id/oracle/run forwards status and result cleanly', async () => {
    const standalone = makeApp({});
    expect(
      (await standalone.request('/api/projects/p1/oracle/run', { method: 'POST' })).status,
    ).toBe(503);

    const app = makeApp({
      oracleRun: async () => ({
        ok: true,
        result: {
          triggered: false,
          reason: 'already_running',
          jobId: null,
        },
      }),
    });
    const res = await app.request('/api/projects/p1/oracle/run', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      projectId: 'p1',
      result: { triggered: false, reason: 'already_running', jobId: null },
    });
  });
});
