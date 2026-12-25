/**
 * @atlas
 * @kind helper
 * @partOf feature:viewer
 */
/** Why no paired Kingdom lets this Foundry run, and what the person can do. */
export const kingdomLostReason = (
  kingdoms: readonly { readonly url: string; readonly isRevoked: boolean }[],
): string => {
  const hosts = kingdoms.map(({ url }) => new URL(url).host).join(', ');
  return kingdoms.every(({ isRevoked }) => isRevoked)
    ? `Kingdom (${hosts}) disconnected this Foundry, so it can't run. Open the project in Kingdom and run its editor setup command again`
    : `Kingdom (${hosts}) can't be reached, so Foundry can't run. Check your internet connection and send your message again`;
};
