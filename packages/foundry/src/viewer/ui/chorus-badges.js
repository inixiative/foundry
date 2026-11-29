/**
 * @atlas
 * @kind component
 * @partOf feature:threadTree, feature:wardens
 */
/**
 * Beside the thread list's scope chip: the project's chorus as one dot, the worst state of its
 * Warden hosts (`useChorusStatus`), and a `dev` badge while the project is in dev mode, amber when a
 * dev Chorus serving it is failed or degraded. Nothing shows for a project whose chorus is off and
 * not in dev mode. The thread header carries the labelled version (`chorus-pill.js`).
 */

import { useChorusStatus } from './chorus-status.js';
import { html } from './lib.js';
import { STRIP_DOT } from './system-strip.js';

const devTitle = (remote, failing) => {
  if (!remote) return 'Dev mode is on for this project.';
  if (failing) return `Dev mode: the dev Chorus at ${remote} is failed or degraded.`;
  return `Dev mode: Wardens run on the dev Chorus at ${remote}.`;
};

export function ChorusBadges({ projectId }) {
  const status = useChorusStatus(projectId);
  if (!status) return null;
  const { on, dev, state, hosts, remote, devRemote, failing } = status;
  const title = [...hosts.map((host) => host.summary), remote ? `Served by ${remote}` : null]
    .filter(Boolean)
    .join('\n');
  return html`
    ${
      on
        ? html`<span class="system-strip-dot sidebar-chorus-dot" data-tone=${STRIP_DOT[state]}
            role="img" aria-label=${`Chorus ${state}`} title=${title || 'Chorus resting'}></span>`
        : null
    }
    ${
      dev
        ? html`<span class="chorus-dev-badge ${failing ? 'chorus-dev-badge--failing' : ''}"
            title=${devTitle(devRemote, failing)}>dev</span>`
        : null
    }
  `;
}
