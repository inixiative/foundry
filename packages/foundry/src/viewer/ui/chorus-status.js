/**
 * @atlas
 * @kind hook
 * @partOf feature:viewer, feature:wardens
 */
/**
 * A project's chorus as the viewer knows it: its Warden hosts (Layer 1 `project-wardens:<id>`, each
 * Layer 2 lane `project-wardens:<id>:<lane>`), pushed live over /ws as activity events on every host
 * state change (`eventStream.pushActivity` in start.ts), their Wardens held of expected summed across
 * the layers not resting (`progress`), the state (Ready once one Warden is held and the login is not
 * paused, else the hosts' worst), and whether the chorus is on, dev mode and the serving Chorus from
 * `/api/projects/:id/chorus`, re-read when a host's state changes. `null` while the project is
 * unknown or its chorus is off and not in dev mode.
 */

import { useEffect, useState } from './lib.js';
import { authFetch, connected, projects, systemActivity } from './store.js';
import { RANK } from './system-strip.js';

const isProjectHost = (activity, projectId) =>
  activity.key === `project-wardens:${projectId}` ||
  activity.key.startsWith(`project-wardens:${projectId}:`);

/** The worst state of the hosts; none open, or all resting, is idle. */
const worstState = (hosts) => {
  const ranked = hosts.filter((host) => host.state in RANK);
  if (!ranked.length) return 'idle';
  return ranked.reduce(
    (worst, host) => (RANK[host.state] < RANK[worst] ? host.state : worst),
    'ready',
  );
};

export function useChorusStatus(projectId) {
  const hosts = projectId
    ? systemActivity.value.filter((activity) => isProjectHost(activity, projectId))
    : [];
  const revision = hosts.map((host) => `${host.key}=${host.state}`).join('|');
  // Every open layer's Wardens summed: one held Warden answers, so the pill reads Ready from the first.
  const open = hosts.filter((host) => host.state in RANK);
  const held = open.reduce((n, host) => n + (host.progress?.done ?? 0), 0);
  const expected = open.reduce((n, host) => n + (host.progress?.total ?? 0), 0);
  // Only a project the viewer lists has a chorus to ask about; a thread may name one it does not.
  const known = Boolean(projectId) && projects.value.some((project) => project.id === projectId);
  const [chorus, setChorus] = useState(null);
  useEffect(() => {
    if (!known) return setChorus(null);
    let live = true;
    authFetch(`/api/projects/${encodeURIComponent(projectId)}/chorus`)
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => live && setChorus(body))
      .catch(() => live && setChorus(null));
    return () => {
      live = false;
    };
  }, [projectId, known, revision]);
  const on = chorus?.chorus?.on === true;
  const dev = chorus?.dev?.on === true;
  if (!on && !dev) return null;
  const worst = worstState(hosts);
  const now = Date.now();
  const paused = hosts.some((host) => host.until !== undefined && host.until > now);
  const state = held > 0 && !paused ? 'ready' : worst;
  const remote = chorus.chorus.remote;
  // A dev Chorus serves the project when the remote is a URL, not `kingdom:<host>`.
  const devRemote = dev && remote?.startsWith('http') ? remote : undefined;
  return {
    on,
    dev,
    state,
    held,
    expected,
    hosts,
    remote,
    devRemote,
    failing: devRemote !== undefined && (worst === 'failed' || worst === 'degraded'),
    paused,
    viewerConnected: connected.value,
  };
}
