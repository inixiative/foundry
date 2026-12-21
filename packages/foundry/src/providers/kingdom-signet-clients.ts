/**
 * @atlas
 * @kind client
 * @partOf feature:wardens, integration:kingdom
 */
import { existsSync } from 'node:fs';
import {
  authorizingServerOrigin,
  heldSignetFile,
  SignetClient,
  signetCredentialFile,
} from '@inixiative/signet';
import {
  type KingdomInstallationConnections,
  type KingdomIntegration,
  kingdomInstallationPaths,
  kingdomInstallationRoot,
  kingdomIntegrationId,
} from './kingdom-installation-connection';

/**
 * The enrolled `SignetClient`s this Foundry holds for one paired Kingdom.
 * `SignetClient` is stateless and shares token-renewal locking per credential file internally.
 * Avoids network enrollment on the hot Warden path when a live installation connection already
 * maintains the local Signet files.
 */
export function makeFetchKingdomSignetClients(options: {
  readonly configDir: string;
  readonly connections: () => KingdomInstallationConnections | undefined;
}) {
  return async (integration: KingdomIntegration): Promise<readonly SignetClient[]> => {
    const origin = authorizingServerOrigin(integration.url);
    const connection = options.connections()?.get(kingdomIntegrationId(integration));
    const clients: SignetClient[] = [];
    const seen = new Set<string>();

    for (const held of connection?.signets ?? []) {
      if (seen.has(held.signetId) || !existsSync(held.credentialFile)) continue;
      seen.add(held.signetId);
      clients.push(new SignetClient(origin, held.credentialFile, held.signetId));
    }

    if (!seen.has(integration.signetId)) {
      const { directory } = kingdomInstallationPaths(options.configDir, origin);
      const localFile = signetCredentialFile(directory, integration.signetId);
      if (existsSync(localFile)) {
        clients.push(new SignetClient(origin, localFile, integration.signetId));
      } else if (!connection) {
        const enrolled = await heldSignetFile(
          kingdomInstallationRoot(options.configDir),
          origin,
          integration.signetId,
        );
        clients.push(new SignetClient(origin, enrolled, integration.signetId));
      }
    }

    return clients;
  };
}
