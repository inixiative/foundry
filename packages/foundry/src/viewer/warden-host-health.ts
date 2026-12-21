/**
 * @atlas
 * @kind transformer
 * @partOf feature:viewer, feature:wardens
 */
import type { SystemActivity } from '@inixiative/foundry-core';
import type { ChorusHostState, ProjectChorusStatus } from '../providers/chorus-remotes';
import { projectHostActivity } from './system-activity';

/** A project's hosted Chorus host: its state as the strip says it (`projectHostActivity`), and its own report. */
export interface ChorusHostHealth {
  readonly state: SystemActivity['state'];
  readonly summary: string;
  readonly status: ChorusHostState['status'] | 'not-open';
  readonly held: number;
  readonly expected: number;
  readonly reason?: string;
  readonly rosterRevision?: string;
}

export interface ProjectWardenHealth {
  readonly projectId: string;
  readonly label: string;
  readonly on: boolean;
  /** Why the project has no Wardens, when it has none. */
  readonly reason?: string;
  /** Where its hosted Chorus is reached (`kingdom:<host>`). */
  readonly remote?: string;
  readonly host?: ChorusHostHealth;
  /** The status strip's `state`, not the host's own `status`. */
  readonly state: SystemActivity['state'];
  /** Not failed or degraded: starting and resting are healthy. */
  readonly ok: boolean;
}

export interface WardenHostHealth {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly projects: readonly ProjectWardenHealth[];
}

const isHealthy = (state: SystemActivity['state']) => state !== 'failed' && state !== 'degraded';

/** A host not touched yet rests until someone works in the project, as a closed one does. */
const notOpen = (label: string): ChorusHostHealth => ({
  state: 'idle',
  summary: `${label}'s Wardens are resting until someone works in the project.`,
  status: 'not-open',
  held: 0,
  expected: 0,
});

/** Every project's Warden health: whether it has Wardens, and its hosted Chorus host as last reported. */
export function wardenHostHealth(
  projects: ReadonlyArray<{ projectId: string; label: string; status: ProjectChorusStatus }>,
  hosts: Readonly<Record<string, ChorusHostState>> | undefined,
  now = new Date(),
): WardenHostHealth {
  const health = projects.map(({ projectId, label, status }): ProjectWardenHealth => {
    const base = {
      projectId,
      label,
      on: status.on,
      ...(status.reason ? { reason: status.reason } : {}),
      ...(status.remote ? { remote: status.remote } : {}),
    };
    if (!status.on) return { ...base, state: 'idle', ok: true };
    const own = hosts?.[projectId];
    const activity = own ? projectHostActivity(projectId, label, own) : undefined;
    const host: ChorusHostHealth =
      own && activity
        ? {
            state: activity.state,
            summary: activity.summary,
            status: own.status,
            held: own.held,
            expected: own.expected,
            ...(own.reason ? { reason: own.reason } : {}),
            ...(own.rosterRevision ? { rosterRevision: own.rosterRevision } : {}),
          }
        : notOpen(label);
    return { ...base, host, state: host.state, ok: isHealthy(host.state) };
  });
  return {
    ok: health.every((project) => project.ok),
    checkedAt: now.toISOString(),
    projects: health,
  };
}
