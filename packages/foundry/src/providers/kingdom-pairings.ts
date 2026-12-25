/**
 * @atlas
 * @kind service
 * @partOf integration:kingdom
 */
import type { ConfigStore } from '../viewer/config';
import type {
  KingdomInstallationConnections,
  KingdomIntegration,
} from './kingdom-installation-connection';
import {
  type KingdomReview,
  type PairKingdomIntegration,
  pairKingdomIntegration,
  withdrawKingdomRegistration,
} from './kingdom-pairing';
import { shownError } from './shown-error';

type PairingRequest = Pick<
  PairKingdomIntegration,
  'url' | 'name' | 'organization' | 'owner' | 'resources' | 'replace'
>;

type Pairing = {
  readonly url: string;
  readonly replace?: string;
  readonly controller: AbortController;
  review?: KingdomReview;
  waiting?: string;
};

export type KingdomPairings = ReturnType<typeof makeKingdomPairings>;

/**
 * This Foundry's one pairing at a time, run in the background: Kingdom shows a review code, a person
 * approves it there, and the pairing completes and connects on its own.
 */
export function makeKingdomPairings({
  store,
  configDir,
  connections,
}: {
  readonly store: ConfigStore;
  readonly configDir: string;
  readonly connections: KingdomInstallationConnections;
}) {
  let current: Pairing | undefined;
  let failure: string | undefined;

  const finish = (pairing: Pairing) => {
    if (current !== pairing) return false;
    current = undefined;
    return true;
  };

  return {
    get current(): Readonly<Pairing> | undefined {
      return current;
    },
    /** Why the last pairing, or canceling it, did not complete. */
    get failure() {
      return failure;
    },
    clearFailure() {
      failure = undefined;
    },
    /** Asks Kingdom for a review. Resolves once a person can open it; `paired` settles when they decide. */
    async start(
      request: PairingRequest,
    ): Promise<{ review: KingdomReview; paired: Promise<KingdomIntegration> }> {
      const pairing: Pairing = {
        url: request.url,
        ...(request.replace ? { replace: request.replace } : {}),
        controller: new AbortController(),
      };
      current = pairing;
      failure = undefined;
      const reviewed = Promise.withResolvers<KingdomReview>();
      const paired = pairKingdomIntegration(store, configDir, {
        ...request,
        signal: pairing.controller.signal,
        around: (url, pair) => connections.whilePairing(url, pair),
        onReview: (review) => {
          pairing.review = review;
          reviewed.resolve(review);
        },
        onWaiting: (message) => {
          pairing.waiting = message;
        },
      }).then(
        async ({ settings }) => {
          // The review is over once Kingdom approved: never show its code beside the live connection.
          finish(pairing);
          await connections.set(settings).catch((error) => {
            failure = shownError(error, 'Paired, but the connection to Kingdom did not start.');
          });
          return settings;
        },
        (error) => {
          if (finish(pairing) && pairing.review)
            failure = shownError(
              error,
              'Pairing did not complete. Check the Foundry in Kingdom and pair again.',
            );
          reviewed.reject(error);
          throw error;
        },
      );
      // why: a caller that only shows the review never awaits the decision.
      paired.catch(() => {});
      return { review: await reviewed.promise, paired };
    },
    /** Stops waiting and withdraws the request in Kingdom, so a later approval mints nothing. */
    async cancel() {
      const pairing = current;
      if (!pairing) return;
      pairing.controller.abort(Error('Pairing canceled'));
      finish(pairing);
      await withdrawKingdomRegistration(configDir, pairing.url).catch((error) => {
        failure = shownError(
          error,
          'Pairing canceled, but Kingdom could not withdraw the request; decline it in Kingdom.',
        );
      });
    },
  };
}
