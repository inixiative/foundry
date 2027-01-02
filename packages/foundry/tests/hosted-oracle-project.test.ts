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
import { RequestRefusedError } from '../src/viewer/request-refused-error';
import { respondToRouteError } from '../src/viewer/respond-to-route-error';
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

function makeHandle(options: {
  id?: string;
  ops: readonly string[];
  describe?: OracleSignetHandle['describe'];
  execute?: OracleSignetHandle['execute'];
}): { handle: OracleSignetHandle; calls: Array<{ operation: string; input: unknown }> } {
  const calls: Array<{ operation: string; input: unknown }> = [];
  const handleSignetId = options.id ?? signetId;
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
    signetId: handleSignetId,
    describe:
      options.describe ??
      (async () => ({
        signetId: handleSignetId,
        name: 'Foundry Pair',
        expiresAt: null,
        lifecycle: 'ongoing',
        taskId: null,
        currentRevision: 1,
        remainingRequests: null,
        dropped: [],
        operations: options.ops.map((key) => ({ key, name: key, resources })),
      })),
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
  }): KingdomInstallationConnections =>
    ({
      get: (id: string) =>
        id === pairedId
          ? {
              isRevoked: Boolean(state.revoked),
              reached: state.reached ?? true,
            }
          : undefined,
    }) as unknown as KingdomInstallationConnections;

  test('resolves a linked project even when local Chorus is disabled', () => {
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
        connections: mockConnections({ reached: true }),
        fetchSignets: async () => [],
      },
      'p1',
    );
    expect(resolved.target).toMatchObject({
      endpoint: 'kingdom:api.kingdom.example',
      kingdomProjectId,
    });
  });

  test('reports 503 when Kingdom is unreachable and 403 when revoked', () => {
    const baseConfig = {
      projects: {
        p1: {
          id: 'p1',
          path: '/repo/p1',
          kingdomProject: { kingdom: pairedId, projectId: kingdomProjectId },
        },
      },
      kingdomIntegrations: [paired],
    };
    const unreachable = hostedOracleProject(
      {
        config: baseConfig,
        connections: mockConnections({ reached: false }),
        fetchSignets: async () => [],
      },
      'p1',
    );
    expect(unreachable).toMatchObject({ status: 503 });

    const revoked = hostedOracleProject(
      {
        config: baseConfig,
        connections: mockConnections({ revoked: true }),
        fetchSignets: async () => [],
      },
      'p1',
    );
    expect(revoked).toMatchObject({ status: 403 });
  });
});

describe('fetchHostedOracleSnapshot & triggerHostedOracleRun', () => {
  const targetWith = (...handles: OracleSignetHandle[]): { target: HostedOracleTarget } => ({
    target: {
      endpoint: 'kingdom:api.kingdom.example',
      kingdomProjectId,
      fetchSignets: async () => handles,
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

  test('degrades cleanly when only appraisal.read is granted and surfaces describe errors from sibling Signets', async () => {
    const broken = makeHandle({
      id: '01a26fed-1d96-7a18-a189-f460ef67f890',
      ops: [],
      describe: async () => {
        throw new SignetHttpError(503, 'upstream unavailable');
      },
    });
    const working = makeHandle({ ops: ['appraisal.read'] });
    const snapshot = await fetchHostedOracleSnapshot(targetWith(broken.handle, working.handle));
    expect(snapshot.on).toBe(true);
    if (!snapshot.on) return;
    expect(snapshot.canRun).toBe(false);
    expect(snapshot.progress).toBeNull();
    expect(snapshot.appraisal).toEqual(sampleAppraisal);
    expect(snapshot.errors).toEqual(['upstream unavailable']);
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

  test('triggers jobs.create when granted and throws RequestRefusedError with accurate status on failure', async () => {
    const { handle, calls } = makeHandle({ ops: ['jobs.create'] });
    const result = await triggerHostedOracleRun(targetWith(handle));
    expect(result.triggered).toBe(true);
    expect(calls).toEqual([{ operation: 'jobs.create', input: { resourceId: oracleResourceId } }]);

    const readOnly = makeHandle({ ops: ['progress.read'] });
    await expect(triggerHostedOracleRun(targetWith(readOnly.handle))).rejects.toMatchObject({
      status: 403,
    });

    const throttled = makeHandle({
      ops: ['jobs.create'],
      execute: async () => {
        throw new SignetHttpError(429, 'Quota exhausted');
      },
    });
    await expect(triggerHostedOracleRun(targetWith(throttled.handle))).rejects.toMatchObject({
      status: 429,
    });

    const describeDown = makeHandle({
      ops: [],
      describe: async () => {
        throw new SignetHttpError(503, 'Kingdom restarting');
      },
    });
    await expect(triggerHostedOracleRun(targetWith(describeDown.handle))).rejects.toMatchObject({
      status: 502,
    });

    const timedOut = makeHandle({
      ops: [],
      describe: async () => {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      },
    });
    await expect(triggerHostedOracleRun(targetWith(timedOut.handle))).rejects.toMatchObject({
      status: 504,
    });

    await expect(
      triggerHostedOracleRun({ status: 503, reason: "Kingdom can't be reached" }),
    ).rejects.toMatchObject({ status: 503 });
  });
});

describe('viewer Oracle routes', () => {
  const makeApp = (options: {
    oracleRead?: Parameters<typeof registerControlRoutes>[1]['oracleRead'];
    oracleRun?: Parameters<typeof registerControlRoutes>[1]['oracleRun'];
  }) => {
    const app = new Hono();
    app.onError(respondToRouteError);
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

  test('POST /api/projects/:id/oracle/run forwards RequestRefusedError status and result cleanly', async () => {
    const standalone = makeApp({});
    expect(
      (await standalone.request('/api/projects/p1/oracle/run', { method: 'POST' })).status,
    ).toBe(503);

    const refused = makeApp({
      oracleRun: async () => {
        throw new RequestRefusedError(429, 'Quota exhausted');
      },
    });
    const refusedRes = await refused.request('/api/projects/p1/oracle/run', { method: 'POST' });
    expect(refusedRes.status).toBe(429);
    expect(await refusedRes.json()).toEqual({ error: 'Quota exhausted' });

    const app = makeApp({
      oracleRun: async () => ({
        triggered: false,
        reason: 'already_running',
        jobId: null,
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
