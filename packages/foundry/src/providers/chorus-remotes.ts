/**
 * @atlas
 * @kind service
 * @partOf feature:wardens
 */
import { separatedKey } from '@inixiative/field-map';
import type { ChorusProjectActivityResult } from '@inixiative/integrations/contracts';
import type { ChorusRemote } from '@inixiative/integrations/providers/chorus/chorusRemote';
import { createChorusRemote } from '@inixiative/integrations/providers/chorus/services/createChorusRemote';
import { makeKingdomChorusTransport } from '@inixiative/integrations/providers/chorus/services/makeKingdomChorusTransport';
import { makeUnrefInterval } from '../ws/unref-interval';
import { unansweredCallReason } from './unanswered-call-reason';

/** A project's hosted Chorus host as `chorus.projectActivity` last reported it. */
export interface ChorusHostState {
  /** `failed`: the host did not answer, or answered failed; its Wardens are not heard until it serves. */
  readonly status: 'starting' | 'serving' | 'failed' | 'closed';
  readonly reason?: string;
  /** Wardens the host's roster names, and how many it holds ready. */
  readonly expected: number;
  readonly held: number;
  /** Wardens of a serving host that keep failing to start. */
  readonly wardensDown?: readonly string[];
  /** The roster revision the host serves. */
  readonly rosterRevision?: string;
  /** Where the host is reached: `kingdom:<host>`. */
  readonly remote: string;
}

/** Whether a project has Wardens (its chorus enabled here, a hosted Chorus serving it), and if not, why in plain words. */
export type ChorusRemoteOrReason =
  | { readonly remote: ChorusRemote }
  | (NoWardens & { readonly remote?: undefined });

/** Why there are no Wardens, as a clause, and the sentence that says what to do about it. */
export interface NoWardens {
  readonly reason: string;
  readonly fix?: string;
}

/** A message's Wardens: they are asked about it, or the thread has none. */
export type MessageWardens = 'asked' | NoWardens;

/** `ChorusRemoteOrReason` as the viewer and the doctor show it. */
export interface ProjectChorusStatus {
  readonly on: boolean;
  /** `chorus.enabled` in this machine's project settings. */
  readonly enabled: boolean;
  /** Why it is off: not enabled, not paired, the project not linked, or no Chorus granted. */
  readonly reason?: string;
  /** What to do about it. */
  readonly fix?: string;
  /** Where its hosted Chorus is reached (`kingdom:<host>`), when one serves. */
  readonly remote?: string;
}

/** A project's chorus status: whether it is served, beside its setting. */
export function projectChorusStatus(
  enabled: boolean,
  chorus: ChorusRemoteOrReason,
): ProjectChorusStatus {
  if (!chorus.remote) {
    const { reason, fix } = chorus;
    return { on: false, enabled, reason, ...(fix ? { fix } : {}) };
  }
  return { on: true, enabled, remote: chorus.remote.endpoint };
}

/** The host state Chorus reports for one project. */
const hostState = (activity: ChorusProjectActivityResult, endpoint: string): ChorusHostState => ({
  // A degraded host serves; its down Wardens say what it can't (`wardensDown`).
  status: activity.status === 'degraded' ? 'serving' : activity.status,
  ...(activity.reason ? { reason: activity.reason } : {}),
  expected: activity.expectedWardens,
  held: activity.heldWardens,
  ...(activity.wardensDown.length ? { wardensDown: [...activity.wardensDown] } : {}),
  ...(activity.rosterRevision ? { rosterRevision: activity.rosterRevision } : {}),
  remote: endpoint,
});

/** Whether two reports say the same thing. */
const sameHostState = (a: ChorusHostState, b: ChorusHostState) =>
  a.status === b.status &&
  a.reason === b.reason &&
  a.held === b.held &&
  a.expected === b.expected &&
  a.remote === b.remote &&
  (a.wardensDown ?? []).join(',') === (b.wardensDown ?? []).join(',');

export interface HostedProjectTarget {
  readonly key: string;
  readonly endpoint: string;
  readonly kingdomProjectId: string;
  /** The Chorus the project was linked to; without one, the first granted for it. */
  readonly chorusId?: string;
  readonly fetchSignets: Parameters<typeof makeKingdomChorusTransport>[0]['fetchSignets'];
}

/**
 * The hosted Chorus of every project, read from live settings on every ask: a project whose chorus is
 * enabled here, linked to a paired Kingdom (`projects.<id>.kingdomProject`) whose connection holds
 * the Chorus grant, is asked through Kingdom's relay (`makeKingdomChorusTransport`). `hostedProject`
 * says why when it has none, so a project switched off is never asked, polled or shown. Each
 * project's host state comes from `chorus.projectActivity`: `touch` when a thread of it starts, then
 * `status` on every poll (`poll`) and on demand (`check`), which reads without keeping it warm.
 */
export function chorusRemotes(options: {
  readonly hostedProject: (projectId: string) => HostedProjectTarget | NoWardens;
  readonly log?: (message: string) => void;
  readonly onHost?: (projectId: string, state: ChorusHostState) => void;
}) {
  const remotes = new Map<
    string,
    { readonly remote: ChorusRemote; readonly invalidate: () => void }
  >();
  const hosts = new Map<string, ChorusHostState>();

  const remoteOrReason = (projectId: string): ChorusRemoteOrReason => {
    const hosted = options.hostedProject(projectId);
    if ('reason' in hosted) return hosted;
    const key = separatedKey('kingdom', hosted.key, hosted.kingdomProjectId);
    const known = remotes.get(key);
    if (known) return { remote: known.remote };
    const transportHandle = makeKingdomChorusTransport({
      endpoint: hosted.endpoint,
      resourceId: hosted.chorusId,
      fetchSignets: hosted.fetchSignets,
    });
    const made = createChorusRemote({
      projectId: hosted.kingdomProjectId,
      endpoint: hosted.endpoint,
      transport: transportHandle.transport,
    });
    remotes.set(key, { remote: made, invalidate: transportHandle.invalidate });
    return { remote: made };
  };

  const remote = (projectId: string): ChorusRemote | undefined => remoteOrReason(projectId).remote;

  /** Records a report, telling `onHost` only when it says something new (a poll repeats itself). */
  const record = (projectId: string, state: ChorusHostState) => {
    const before = hosts.get(projectId);
    hosts.set(projectId, state);
    if (!before || !sameHostState(before, state)) options.onHost?.(projectId, state);
  };

  // Only a touch adds a project to the poll; a doctor's one-off ask never does.
  const activated = new Set<string>();
  const activationEpoch = new Map<string, number>();

  const ask = async (projectId: string, activity: 'touch' | 'status'): Promise<void> => {
    const chorus = remote(projectId);
    if (!chorus) return;
    const epoch = activationEpoch.get(projectId) ?? 0;
    const outcome = await chorus.call('chorus.projectActivity', { activity });
    if (activity === 'status' && (activationEpoch.get(projectId) ?? 0) !== epoch) return;
    const before = hosts.get(projectId);
    if (outcome.ok) {
      const next = hostState(outcome.result, chorus.endpoint);
      if (activity === 'status' && next.status === 'closed') activated.delete(projectId);
      record(projectId, next);
      return;
    }
    const reason = unansweredCallReason(outcome);
    if (before?.status !== 'failed' || before.reason !== reason)
      options.log?.(`[Chorus] ${projectId}: projectActivity ${activity} failed: ${reason}`);
    record(projectId, {
      expected: 0,
      held: 0,
      remote: chorus.endpoint,
      status: 'failed',
      reason,
    });
  };

  const check = async (projectId: string, evenIfNotActivated = false): Promise<void> => {
    const known = hosts.get(projectId);
    const current = activated.has(projectId) && remote(projectId)?.endpoint === known?.remote;
    if (!current && !evenIfNotActivated) return;
    await ask(projectId, 'status');
  };

  return {
    remote,
    remoteOrReason,
    /** Drop cached Kingdom `access/describe` grants (call when Kingdom pushes a new snapshot). */
    invalidate(): void {
      for (const entry of remotes.values()) entry.invalidate();
    },
    /** Touch the project's host (a thread of it starts) and record what it reports. */
    activate: (projectId: string) => {
      activated.add(projectId);
      activationEpoch.set(projectId, (activationEpoch.get(projectId) ?? 0) + 1);
      return ask(projectId, 'touch');
    },
    /**
     * Ask an activated project's host how it stands, without touching it (a poll never keeps a host
     * warm or opens one). A project no Chorus serves, or one never activated, is left alone unless
     * `evenIfNotActivated` (the doctor asking now), which never adds it to the poll.
     */
    check,
    /** `check` every activated project every `intervalMs`; returns the stop. */
    poll(intervalMs: number): () => void {
      const interval = makeUnrefInterval({
        intervalMs,
        tick: () => {
          for (const projectId of activated) void check(projectId);
        },
      });
      interval.start();
      return interval.stop;
    },
    /** Every project's last reported host state while it still points at the same hosted Chorus. */
    snapshot(): Record<string, ChorusHostState> {
      const active: Record<string, ChorusHostState> = {};
      for (const [projectId, state] of hosts) {
        const current = remote(projectId);
        if (current && current.endpoint === state.remote) active[projectId] = state;
      }
      return active;
    },
  };
}
