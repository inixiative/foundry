/**
 * @atlas
 * @kind hook
 * @partOf feature:viewer, feature:wardens
 */
/**
 * A project's chorus as the viewer knows it: its hosted Chorus host (`chorus-host:<id>`), pushed
 * live over /ws as an activity event on every host state change (`eventStream.pushActivity` in
 * start.ts), its Wardens held of expected (`progress`), the state (Ready once one Warden is held,
 * else the host's), and whether the chorus is on and who serves it from
 * `/api/projects/:id/chorus`, re-read when the host's state changes. `null` while the project is
 * unknown or its chorus is off.
 */

import { useEffect, useState } from './lib.js';
import { authFetch, connected, projects, systemActivity } from './store.js';
import { RANK } from './system-strip.js';

export function useChorusStatus(projectId) {
  const host = systemActivity.value.find((activity) => activity.key === `chorus-host:${projectId}`);
  // A resting host is not in the strip's ranks: it holds nothing to count.
  const open = host && host.state in RANK;
  const held = open ? (host.progress?.done ?? 0) : 0;
  const expected = open ? (host.progress?.total ?? 0) : 0;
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
  }, [projectId, known, host?.state]);
  const on = chorus?.chorus?.on === true;
  if (!on) return null;
  // One held Warden answers, so the pill reads Ready from the first.
  const state = held > 0 ? 'ready' : open ? host.state : 'idle';
  const remote = chorus.chorus.remote ?? chorus.host?.remote;
  return { on, state, held, expected, host, remote, viewerConnected: connected.value };
}
