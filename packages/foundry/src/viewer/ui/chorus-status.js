/**
 * @atlas
 * @kind hook
 * @partOf feature:viewer, feature:wardens
 */
/**
 * A project's chorus as the viewer knows it: its hosted Chorus host (`project-wardens:<id>`), pushed
 * live over /ws as an activity event on every host state change (`eventStream.pushActivity` in
 * start.ts), its Wardens held of expected (`progress`), the state (Ready once one Warden is held and
 * nothing is paused, else the host's), and whether the chorus is on and who serves it from
 * `/api/projects/:id/chorus`, re-read when the host's state changes. `null` while the project is
 * unknown or its chorus is off.
 */

import { useEffect, useState } from './lib.js';
import { authFetch, connected, projects, systemActivity } from './store.js';
import { RANK } from './system-strip.js';

const isProjectHost = (activity, projectId) => activity.key === `project-wardens:${projectId}`;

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
  // One held Warden answers, so the pill reads Ready from the first.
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
  if (!on) return null;
  const worst = worstState(hosts);
  const now = Date.now();
  const paused = hosts.some((host) => host.until !== undefined && host.until > now);
  const state = held > 0 && !paused ? 'ready' : worst;
  const remote = chorus.chorus.remote ?? chorus.host?.remote;
  return {
    on,
    state,
    held,
    expected,
    hosts,
    remote,
    paused,
    viewerConnected: connected.value,
  };
}
