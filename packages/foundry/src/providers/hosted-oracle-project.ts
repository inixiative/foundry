/**
 * @atlas
 * @kind service
 * @partOf integration:kingdom, feature:wardens
 */
import {
  type OracleAppraisalResult,
  type OracleJobCreateResult,
  type OracleOperation,
  type OracleOperationResultOf,
  type OracleProgressResult,
  oracleOperationSchema,
  oracleResourceKind,
  oracleResultSchemas,
} from '@inixiative/integrations/contracts';
import { type SignetClient, SignetHttpError } from '@inixiative/signet';
import type { FoundryConfig } from '../viewer/config';
import { RequestRefusedError } from '../viewer/request-refused-error';
import {
  type KingdomInstallationConnections,
  type KingdomIntegration,
  kingdomIntegrationId,
  selectKingdomIntegration,
} from './kingdom-installation-connection';

export type OracleSignetHandle = Pick<SignetClient, 'signetId' | 'describe' | 'execute'>;

export interface HostedOracleTarget {
  readonly endpoint: string;
  readonly kingdomProjectId: string;
  readonly fetchSignets: () => Promise<readonly OracleSignetHandle[]>;
}

export type OracleTargetOrReason =
  | { readonly target: HostedOracleTarget }
  | {
      readonly reason: string;
      readonly fix?: string;
      readonly status: 403 | 503;
      readonly target?: undefined;
    };

export type ProjectOracleSnapshot =
  | {
      readonly on: true;
      readonly endpoint: string;
      readonly canRun: boolean;
      readonly progress: OracleProgressResult | null;
      readonly appraisal: OracleAppraisalResult | null;
      readonly errors?: readonly string[];
    }
  | { readonly on: false; readonly reason: string; readonly fix?: string };

const notGrantedMessage = "Kingdom has not granted this Foundry access to this project's Oracle";
const grantInKingdom =
  'Open the project in Kingdom and grant this Foundry access to its Oracle integration.';
const defaultTimeoutMs = 15_000;

interface OracleOperationGrant {
  readonly handle: OracleSignetHandle;
  readonly integrationId: string;
  readonly resourceId: string;
}

interface OracleCallError {
  readonly status: 403 | 409 | 429 | 502 | 504;
  readonly message: string;
}

const oracleCallError = (error: unknown): OracleCallError => {
  if (error instanceof SignetHttpError) {
    const status =
      error.status === 401 || error.status === 403
        ? 403
        : error.status === 409
          ? 409
          : error.status === 429
            ? 429
            : error.status === 504
              ? 504
              : 502;
    return {
      status,
      message:
        error.refusalMessage ?? error.detail ?? `Kingdom refused Oracle call (${error.status})`,
    };
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return { status: 504, message: 'Kingdom did not answer in time' };
  }
  return { status: 502, message: String((error as Error)?.message ?? error).slice(0, 300) };
};

/** The hosted Oracle a project reaches through Kingdom, or why it cannot, read live. */
export function hostedOracleProject(
  {
    config,
    connections,
    fetchSignets,
  }: {
    readonly config: Pick<FoundryConfig, 'projects' | 'kingdomIntegrations'>;
    readonly connections: KingdomInstallationConnections | undefined;
    readonly fetchSignets: (
      integration: KingdomIntegration,
    ) => Promise<readonly OracleSignetHandle[]>;
  },
  projectId: string,
): OracleTargetOrReason {
  const link = config.projects[projectId]?.kingdomProject;
  if (!link)
    return {
      status: 403,
      reason: "this project isn't connected to its Kingdom project",
      fix: 'Open the project in Kingdom and link this folder first.',
    };
  const integration = (() => {
    try {
      return selectKingdomIntegration(config.kingdomIntegrations, link.kingdom);
    } catch {
      return undefined;
    }
  })();
  if (!integration)
    return {
      status: 403,
      reason: 'this Foundry is no longer connected to its Kingdom',
      fix: 'Pair this Foundry with Kingdom again in Settings → Kingdom.',
    };
  const id = kingdomIntegrationId(integration);
  const connection = connections?.get(id);
  const { host } = new URL(integration.url);
  if (connection?.isRevoked)
    return {
      status: 403,
      reason: `Kingdom (${host}) disconnected this Foundry`,
      fix: 'Pair this Foundry with Kingdom again in Settings → Kingdom.',
    };
  if (!connection?.reached)
    return {
      status: 503,
      reason: `Kingdom (${host}) can't be reached`,
      fix: 'Check your internet connection. Oracle status returns once Kingdom reconnects.',
    };
  return {
    target: {
      endpoint: `kingdom:${host}`,
      kingdomProjectId: link.projectId,
      fetchSignets: () => fetchSignets(integration),
    },
  };
}

async function loadOracleGrants(
  targetOrReason: OracleTargetOrReason,
  timeoutMs: number,
): Promise<
  | {
      readonly target: HostedOracleTarget;
      readonly signal: AbortSignal;
      readonly grants: Partial<Record<OracleOperation, OracleOperationGrant>>;
      readonly describeErrors: readonly OracleCallError[];
    }
  | {
      readonly failure: {
        readonly status: 403 | 409 | 429 | 502 | 503 | 504;
        readonly reason: string;
        readonly fix?: string;
      };
    }
> {
  if (!targetOrReason.target) {
    return {
      failure: {
        status: targetOrReason.status,
        reason: targetOrReason.reason,
        ...(targetOrReason.fix ? { fix: targetOrReason.fix } : {}),
      },
    };
  }
  const { target } = targetOrReason;
  const signal = AbortSignal.timeout(timeoutMs);

  let handles: readonly OracleSignetHandle[];
  try {
    handles = await target.fetchSignets();
  } catch (error) {
    const failed = oracleCallError(error);
    return {
      failure: {
        status: failed.status,
        reason: `Could not load Kingdom Signets: ${failed.message}`,
      },
    };
  }

  const grants: Partial<Record<OracleOperation, OracleOperationGrant>> = {};
  const describeErrors: OracleCallError[] = [];

  const described = await Promise.all(
    handles.map(async (handle) => {
      try {
        return { handle, description: await handle.describe({ signal, timeoutMs }) };
      } catch (error) {
        describeErrors.push(oracleCallError(error));
        return null;
      }
    }),
  );

  for (const entry of described) {
    if (!entry) continue;
    for (const operation of oracleOperationSchema.options) {
      if (grants[operation]) continue;
      const resource = entry.description.operations
        .find((op) => op.key === operation)
        ?.resources.find(
          (candidate) =>
            candidate.kind === oracleResourceKind &&
            candidate.externalId === target.kingdomProjectId,
        );
      if (resource) {
        grants[operation] = {
          handle: entry.handle,
          integrationId: resource.integrationId,
          resourceId: resource.id,
        };
      }
    }
  }

  return { target, signal, grants, describeErrors };
}

async function executeOracleOp<O extends OracleOperation>(
  grant: OracleOperationGrant,
  operation: O,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<OracleOperationResultOf<O>> {
  const { result } = await grant.handle.execute(
    {
      integrationId: grant.integrationId,
      operation,
      input: { resourceId: grant.resourceId },
    },
    { signal, timeoutMs },
  );
  const parsed = oracleResultSchemas[operation].safeParse(result);
  if (!parsed.success) {
    throw Error(`Kingdom returned an unexpected Oracle ${operation} response`);
  }
  return parsed.data as OracleOperationResultOf<O>;
}

/** Reads `progress.read` and `appraisal.read` from Kingdom via this Foundry's held Signet(s). */
export async function fetchHostedOracleSnapshot(
  targetOrReason: OracleTargetOrReason,
  options: { readonly timeoutMs?: number } = {},
): Promise<ProjectOracleSnapshot> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const loaded = await loadOracleGrants(targetOrReason, timeoutMs);
  if ('failure' in loaded) {
    return {
      on: false,
      reason: loaded.failure.reason,
      ...(loaded.failure.fix ? { fix: loaded.failure.fix } : {}),
    };
  }

  const { target, signal, grants, describeErrors } = loaded;
  if (!grants['progress.read'] && !grants['appraisal.read'] && !grants['jobs.create']) {
    const [firstError] = describeErrors;
    if (firstError) return { on: false, reason: firstError.message };
    return { on: false, reason: notGrantedMessage, fix: grantInKingdom };
  }

  const errors: string[] = describeErrors.map((err) => err.message);
  const read = <O extends 'progress.read' | 'appraisal.read'>(
    operation: O,
  ): Promise<OracleOperationResultOf<O> | null> => {
    const grant = grants[operation];
    if (!grant) return Promise.resolve(null);
    return executeOracleOp(grant, operation, signal, timeoutMs).catch((error) => {
      errors.push(`${operation}: ${oracleCallError(error).message}`);
      return null;
    });
  };

  const [progress, appraisal] = await Promise.all([read('progress.read'), read('appraisal.read')]);

  return {
    on: true,
    endpoint: target.endpoint,
    canRun: Boolean(grants['jobs.create']),
    progress,
    appraisal,
    ...(errors.length ? { errors } : {}),
  };
}

/** Triggers `jobs.create` in Kingdom via this Foundry's held Signet(s); throws `RequestRefusedError` on refusal or upstream failure. */
export async function triggerHostedOracleRun(
  targetOrReason: OracleTargetOrReason,
  options: { readonly timeoutMs?: number } = {},
): Promise<OracleJobCreateResult> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const loaded = await loadOracleGrants(targetOrReason, timeoutMs);
  if ('failure' in loaded) {
    throw new RequestRefusedError(loaded.failure.status, loaded.failure.reason);
  }

  const grant = loaded.grants['jobs.create'];
  if (!grant) {
    const [firstError] = loaded.describeErrors;
    if (firstError) throw new RequestRefusedError(firstError.status, firstError.message);
    throw new RequestRefusedError(403, notGrantedMessage);
  }

  try {
    return await executeOracleOp(grant, 'jobs.create', loaded.signal, timeoutMs);
  } catch (error) {
    const failed = oracleCallError(error);
    throw new RequestRefusedError(failed.status, failed.message);
  }
}
