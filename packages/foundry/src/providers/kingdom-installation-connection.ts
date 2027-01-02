/**
 * @atlas
 * @kind service
 * @partOf integration:kingdom
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  chorusResourceKind,
  oracleResourceKind,
  type ThreadEntry,
} from '@inixiative/integrations/contracts';
import {
  ThreadHostExtension,
  type ThreadHostExtensionOptions,
  type ThreadSubscription,
} from '@inixiative/integrations/providers/foundry/threadHostExtension';
import {
  authorizingServerOrigin,
  type HeldSignet,
  type HostedSignet,
  type HostedSignetRequest,
  holdInstallationSignets,
  type InstallationSnapshot,
  InstallationSocket,
  type InstallationSocketOptions,
  installationDirectory,
  installationPaths,
  type SignetGrant,
  type ViewerHandlers,
} from '@inixiative/signet';
import { z } from 'zod';
import { ownerKeySchema } from './kingdom-client';

/** One Kingdom integration this Foundry was paired as: the owner it belongs to and the Signet it was granted. */
export const kingdomIntegrationSchema = z
  .object({
    url: z.string().transform(authorizingServerOrigin),
    integrationId: z.string().uuid(),
    owner: ownerKeySchema,
    signetId: z.string().uuid(),
  })
  .strict();
export type KingdomIntegration = z.input<typeof kingdomIntegrationSchema>;

/** Stable id of a paired Kingdom, derived from its natural key (API origin + owner); survives re-pairing. */
export const kingdomIntegrationId = (integration: { url: string; owner: string }) =>
  createHash('sha256')
    .update(`${authorizingServerOrigin(integration.url)} ${integration.owner}`)
    .digest('hex')
    .slice(0, 12);

/** Every paired Kingdom, at most once per Kingdom + owner, integration and Signet. */
export const kingdomIntegrationsSchema = z
  .array(kingdomIntegrationSchema)
  .superRefine((integrations, context) => {
    const unique = (values: string[]) => new Set(values).size === values.length;
    if (!unique(integrations.map(kingdomIntegrationId)))
      context.addIssue({
        code: 'custom',
        message:
          'Each Kingdom owner may be paired once; pair again with --replace instead of adding a second integration',
      });
    if (!unique(integrations.map((integration) => integration.integrationId)))
      context.addIssue({ code: 'custom', message: 'Each Kingdom integration may be paired once' });
    if (!unique(integrations.map((integration) => integration.signetId)))
      context.addIssue({ code: 'custom', message: 'Each Kingdom Signet may be paired once' });
  });

/** Operator-facing: names the paired Kingdoms to choose from; safe to print. */
export class KingdomSelectionError extends Error {}

/** The paired Kingdom a selector names: its id or its API origin; without a selector, the only one paired. */
export function selectKingdomIntegration<T extends { url: string; owner: string }>(
  integrations: readonly T[] | undefined,
  selector?: string,
): T {
  const origin = (() => {
    try {
      return selector ? authorizingServerOrigin(selector) : undefined;
    } catch {
      return undefined;
    }
  })();
  const candidates = (integrations ?? []).filter(
    (integration) =>
      !selector ||
      kingdomIntegrationId(integration) === selector ||
      authorizingServerOrigin(integration.url) === origin,
  );
  if (candidates.length === 1) return candidates[0]!;
  if (!candidates.length)
    throw new KingdomSelectionError(
      selector
        ? `No paired Kingdom matches ${selector}. Run bun run kingdom status to list them.`
        : 'Pair this Foundry with Kingdom first: bun run kingdom pair',
    );
  throw new KingdomSelectionError(
    `Several Kingdoms are paired${selector ? ` at ${selector}` : ''}; choose one with --kingdom ID (bun run kingdom status lists them).`,
  );
}

/** Where this Foundry keeps its Installation keys and Signets: one directory per Kingdom under it. */
export const kingdomInstallationRoot = (configDir: string) => resolve(configDir, 'kingdom');

/** The Installation directory and key for one Kingdom, created on first use. */
export const kingdomInstallation = (configDir: string, url: string) =>
  installationDirectory(kingdomInstallationRoot(configDir), url);

/** Where the Installation for one Kingdom lives, without creating anything. */
export const kingdomInstallationPaths = (configDir: string, url: string) =>
  installationPaths(kingdomInstallationRoot(configDir), url);

/** `connected` when every paired Kingdom is, `unavailable` when any is not, `disconnected` when none is paired. */
export const overallStatus = (integrations: readonly { status: string }[]) =>
  !integrations.length
    ? ('disconnected' as const)
    : integrations.every((integration) => integration.status === 'connected')
      ? ('connected' as const)
      : ('unavailable' as const);

type SocketOptions = Pick<
  InstallationSocketOptions,
  'pingMs' | 'pollMs' | 'retryBaseMs' | 'retryMaxMs' | 'authTimeoutMs'
>;
export interface KingdomInstallationOptions {
  configDir: string;
  sessionCount: () => number;
  /** Fired whenever what this connection authorizes may have changed. */
  onChange?: () => void;
  socket?: SocketOptions;
  /** How long a snapshot still counts as current with the line down: from the drop, or from a newer polled one. */
  staleAfterMs?: number;
  /** How long `start` waits for the first snapshot. */
  firstContactMs?: number;
  warn?: (message: string) => void;
  /**
   * Conversations this Foundry hosts (docs/reference/CONVERSATIONS.md §4): the handlers Kingdom's
   * relayed frames reach, bound before the sockets start (`serveThreads`).
   */
  host?: ThreadHostExtensionOptions;
  /** This Foundry's viewer, served to whoever a paired Kingdom lets open it (`serveViewer`). */
  viewer?: ViewerHandlers;
  /** Kingdom URLs that may not open the viewer, read when a socket starts. */
  viewerRefused?: () => readonly string[];
  /**
   * A snapshot from one Kingdom arrived: the Signets issued on this Foundry's integrations may have
   * changed. Read them across every paired Kingdom (`KingdomInstallationConnections.hostedSignets`),
   * never from one alone: a member another Kingdom lists is not revoked by this one's snapshot.
   */
  onHostedChanged?: () => void;
}

/** A member's live view this host pushes, with the line it is pushed on. */
export type HeldThreadSubscription = ThreadSubscription & {
  /** Push one entry already filtered to this member's view; false when the subscription is gone. */
  append(entry: ThreadEntry): boolean;
};

/**
 * This Foundry's live line to one Kingdom, as its Installation. Kingdom pushes a snapshot of the
 * Signets the Foundry's integrations hold; each one keeps the local Signet files in step (later
 * grants enrolled, revoked ones dropped). The Kingdom authorizes this Foundry while its snapshot is
 * current and still lists the Signet of at least one integration paired here.
 */
export class KingdomInstallationConnection {
  readonly url: string;
  private integrations = new Map<string, z.output<typeof kingdomIntegrationSchema>>();
  private socket: InstallationSocket | null = null;
  private threadHost: ThreadHostExtension | null = null;
  /** `at`: when what it says was last known to hold, its arrival or the line dropping after it. */
  private snapshot: { at: number; signetIds: Set<string> } | null = null;
  /** The line that brought `snapshot` is still up; false for one a poll brought. */
  private lineUp = false;
  private latest: InstallationSnapshot | null = null;
  private held: HeldSignet[] = [];
  private holding: Promise<void> = Promise.resolve();
  private pairing = 0;
  private revoked = false;
  private firstContact: PromiseWithResolvers<void> = Promise.withResolvers<void>();
  /** Snapshot entries already reported unreadable, so a Kingdom ahead of this package warns once. */
  private reported = new Set<string>();
  private droppedHosted: ReadonlySet<string> = new Set();
  private unreadHosted = true;
  constructor(
    url: string,
    integrations: readonly KingdomIntegration[],
    private options: KingdomInstallationOptions,
  ) {
    this.url = authorizingServerOrigin(url);
    for (const integration of integrations) this.setIntegration(integration);
  }
  /** Whether Kingdom currently authorizes this Foundry through any integration paired here. */
  get connected() {
    return [...this.integrations.values()].some((integration) => this.holds(integration.signetId));
  }
  /** Whether Kingdom currently lists this Signet for this Installation. */
  holds(signetId: string) {
    return this.isCurrent && !!this.snapshot?.signetIds.has(signetId);
  }
  get isRevoked() {
    return this.revoked;
  }
  /** The Signets this Foundry holds an enrollment for at this Kingdom, as of the last snapshot. */
  get signets(): readonly HeldSignet[] {
    return this.held;
  }
  /** What Kingdom's latest snapshot says this Signet reaches; nothing until a snapshot arrives. */
  grantsOf(signetId: string): readonly SignetGrant[] {
    return this.latest?.signets.find((signet) => signet.signetId === signetId)?.resources ?? [];
  }
  /** Whether this connection has what Kingdom last said of this Foundry; nothing is kept once it is disconnected. */
  get reached(): boolean {
    return this.latest !== null;
  }
  /** Where a request this Foundry made stands in Kingdom, as of the last snapshot. */
  inquiryStatus(inquiryId: string) {
    return this.latest?.inquiries.find((inquiry) => inquiry.id === inquiryId)?.status;
  }
  /** The grant of the Chorus with this resource id: its Kingdom project and the Signet holding it. */
  chorusGrant(chorusId: string): { projectId: string; signetId: string } | undefined {
    for (const signet of this.latest?.signets ?? [])
      for (const grant of signet.resources)
        if (
          grant.resourceModel === 'IntegrationResource' &&
          grant.kind === chorusResourceKind &&
          grant.integrationResourceId === chorusId &&
          grant.externalId
        )
          return { projectId: grant.externalId, signetId: signet.signetId };
    return undefined;
  }
  /**
   * Whether Kingdom's latest snapshot grants this Foundry the project's Chorus: the one with
   * `chorusId`, or any of the project's when the link names none.
   */
  hasChorusGrant({ projectId, chorusId }: { projectId: string; chorusId?: string }): boolean {
    return (this.latest?.signets ?? []).some((signet) =>
      signet.resources.some(
        (grant) =>
          (grant.resourceModel === 'IntegrationResource' &&
            grant.kind === chorusResourceKind &&
            grant.externalId === projectId &&
            (!chorusId || grant.integrationResourceId === chorusId)) ||
          (grant.resourceModel === 'Integration' &&
            grant.kind === chorusResourceKind &&
            (!grant.projectId || grant.projectId === projectId)),
      ),
    );
  }
  /** Whether Kingdom's latest snapshot grants this Foundry access to the project's Oracle. */
  hasOracleGrant(projectId: string): boolean {
    return (this.latest?.signets ?? []).some((signet) =>
      signet.resources.some(
        (grant) =>
          (grant.resourceModel === 'IntegrationResource' &&
            grant.kind === oracleResourceKind &&
            grant.externalId === projectId) ||
          (grant.resourceModel === 'Integration' &&
            grant.kind === oracleResourceKind &&
            (!grant.projectId || grant.projectId === projectId)),
      ),
    );
  }
  /** The Signets issued on this Foundry's integrations at this Kingdom, as of the last snapshot. */
  get hostedSignets(): readonly HostedSignet[] {
    return this.latest?.hostedSignets ?? [];
  }
  /** Parties asking to join this Foundry's threads at this Kingdom, as of the last snapshot. */
  get signetRequests(): readonly HostedSignetRequest[] {
    return this.latest?.hostedSignetRequests ?? [];
  }
  /** Hosted Signets the latest snapshot couldn't read: they are not gone. */
  get hostedDropped(): ReadonlySet<string> {
    return this.droppedHosted;
  }
  /** Whether this Kingdom may list Signets the host doesn't know of: no snapshot yet, or one it couldn't read all of. */
  get hostedUnread(): boolean {
    return this.unreadHosted || this.droppedHosted.size > 0;
  }
  /** The members' live views this host is pushing through this Kingdom. */
  threadSubscriptions(): HeldThreadSubscription[] {
    const threadHost = this.threadHost;
    if (!threadHost) return [];
    return threadHost.threadSubscriptions().map((subscription) => ({
      ...subscription,
      append: (entry) => threadHost.appendThread(subscription.subscriptionId, entry),
    }));
  }
  all() {
    return [...this.integrations.values()];
  }
  setIntegration(integration: KingdomIntegration) {
    const parsed = kingdomIntegrationSchema.parse(integration);
    if (parsed.url !== this.url) throw Error('Integration belongs to another Kingdom');
    this.integrations.set(kingdomIntegrationId(parsed), parsed);
    if (this.revoked) {
      // Paired again after Kingdom disconnected it: the next `start` opens a new socket.
      this.revoked = false;
      this.firstContact = Promise.withResolvers<void>();
    }
    this.rehold();
  }
  removeIntegration(id: string) {
    this.integrations.delete(id);
    this.rehold();
  }
  check(): Promise<void> {
    return this.connected
      ? Promise.resolve()
      : Promise.reject(Error(`Kingdom ${this.url} does not currently authorize this Foundry`));
  }
  /** Opens the socket; resolves once the first snapshot authorizes this Foundry, rejects if it does not in time. */
  async start(): Promise<void> {
    const { keyFile } = await kingdomInstallation(this.options.configDir, this.url);
    if (!this.socket && !this.revoked) {
      this.threadHost = this.options.host ? new ThreadHostExtension(this.options.host) : null;
      this.socket = new InstallationSocket({
        url: this.url,
        keyFile,
        sessionCount: this.options.sessionCount,
        ...this.options.socket,
        ...(this.threadHost ? { extensions: [this.threadHost] } : {}),
        viewer: this.options.viewer,
        viewerServing: !this.options.viewerRefused?.().includes(this.url),
        onSnapshot: (snapshot) => this.receive(snapshot),
        onDisconnected: () => this.lineDropped(),
        onRevoked: () => {
          this.revoked = true;
          this.socket = null;
          this.threadHost = null;
          this.firstContact.resolve();
          // Its members went with it.
          this.latest = null;
          this.snapshot = null;
          this.unreadHosted = false;
          this.droppedHosted = new Set();
          this.options.onHostedChanged?.();
          this.changed();
        },
        onError: (error) => this.warn(`[Kingdom] ${this.url}: ${(error as Error).message}`),
      });
      this.socket.start();
    }
    const timeout = Bun.sleep(this.options.firstContactMs ?? 5_000);
    await Promise.race([this.firstContact.promise, timeout]);
    await this.check();
  }
  stop(): void {
    this.socket?.close();
    this.socket = null;
    this.threadHost = null;
    this.snapshot = null;
  }
  /** Start or stop answering this Kingdom's requests for the viewer. */
  serveViewer(serving: boolean) {
    this.socket?.serveViewer(serving);
  }
  /** Holds off dropping Signet files while a pairing collects one this connection does not know yet. */
  async whilePairing<T>(pair: () => Promise<T>): Promise<T> {
    this.pairing++;
    try {
      return await pair();
    } finally {
      this.pairing--;
    }
  }
  /** Whether what Kingdom last said still counts, whatever it lists. */
  get isCurrent(): boolean {
    if (!this.snapshot || this.revoked) return false;
    return this.lineUp || Date.now() - this.snapshot.at <= (this.options.staleAfterMs ?? 150_000);
  }
  private lineDropped() {
    // why: signet reports every failed reconnect as a disconnect too, and those must not renew the snapshot
    if (!this.lineUp) return;
    this.lineUp = false;
    if (this.snapshot) this.snapshot.at = Date.now();
  }
  private async receive(snapshot: InstallationSnapshot) {
    const lastHosted = [
      ...this.hostedSignets.map((signet) => signet.signetId),
      ...this.droppedHosted,
    ];
    this.latest = snapshot;
    this.snapshot = {
      at: Date.now(),
      signetIds: new Set(snapshot.signets.map((signet) => signet.signetId)),
    };
    this.lineUp = !!this.socket?.connected;
    // Read per entry (signet 0.5): what this package can't read is reported once, never the snapshot.
    for (const dropped of snapshot.dropped) {
      const key = `${dropped.list}|${dropped.id ?? dropped.index}|${dropped.reason}`;
      if (this.reported.has(key)) continue;
      this.reported.add(key);
      this.warn(
        `[Kingdom] ${this.url} snapshot entry ${dropped.list}[${dropped.index}]${dropped.id ? ` (${dropped.id})` : ''} unreadable: ${dropped.reason}`,
      );
    }
    // A hosted Signet this package couldn't read is not gone; a missing list (a Kingdom before
    // conversations), or an entry with no id, says nothing about anyone it listed before.
    const dropped = snapshot.dropped.filter((entry) => entry.list === 'hostedSignets');
    this.unreadHosted = dropped.some((entry) => entry.index === -1 || !entry.id);
    this.droppedHosted = new Set([
      ...dropped.flatMap((entry) => entry.id ?? []),
      ...(this.unreadHosted ? lastHosted : []),
    ]);
    try {
      this.options.onHostedChanged?.();
    } catch (error) {
      this.warn(`[Kingdom] ${this.url} hosted Signets not applied: ${(error as Error).message}`);
    }
    await this.hold();
    this.firstContact.resolve();
    this.changed();
  }
  private rehold() {
    if (this.latest) void this.hold().then(() => this.changed());
  }
  /**
   * Holds every Signet Kingdom lists for this installation (enrolling when this key has no current
   * enrollment). Kingdom lists only Signets issued to an integration paired with this key; a
   * Signet has no integration of its own to filter on.
   */
  private hold(): Promise<void> {
    this.holding = this.holding.then(async () => {
      const snapshot = this.latest;
      if (!snapshot || this.pairing || !this.socket) return;
      try {
        const { keyFile, directory } = await kingdomInstallation(this.options.configDir, this.url);
        this.held = await holdInstallationSignets(this.url, keyFile, directory, snapshot.signets);
      } catch (error) {
        this.warn(`[Kingdom] ${this.url} Signets not refreshed: ${(error as Error).message}`);
      }
    });
    return this.holding;
  }
  private changed() {
    this.options.onChange?.();
  }
  private warn(message: string) {
    (this.options.warn ?? console.warn)(message);
  }
}

/**
 * Every paired Kingdom, one Installation connection per Kingdom URL. Each keeps its own socket, so
 * one Kingdom refusing or unreachable never stops another. Ids are paired-Kingdom ids (URL + owner).
 */
export class KingdomInstallationConnections {
  private connections = new Map<string, KingdomInstallationConnection>();
  private changeListeners = new Set<() => void>();
  constructor(
    integrations: readonly KingdomIntegration[],
    private options: KingdomInstallationOptions,
  ) {
    const baseOnChange = options.onChange;
    // Keep one shared options object so `serveThreads()` and `serveViewer()` mutations reach every connection.
    this.options = {
      ...options,
      onChange: () => {
        baseOnChange?.();
        for (const listener of this.changeListeners) listener();
      },
    };
    for (const integration of kingdomIntegrationsSchema.parse(integrations))
      this.connectionFor(integration.url).setIntegration(integration);
  }
  /** Subscribe to Kingdom authorization/grant snapshot changes across all paired Kingdoms. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }
  /** Number of paired Kingdom integrations. */
  get size() {
    return this.all().reduce((count, connection) => count + connection.all().length, 0);
  }
  all(): KingdomInstallationConnection[] {
    return [...this.connections.values()];
  }
  /** The connection to the Kingdom at `url`. */
  at(url: string): KingdomInstallationConnection | undefined {
    return this.connections.get(authorizingServerOrigin(url));
  }
  /** The connection that carries the paired Kingdom with this id. */
  get(id: string): KingdomInstallationConnection | undefined {
    return this.all().find((connection) =>
      connection.all().some((integration) => kingdomIntegrationId(integration) === id),
    );
  }
  /** What the Signet of the paired Kingdom with this id reaches, as Kingdom last listed it. */
  grants(id: string): readonly SignetGrant[] {
    const connection = this.get(id);
    const integration = connection
      ?.all()
      .find((candidate) => kingdomIntegrationId(candidate) === id);
    return integration ? (connection?.grantsOf(integration.signetId) ?? []) : [];
  }
  /** Whether Kingdom currently lists the Signet of the paired Kingdom with this id. */
  connected(id: string) {
    const connection = this.get(id);
    const integration = connection
      ?.all()
      .find((candidate) => kingdomIntegrationId(candidate) === id);
    return !!integration && !!connection?.holds(integration.signetId);
  }
  /** True while no Kingdom is paired, or at least one paired Kingdom authorizes this Foundry. */
  get authorized() {
    return !this.size || this.all().some((connection) => connection.connected);
  }
  async check(): Promise<void> {
    if (!this.authorized) throw Error('No paired Kingdom authorizes this Foundry');
  }
  /** Starts every connection concurrently. Resolves to the paired-Kingdom ids that failed first contact. */
  async start(): Promise<string[]> {
    const connections = this.all();
    const results = await Promise.allSettled(connections.map((connection) => connection.start()));
    return connections
      .filter((_, index) => results[index]!.status === 'rejected')
      .flatMap((connection) => connection.all().map(kingdomIntegrationId));
  }
  /** Connects a newly saved integration, replacing the paired Kingdom with the same id. */
  async set(integration: KingdomIntegration): Promise<KingdomInstallationConnection> {
    const id = kingdomIntegrationId(integration);
    const previous = this.get(id);
    if (previous && previous.url !== authorizingServerOrigin(integration.url)) this.remove(id);
    const connection = this.connectionFor(integration.url);
    connection.setIntegration(integration);
    await connection.start().catch(() => {});
    return connection;
  }
  remove(id: string): void {
    const connection = this.get(id);
    if (!connection) return;
    connection.removeIntegration(id);
    if (!connection.all().length) {
      connection.stop();
      this.connections.delete(connection.url);
      // Its members went with it.
      this.options.onHostedChanged?.();
    }
    this.options.onChange?.();
  }
  /**
   * Serve the conversations this Foundry hosts on every Installation socket (bound before `start`;
   * a socket already open takes them on its next connect).
   */
  serveThreads(
    host: ThreadHostExtensionOptions,
    onHosted: (hosted: readonly HostedSignet[], dropped: ReadonlySet<string>) => void,
  ) {
    this.options.host = host;
    // Every Kingdom's snapshot is read together: the union of what they list and couldn't read.
    this.options.onHostedChanged = () =>
      onHosted(
        this.hostedSignets(),
        new Set(this.all().flatMap((connection) => [...connection.hostedDropped])),
      );
  }
  /**
   * Serve this Foundry's viewer on every Installation socket whose Kingdom is not in `refused`
   * (bound before `start`, as `serveThreads` is).
   */
  serveViewer(viewer: ViewerHandlers, refused: () => readonly string[]) {
    this.options.viewer = viewer;
    this.options.viewerRefused = refused;
  }
  /** The owner changed whether the Kingdom at `url` may open the viewer. */
  setViewerServing(url: string, serving: boolean) {
    this.at(url)?.serveViewer(serving);
  }
  /** Every Signet issued on this Foundry's integrations, across paired Kingdoms. */
  hostedSignets(): HostedSignet[] {
    return this.all().flatMap((connection) => [...connection.hostedSignets]);
  }
  /** Whether any paired Kingdom may list Signets the host doesn't know of. */
  hostedUnread(): boolean {
    return this.all().some((connection) => connection.hostedUnread);
  }
  /** Every member's live view this host is pushing, across paired Kingdoms. */
  threadSubscriptions(): HeldThreadSubscription[] {
    return this.all().flatMap((connection) => connection.threadSubscriptions());
  }
  /** Runs a pairing against `url` without the live connection dropping the Signet it collects. */
  whilePairing<T>(url: string, pair: () => Promise<T>): Promise<T> {
    const connection = this.at(url);
    return connection ? connection.whilePairing(pair) : pair();
  }
  stop(): void {
    for (const connection of this.all()) connection.stop();
  }
  private connectionFor(url: string) {
    const origin = authorizingServerOrigin(url);
    let connection = this.connections.get(origin);
    if (!connection) {
      connection = new KingdomInstallationConnection(origin, [], this.options);
      this.connections.set(origin, connection);
    }
    return connection;
  }
}
