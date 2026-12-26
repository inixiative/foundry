/**
 * @atlas
 * @kind transformer
 * @partOf feature:viewer, feature:wardens
 */
import type { SystemActivity } from '@inixiative/foundry-core';
import type { ChorusHostState, ProjectChorusStatus } from '../providers/chorus-remotes';
import { chorusHostActivity } from './system-activity';

/** A project's hosted Chorus host: its state as the strip says it (`chorusHostActivity`), and its own report. */
export interface ChorusHostHealth
  extends Pick<ChorusHostState, 'held' | 'expected' | 'reason' | 'rosterRevision'> {
  readonly state: SystemActivity['state'];
  readonly summary: string;
  readonly status: ChorusHostState['status'] | 'not-open';
}

export interface ProjectChorusHealth {
  readonly projectId: string;
  readonly label: string;
  /** `chorus.enabled` in this machine's project settings. */
  readonly enabled: boolean;
  readonly on: boolean;
  /** Why the project has no Wardens, when it has none. */
  readonly reason?: string;
  /** What to do about it. */
  readonly fix?: string;
  /** Where its hosted Chorus is reached (`kingdom:<host>`). */
  readonly remote?: string;
  readonly host?: ChorusHostHealth;
  /** The status strip's `state`, not the host's own `status`. */
  readonly state: SystemActivity['state'];
  /** Not failed or degraded: starting and resting are healthy. */
  readonly ok: boolean;
}

export interface ChorusHostsHealth {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly projects: readonly ProjectChorusHealth[];
}

const isHealthy = (state: SystemActivity['state']) => state !== 'failed' && state !== 'degraded';

/** Every project's chorus health: whether it has Wardens, and its hosted Chorus host as last reported. */
export function chorusHostsHealth(
  projects: ReadonlyArray<{ projectId: string; label: string; status: ProjectChorusStatus }>,
  hosts: Readonly<Record<string, ChorusHostState>> | undefined,
  now = new Date(),
): ChorusHostsHealth {
  const health = projects.map(({ projectId, label, status }): ProjectChorusHealth => {
    const base = {
      projectId,
      label,
      enabled: status.enabled,
      on: status.on,
      ...(status.reason ? { reason: status.reason } : {}),
      ...(status.fix ? { fix: status.fix } : {}),
      ...(status.remote ? { remote: status.remote } : {}),
    };
    if (!status.on) return { ...base, state: 'idle', ok: true };
    const own = hosts?.[projectId];
    // A host not touched yet rests until someone works in the project, as a closed one does.
    const activity = chorusHostActivity(
      projectId,
      label,
      own ?? { status: 'closed', held: 0, expected: 0, remote: status.remote ?? '' },
    );
    const host: ChorusHostHealth = {
      state: activity.state,
      summary: activity.summary,
      status: own?.status ?? 'not-open',
      held: own?.held ?? 0,
      expected: own?.expected ?? 0,
      ...(own?.reason ? { reason: own.reason } : {}),
      ...(own?.rosterRevision ? { rosterRevision: own.rosterRevision } : {}),
    };
    return { ...base, host, state: host.state, ok: isHealthy(host.state) };
  });
  return {
    ok: health.every((project) => project.ok),
    checkedAt: now.toISOString(),
    projects: health,
  };
}
