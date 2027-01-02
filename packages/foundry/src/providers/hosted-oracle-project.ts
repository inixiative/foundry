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
  oracleResourceKind,
  oracleResultSchemas,
} from '@inixiative/integrations/contracts';
import {
  type ParsedSignetDescription,
  type SignetClient,
  SignetHttpError,
} from '@inixiative/signet';
import type { FoundryConfig } from '../viewer/config';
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
  | { readonly reason: string; readonly fix?: string; readonly target?: undefined };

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

export type OracleErrorStatus = 403 | 409 | 429 | 502 | 503 | 504;

export type OracleRunOutcome =
  | { readonly ok: true; readonly result: OracleJobCreateResult }
  | { readonly ok: false; readonly status: OracleErrorStatus; readonly error: string };

const grantInKingdom =
  'Open the project in Kingdom and grant this Foundry access to its Oracle integration.';

const defaultTimeoutMs = 15_000;

interface OracleOperationGrant {
  readonly handle: OracleSignetHandle;
  readonly integrationId: string;
  readonly resourceId: string;
}

const errorMessageOf = (error: unknown): string => {
  if (error instanceof SignetHttpError) {
    return error.refusalMessage ?? error.detail ?? `Kingdom refused Oracle call (${error.status})`;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'Kingdom did not answer in time';
  }
  return String((error as Error)?.message ?? error).slice(0, 300);
};

const httpStatusOf = (error: unknown): OracleErrorStatus => {
  if (error instanceof SignetHttpError) {
    if (error.status === 401 || error.status === 403) return 403;
    if (error.status === 409) return 409;
    if (error.status === 429) return 429;
    if (error.status === 504) return 504;
    return 502;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 504;
  }
  return 502;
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
      reason: 'this Foundry is no longer connected to its Kingdom',
      fix: 'Pair this Foundry with Kingdom again in Settings → Kingdom.',
    };
  const id = kingdomIntegrationId(integration);
  const connection = connections?.get(id);
  const { host } = new URL(integration.url);
  if (connection?.isRevoked)
    return {
      reason: `Kingdom (${host}) disconnected this Foundry`,
      fix: 'Pair this Foundry with Kingdom again in Settings → Kingdom.',
    };
  if (!connection?.reached)
    return {
      reason: `Kingdom (${host}) can't be reached`,
      fix: 'Check your internet connection. Oracle status returns once Kingdom reconnects.',
    };
  if (!connection.hasOracleGrant(link.projectId))
    return {
      reason: "Kingdom has not granted this Foundry access to this project's Oracle",
      fix: grantInKingdom,
    };
  return {
    target: {
      endpoint: `kingdom:${host}`,
      kingdomProjectId: link.projectId,
      fetchSignets: () => fetchSignets(integration),
    },
  };
}

async function resolveOracleGrants(
  target: HostedOracleTarget,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{
  readonly grants: Partial<Record<OracleOperation, OracleOperationGrant>>;
  readonly errors: string[];
}> {
  const handles = await target.fetchSignets();
  const grants: Partial<Record<OracleOperation, OracleOperationGrant>> = {};
  const errors: string[] = [];

  const described = await Promise.all(
    handles.map(async (handle) => {
      try {
        const description = await handle.describe({ signal, timeoutMs });
        return { handle, description };
      } catch (error) {
        errors.push(errorMessageOf(error));
        return null;
      }
    }),
  );

  const pick = (
    handle: OracleSignetHandle,
    description: ParsedSignetDescription,
    operation: OracleOperation,
  ) => {
    if (grants[operation]) return;
    const resource = description.operations
      .find((op) => op.key === operation)
      ?.resources.find(
        (candidate) =>
          candidate.kind === oracleResourceKind && candidate.externalId === target.kingdomProjectId,
      );
    if (resource) {
      grants[operation] = {
        handle,
        integrationId: resource.integrationId,
        resourceId: resource.id,
      };
    }
  };

  for (const entry of described) {
    if (!entry) continue;
    pick(entry.handle, entry.description, 'progress.read');
    pick(entry.handle, entry.description, 'appraisal.read');
    pick(entry.handle, entry.description, 'jobs.create');
  }

  return { grants, errors };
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
  if (!targetOrReason.target) {
    return {
      on: false,
      reason: targetOrReason.reason,
      ...(targetOrReason.fix ? { fix: targetOrReason.fix } : {}),
    };
  }
  const { target } = targetOrReason;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);

  let resolved: Awaited<ReturnType<typeof resolveOracleGrants>>;
  try {
    resolved = await resolveOracleGrants(target, signal, timeoutMs);
  } catch (error) {
    return {
      on: false,
      reason: `Could not load Kingdom Signets: ${errorMessageOf(error)}`,
    };
  }

  const { grants, errors } = resolved;
  if (!grants['progress.read'] && !grants['appraisal.read'] && !grants['jobs.create']) {
    const [firstError] = errors;
    if (firstError) {
      return { on: false, reason: firstError };
    }
    return {
      on: false,
      reason: "Kingdom has not granted this Foundry access to this project's Oracle",
      fix: grantInKingdom,
    };
  }

  const callErrors: string[] = [];
  const [progress, appraisal] = await Promise.all([
    grants['progress.read']
      ? executeOracleOp(grants['progress.read'], 'progress.read', signal, timeoutMs).catch(
          (error) => {
            callErrors.push(`progress.read: ${errorMessageOf(error)}`);
            return null;
          },
        )
      : Promise.resolve(null),
    grants['appraisal.read']
      ? executeOracleOp(grants['appraisal.read'], 'appraisal.read', signal, timeoutMs).catch(
          (error) => {
            callErrors.push(`appraisal.read: ${errorMessageOf(error)}`);
            return null;
          },
        )
      : Promise.resolve(null),
  ]);

  return {
    on: true,
    endpoint: target.endpoint,
    canRun: Boolean(grants['jobs.create']),
    progress,
    appraisal,
    ...(callErrors.length ? { errors: callErrors } : {}),
  };
}

/** Triggers `jobs.create` in Kingdom via this Foundry's held Signet(s). */
export async function triggerHostedOracleRun(
  targetOrReason: OracleTargetOrReason,
  options: { readonly timeoutMs?: number } = {},
): Promise<OracleRunOutcome> {
  if (!targetOrReason.target) {
    return { ok: false, status: 403, error: targetOrReason.reason };
  }
  const { target } = targetOrReason;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);

  let resolved: Awaited<ReturnType<typeof resolveOracleGrants>>;
  try {
    resolved = await resolveOracleGrants(target, signal, timeoutMs);
  } catch (error) {
    return { ok: false, status: httpStatusOf(error), error: errorMessageOf(error) };
  }

  const grant = resolved.grants['jobs.create'];
  if (!grant) {
    return {
      ok: false,
      status: 403,
      error:
        resolved.errors[0] ??
        'Kingdom has not granted this Foundry permission to start Oracle runs for this project.',
    };
  }

  try {
    const result = await executeOracleOp(grant, 'jobs.create', signal, timeoutMs);
    return { ok: true, result };
  } catch (error) {
    return { ok: false, status: httpStatusOf(error), error: errorMessageOf(error) };
  }
}
