/**
 * @atlas
 * @kind service
 * @partOf feature:wardens
 */
import { separatedKey } from '@inixiative/field-map';
import type { SignetClient } from '@inixiative/signet';
import type { FoundryConfig } from '../viewer/config';
import type { HostedProjectTarget, NoWardens } from './chorus-remotes';
import {
  type KingdomInstallationConnections,
  type KingdomIntegration,
  kingdomIntegrationId,
  selectKingdomIntegration,
} from './kingdom-installation-connection';

const runSetup =
  'Open the project in Kingdom, run its editor setup command in this folder, then start a new thread.';

export const noWardensForFolder: NoWardens = {
  reason: "this folder isn't connected to a Chorus",
  fix: runSetup,
};

/** The hosted Chorus a project's Wardens run on, or why it has none and what to do, read live. */
export function hostedChorusProject(
  {
    config,
    connections,
    fetchSignets,
  }: {
    readonly config: Pick<FoundryConfig, 'projects' | 'kingdomIntegrations'>;
    readonly connections: KingdomInstallationConnections | undefined;
    readonly fetchSignets: (integration: KingdomIntegration) => Promise<readonly SignetClient[]>;
  },
  projectId: string,
): HostedProjectTarget | NoWardens {
  const project = config.projects[projectId];
  const link = project?.kingdomProject;
  if (project?.chorus?.enabled !== true)
    return { reason: 'Wardens are not turned on for this project', fix: runSetup };
  if (!link)
    return { reason: "this project isn't connected to its Kingdom project", fix: runSetup };
  const integration = (() => {
    try {
      return selectKingdomIntegration(config.kingdomIntegrations, link.kingdom);
    } catch {
      return undefined;
    }
  })();
  if (!integration)
    return { reason: 'this Foundry is no longer connected to its Kingdom', fix: runSetup };
  const id = kingdomIntegrationId(integration);
  const connection = connections?.get(id);
  const { host } = new URL(integration.url);
  if (connection?.isRevoked)
    return { reason: `Kingdom (${host}) disconnected this Foundry`, fix: runSetup };
  if (!connection?.reached)
    return {
      reason: `Kingdom (${host}) can't be reached`,
      fix: 'Check your internet connection. The Wardens come back on their own.',
    };
  if (!connection.hasChorusGrant(link))
    return { reason: "Kingdom has not granted this Foundry the project's Chorus", fix: runSetup };
  return {
    key: separatedKey(id, integration.url, integration.signetId, link.chorusId ?? ''),
    endpoint: `kingdom:${host}`,
    kingdomProjectId: link.projectId,
    chorusId: link.chorusId,
    fetchSignets: () => fetchSignets(integration),
  };
}
