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
  /** Asks in a row that failed. */
  readonly failures: number;
  /** Touches so far: each a thread of the project starting work. */
  readonly generation: number;
  /** Where the host is reached: `kingdom:<host>`. */
  readonly remote: string;
}

/** Whether a hosted Chorus serves a project, and if not, why in plain words. */
export type ChorusServing =
  | { readonly remote: ChorusRemote }
  | { readonly reason: string; readonly remote?: undefined };

/** Whether a project's threads have Wardens: its chorus is enabled here and a hosted Chorus serves it. */
export interface ProjectChorusStatus {
  readonly on: boolean;
  /** `chorus.enabled` in this machine's project settings. */
  readonly enabled: boolean;
  /** Why it is off: not enabled, not paired, the project not linked, or no Chorus granted. */
  readonly reason?: string;
  /** Where its hosted Chorus is reached (`kingdom:<host>`), when one serves. */
  readonly remote?: string;
}

/** A project's chorus status from its setting and whether a hosted Chorus serves it. */
export function projectChorusStatus(enabled: boolean, serving: ChorusServing): ProjectChorusStatus {
  if (!enabled) return { on: false, enabled, reason: 'the chorus is not enabled for this project' };
  if (!serving.remote) return { on: false, enabled, reason: serving.reason };
  return { on: true, enabled, remote: serving.remote.endpoint };
}

/** A failed call in words, keeping a refusal's code (`unknown_project: No chorus project p`). */
const refusalReason = (outcome: {
  readonly message?: string;
  readonly refusal?: string;
}): string => {
  if (!outcome.refusal) return outcome.message ?? 'failed';
  if (!outcome.message) return outcome.refusal;
  return `${outcome.refusal}: ${outcome.message}`;
};

/** The host state Chorus reports for one project. */
const hostState = (
  activity: ChorusProjectActivityResult,
  endpoint: string,
  generation: number,
): ChorusHostState => ({
  // A degraded host serves; its down Wardens say what it can't (`wardensDown`).
  status: activity.status === 'degraded' ? 'serving' : activity.status,
  ...(activity.reason ? { reason: activity.reason } : {}),
  expected: activity.expectedWardens,
  held: activity.heldWardens,
  failures: 0,
  ...(activity.wardensDown.length ? { wardensDown: [...activity.wardensDown] } : {}),
  ...(activity.rosterRevision ? { rosterRevision: activity.rosterRevision } : {}),
  generation,
  remote: endpoint,
});

/** Whether two reports say the same thing (a failure count rising is not news). */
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
  readonly fetchSignets: Parameters<typeof makeKingdomChorusTransport>[0]['fetchSignets'];
}

/**
 * The hosted Chorus of every project, read from live settings on every ask: a project linked to a
 * paired Kingdom (`projects.<id>.kingdomProject`) whose connection holds the Chorus grant is asked
 * through Kingdom's relay (`makeKingdomChorusTransport`). `hostedProject` says why when none
 * serves. Each project's host state comes from `chorus.projectActivity`: `touch` when a thread of it
 * starts, then `status` on every poll (`poll`) and on demand (`check`), which reads without keeping
 * it warm.
 */
export function chorusRemotes(options: {
  readonly hostedProject: (projectId: string) => HostedProjectTarget | { readonly reason: string };
  readonly log?: (message: string) => void;
  readonly onHost?: (projectId: string, state: ChorusHostState) => void;
}) {
  const remotes = new Map<
    string,
    { readonly remote: ChorusRemote; readonly invalidate: () => void }
  >();
  const hosts = new Map<string, ChorusHostState>();
  let generation = 0;

  const serving = (projectId: string): ChorusServing => {
    const hosted = options.hostedProject(projectId);
    if ('reason' in hosted) return { reason: hosted.reason };
    const key = separatedKey('kingdom', hosted.key, hosted.kingdomProjectId);
    const known = remotes.get(key);
    if (known) return { remote: known.remote };
    const transportHandle = makeKingdomChorusTransport({
      endpoint: hosted.endpoint,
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

  const remote = (projectId: string): ChorusRemote | undefined => serving(projectId).remote;

  /** Records a report, telling `onHost` only when it says something new (a poll repeats itself). */
  const record = (projectId: string, state: ChorusHostState) => {
    const before = hosts.get(projectId);
    hosts.set(projectId, state);
    if (!before || !sameHostState(before, state)) options.onHost?.(projectId, state);
  };

  const ask = async (projectId: string, activity: 'touch' | 'status'): Promise<void> => {
    const chorus = remote(projectId);
    if (!chorus) return;
    const outcome = await chorus.call('chorus.projectActivity', { activity });
    const before = hosts.get(projectId);
    if (outcome.ok) {
      if (activity === 'touch') generation += 1;
      record(projectId, hostState(outcome.result, chorus.endpoint, generation));
      return;
    }
    const reason = refusalReason(outcome);
    if (before?.status !== 'failed' || before.reason !== reason)
      options.log?.(`[Chorus] ${projectId}: projectActivity ${activity} failed: ${reason}`);
    record(projectId, {
      expected: 0,
      held: 0,
      generation,
      remote: chorus.endpoint,
      status: 'failed',
      reason,
      failures: (before?.failures ?? 0) + 1,
    });
  };

  // Only a touch adds a project to the poll; a doctor's one-off ask never does.
  const activated = new Set<string>();

  const check = async (projectId: string, evenIfNotActivated = false): Promise<void> => {
    const known = hosts.get(projectId);
    const current = activated.has(projectId) && remote(projectId)?.endpoint === known?.remote;
    if (!current && !evenIfNotActivated) return;
    await ask(projectId, 'status');
  };

  return {
    remote,
    serving,
    /** Drop cached Kingdom `access/describe` grants (call when Kingdom pushes a new snapshot). */
    invalidate(): void {
      for (const entry of remotes.values()) entry.invalidate();
    },
    /** Touch the project's host (a thread of it starts) and record what it reports. */
    activate: (projectId: string) => {
      activated.add(projectId);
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
