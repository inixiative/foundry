/**
 * @atlas
 * @kind service
 * @partOf integration:kingdom
 */
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
  authorizingServerOrigin,
  cancelInstallationInquiry,
  installationInquiries,
  requestEntitlementChange,
} from '@inixiative/signet';
import type { RegisteredResource, RequestedOwner } from '@inixiative/signet/contracts';
import { z } from 'zod';
import { listWorktrees, normalizePath } from '../git/worktree';
import { type ConfigStore, createProject, type ProjectSettingsConfig } from '../viewer/config';
import { installationNameOf } from './kingdom-cli';
import { ownerKeySchema } from './kingdom-client';
import {
  type KingdomInstallationConnection,
  type KingdomInstallationConnections,
  kingdomInstallationPaths,
  kingdomIntegrationId,
} from './kingdom-installation-connection';
import { disconnectKingdom } from './kingdom-pairing';
import type { KingdomPairings } from './kingdom-pairings';
import { shownError } from './shown-error';

export const chorusLinkInputSchema = z
  .object({
    /** The folder whose threads get the Chorus's Wardens. */
    path: z.string().max(500).refine(isAbsolute, 'path must be absolute'),
    /** The Chorus, by its Kingdom resource id. */
    chorusId: z.uuid(),
    /** Who this Foundry belongs to in Kingdom: an owner key, its user left empty for whoever approves. */
    owner: ownerKeySchema,
    url: z.string().transform(authorizingServerOrigin),
  })
  .strict();
type ChorusLinkInput = z.output<typeof chorusLinkInputSchema>;
/** What a caller sends: this Foundry's default Kingdom when it names no `url`. */
export type ChorusLinkAsk = Omit<z.input<typeof chorusLinkInputSchema>, 'url'> & {
  readonly url?: string;
};

export type ChorusLinkState =
  | { readonly state: 'linked'; readonly projectId: string }
  | { readonly state: 'review'; readonly review: string; readonly reviewCode?: string }
  | { readonly state: 'failed'; readonly error: string };

const ownerParts = (key: string) => {
  const [ownerModel, , organizationId, spaceId] = key.split(':');
  return { ownerModel: ownerModel as RequestedOwner['ownerModel'], organizationId, spaceId };
};

const requestedOwner = (key: string): RequestedOwner => {
  const { ownerModel, organizationId, spaceId } = ownerParts(key);
  return {
    ownerModel,
    ...(organizationId ? { organization: organizationId } : {}),
    ...(spaceId ? { spaceId } : {}),
  };
};

/** Whether a paired owner is the one asked for, whichever person it is. */
const isOwner = (paired: string, asked: string) =>
  JSON.stringify(ownerParts(paired)) === JSON.stringify(ownerParts(asked));

/**
 * Gives a folder on this machine its Chorus: Kingdom grants this Foundry that one Chorus (a pairing,
 * or one more grant on the pairing it already has with that owner), a person approves it there, and
 * the folder is registered, linked and switched on. One at a time; the last asked wins.
 */
export function makeChorusLinks({
  store,
  configDir,
  connections,
  pairings,
  onLinked,
}: {
  readonly store: ConfigStore;
  readonly configDir: string;
  readonly connections: KingdomInstallationConnections;
  readonly pairings: KingdomPairings;
  readonly onLinked: (projectId: string, projects: Record<string, ProjectSettingsConfig>) => void;
}) {
  let asked:
    | {
        readonly key: string;
        state: ChorusLinkState;
        readonly expiresAt?: string;
        readonly cancel: () => Promise<void>;
      }
    | undefined;

  /** Resolves once a Kingdom snapshot makes `done` true. */
  const until = (done: () => boolean) =>
    new Promise<void>((resolve) => {
      if (done()) return resolve();
      const stop = connections.onChange(() => {
        if (!done()) return;
        stop();
        resolve();
      });
    });

  const failed = (error: unknown): ChorusLinkState => ({
    state: 'failed',
    error: shownError(error, 'Kingdom did not approve this Foundry. Run setup again to ask.'),
  });

  const linkGranted = async (input: ChorusLinkInput): Promise<ChorusLinkState | undefined> => {
    const connection = connections.at(input.url);
    const grant = connection?.chorusGrant(input.chorusId);
    if (!connection || !grant) return undefined;
    const paired = connection.all();
    const holder = paired.find(({ signetId }) => signetId === grant.signetId) ?? paired[0]!;
    const main = (await listWorktrees(input.path)).find((worktree) => worktree.isMain);
    const root = normalizePath(main?.path ?? input.path);
    let projectId = '';
    const next = await store.update((draft) => {
      const project =
        Object.values(draft.projects).find(({ path }) => normalizePath(path) === root) ??
        createProject(root);
      projectId = project.id;
      draft.projects[projectId] = {
        ...project,
        kingdomProject: {
          kingdom: kingdomIntegrationId(holder),
          projectId: grant.projectId,
          chorusId: input.chorusId,
        },
        chorus: { ...project.chorus, enabled: true },
      };
    });
    onLinked(projectId, next.projects);
    return { state: 'linked', projectId };
  };

  const linkApproved = async (input: ChorusLinkInput) => {
    const linked = await linkGranted(input);
    if (!linked)
      throw Error('Kingdom approved this Foundry without the Chorus. Run setup again to ask.');
    return linked;
  };

  const pair = async (
    input: ChorusLinkInput,
    resources: RegisteredResource[],
    replace?: string,
  ) => {
    await pairings.cancel();
    const { review, paired } = await pairings.start({
      url: input.url,
      name: installationNameOf(await store.load()),
      owner: requestedOwner(input.owner),
      resources,
      ...(replace ? { replace } : {}),
    });
    return {
      review: { review: review.review, reviewCode: review.reviewCode },
      decided: paired.then(async ({ signetId }) => {
        await until(() => !!connections.at(input.url)?.holds(signetId));
        return linkApproved(input);
      }),
      cancel: () => pairings.cancel(),
    };
  };

  const askForMore = async (
    input: ChorusLinkInput,
    resources: RegisteredResource[],
    connection: KingdomInstallationConnection,
    signetId: string,
  ) => {
    const { keyFile } = kingdomInstallationPaths(configDir, input.url);
    // why: Kingdom keeps one open ask per Signet, and one left by an earlier run would refuse this one.
    const { inquiries } = await installationInquiries(input.url, keyFile);
    for (const open of inquiries)
      if (
        open.type === 'changeEntitlements' &&
        open.signetId === signetId &&
        (open.status === 'sent' || open.status === 'changesRequested')
      )
        await cancelInstallationInquiry(input.url, keyFile, open.id);
    const { inquiryId, reviewUrl, expiresAt } = await requestEntitlementChange(input.url, keyFile, {
      signetId,
      add: resources,
    });
    let isWithdrawn = false;
    const status = () => connection.inquiryStatus(inquiryId);
    const isDeclined = () => isWithdrawn || status() === 'denied' || status() === 'canceled';
    return {
      review: { review: reviewUrl },
      ...(expiresAt ? { expiresAt } : {}),
      decided: until(
        () => status() === 'approved' || isDeclined() || !!connection.chorusGrant(input.chorusId),
      ).then(() => {
        if (isDeclined()) throw Error('The request was declined in Kingdom.');
        return linkApproved(input);
      }),
      cancel: async () => {
        isWithdrawn = true;
        await cancelInstallationInquiry(input.url, keyFile, inquiryId).catch(() => {});
      },
    };
  };

  /** The connection to this Kingdom once it answers; none when this Foundry is not paired there. */
  const reach = async (url: string) => {
    const connection = connections.at(url);
    await connection?.start().catch(() => {});
    if (!connection?.isRevoked) {
      if (connection && !connection.reached)
        throw Error(`Kingdom can't be reached at ${url}. Check your internet connection.`);
      return connection;
    }
    for (const integration of connection.all()) {
      const id = kingdomIntegrationId(integration);
      await disconnectKingdom(store, configDir, id);
      connections.remove(id);
    }
    return undefined;
  };

  return {
    /** How the last ask stands; none since this Foundry started. */
    get state(): ChorusLinkState | undefined {
      return asked?.state;
    },
    /** Links the folder now when Kingdom already grants the Chorus, else asks and waits for a person. */
    async link(input: ChorusLinkInput): Promise<ChorusLinkState> {
      if (!existsSync(input.path)) throw Error(`There is no folder at ${input.path}`);
      const key = JSON.stringify(input);
      if (asked?.state.state === 'review') {
        const isExpired = !!asked.expiresAt && Date.parse(asked.expiresAt) <= Date.now();
        if (asked.key === key && !isExpired) return asked.state;
        await asked.cancel();
      }
      asked = undefined;
      const connection = await reach(input.url);
      const linked = await linkGranted(input);
      if (linked) return linked;
      const resources: RegisteredResource[] = [
        {
          resourceModel: 'IntegrationResource',
          integrationResourceId: input.chorusId,
          operations: { full: true },
        },
      ];
      const paired = connection?.all().find(({ owner }) => isOwner(owner, input.owner));
      // why: a Signet removed in Kingdom can't be changed, so that owner is paired again in its place.
      const { review, decided, ...rest } =
        connection && paired && connection.holds(paired.signetId)
          ? await askForMore(input, resources, connection, paired.signetId)
          : await pair(input, resources, paired && kingdomIntegrationId(paired));
      const mine = { ...rest, key, state: { state: 'review', ...review } as ChorusLinkState };
      asked = mine;
      void decided.catch(failed).then((state) => {
        mine.state = state;
      });
      return mine.state;
    },
  };
}
