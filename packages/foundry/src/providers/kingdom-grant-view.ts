/**
 * @atlas
 * @kind service
 * @partOf integration:kingdom
 */
import { chorusResourceKind, oracleResourceKind } from '@inixiative/integrations/contracts';
import type { SignetGrant } from '@inixiative/signet';
import type { ProjectSettingsConfig } from '../viewer/config';

/** One grant a paired Kingdom gave this Foundry, as the Kingdom settings page lists it. */
export interface KingdomGrantView {
  id: string;
  /** The integration's provider (`chorus`, `claude`); absent when Kingdom names none or the grant is a whole project. */
  provider?: string;
  /** The resource kind; `project` for a whole-project grant. */
  kind: string;
  /** Every resource of the kind on the integration, not one resource. */
  everyResource: boolean;
  full: boolean;
  operations: readonly string[];
  /** The Kingdom project the grant is for, where it names one. */
  kingdomProjectId?: string;
  /** This machine's projects linked to that Kingdom project. */
  localProjects: readonly string[];
}

export function kingdomGrantView(
  grant: SignetGrant,
  projects: Readonly<Record<string, ProjectSettingsConfig>>,
): KingdomGrantView {
  const kingdomProjectId =
    grant.resourceModel !== 'IntegrationResource'
      ? grant.projectId
      : grant.kind === chorusResourceKind || grant.kind === oracleResourceKind
        ? grant.externalId
        : undefined;
  const localProjects = Object.entries(projects)
    .filter(([, project]) => project.kingdomProject?.projectId === kingdomProjectId)
    .map(([id, project]) => project.label ?? id);
  if (grant.resourceModel === 'Project')
    return {
      id: grant.id,
      kind: 'project',
      everyResource: false,
      full: true,
      operations: [],
      kingdomProjectId,
      localProjects,
    };
  return {
    id: grant.id,
    ...(grant.provider ? { provider: grant.provider } : {}),
    kind: grant.kind,
    everyResource: grant.resourceModel === 'Integration',
    full: grant.full,
    operations: grant.operations ?? [],
    ...(kingdomProjectId ? { kingdomProjectId } : {}),
    localProjects: kingdomProjectId ? localProjects : [],
  };
}
