/**
 * @atlas
 * @kind component
 * @partOf feature:threadTree, feature:wardens
 */
/**
 * Beside the thread list's scope chip: the project's chorus as one dot, its hosted Chorus host's
 * state (`useChorusStatus`). Nothing shows for a project whose chorus is off. The thread header
 * carries the labelled version (`chorus-pill.js`).
 */

import { useChorusStatus } from './chorus-status.js';
import { html } from './lib.js';
import { STRIP_DOT } from './system-strip.js';

export function ChorusBadges({ projectId }) {
  const status = useChorusStatus(projectId);
  if (!status) return null;
  const { state, hosts, remote } = status;
  const title = [...hosts.map((host) => host.summary), remote ? `Served by ${remote}` : null]
    .filter(Boolean)
    .join('\n');
  return html`<span class="system-strip-dot sidebar-chorus-dot" data-tone=${STRIP_DOT[state]}
    role="img" aria-label=${`Chorus ${state}`} title=${title || 'Chorus resting'}></span>`;
}
