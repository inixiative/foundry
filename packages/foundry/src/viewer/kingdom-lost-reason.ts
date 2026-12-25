/**
 * @atlas
 * @kind helper
 * @partOf feature:viewer
 */
import type { KingdomInstallationConnection } from '../providers/kingdom-installation-connection';

/** Why no paired Kingdom lets this Foundry run, and what the person can do. */
export const kingdomLostReason = (
  kingdoms: readonly Pick<KingdomInstallationConnection, 'url' | 'isRevoked' | 'isCurrent'>[],
): string => {
  const hosts = kingdoms.map(({ url }) => new URL(url).host).join(', ');
  return kingdoms.every(({ isRevoked, isCurrent }) => isRevoked || isCurrent)
    ? `Kingdom (${hosts}) no longer lets this Foundry run. Open the project in Kingdom and run its editor setup command again`
    : `Kingdom (${hosts}) can't be reached, so Foundry can't run. Check your internet connection and send your message again`;
};
