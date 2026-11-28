/**
 * @atlas
 * @kind component
 * @partOf feature:viewer, feature:wardens
 */
/**
 * The thread header's Chorus pill, beside the participant counts: a feather (the chorus symbol), a status dot and
 * one word (Ready, Loading, Degraded, Not connected, Paused, Resting), from the project's Warden hosts
 * as they are pushed live (`useChorusStatus`). Hovering lists Layer 1 and each Layer 2 lane with its
 * own state, who serves the chorus, and dev mode. While the viewer's own socket is down nothing it
 * shows is current, so it says Not connected. Nothing shows for a thread whose project's chorus is
 * off and not in dev mode.
 */

import { useChorusStatus } from './chorus-status.js';
import { html } from './lib.js';
import { STRIP_DOT } from './system-strip.js';

const LABEL = {
  ready: 'Ready',
  working: 'Loading',
  degraded: 'Degraded',
  failed: 'Not connected',
  idle: 'Resting',
};

const layerName = (host, projectId) => {
  const lane = host.key.slice(`project-wardens:${projectId}`.length + 1);
  return lane ? `Layer 2 · ${lane}` : 'Layer 1';
};

const statusOf = ({ viewerConnected, paused, state }) => {
  if (!viewerConnected) return { tone: 'problem', label: 'Not connected', state: 'failed' };
  if (paused && state === 'idle') return { tone: 'attention', label: 'Paused', state: 'paused' };
  return { tone: STRIP_DOT[state], label: LABEL[state], state };
};

export function ChorusPill({ projectId }) {
  const chorus = useChorusStatus(projectId);
  if (!chorus) return null;
  const { tone, label, state } = statusOf(chorus);
  const hosts = chorus.hosts
    .slice()
    .sort((a, b) => a.key.length - b.key.length || a.key.localeCompare(b.key));
  return html`<span class="band-pill band-chorus band-pop" tabindex="0" data-chorus=${state}
      aria-label=${`Chorus ${label}${chorus.dev ? ', dev mode' : ''}`}>
    <span class="band-glyph" aria-hidden="true">🪶</span>
    <span class="system-strip-dot band-chorus-dot" data-tone=${tone} aria-hidden="true"></span>${label}
    ${chorus.dev ? html`<span class="chorus-dev-badge ${chorus.failing ? 'chorus-dev-badge--failing' : ''}">dev</span>` : null}
    <span class="band-popover" role="tooltip">
      <span class="band-pop-head">Chorus · ${label}</span>
      ${
        chorus.viewerConnected
          ? null
          : html`<span class="band-pop-row"><b>Viewer</b><span>lost its connection to Foundry; reconnecting</span><i>offline</i></span>`
      }
      ${
        hosts.length
          ? hosts.map(
              (host) =>
                html`<span key=${host.key} class="band-pop-row"><b>${layerName(host, projectId)}</b><span>${host.summary}</span><i>${LABEL[host.state] ?? host.state}</i></span>`,
            )
          : html`<span class="band-pop-row"><b>Wardens</b><span>Not started yet; they start when someone works in the project.</span><i>Resting</i></span>`
      }
      ${chorus.remote ? html`<span class="band-pop-row"><b>Served by</b><span>${chorus.remote}</span><i>${chorus.remote.startsWith('kingdom:') ? 'via Kingdom' : 'direct'}</i></span>` : null}
      ${chorus.dev ? html`<span class="band-pop-row"><b>Dev mode</b><span>${chorus.devRemote ? `Chorus reached directly at ${chorus.devRemote}, no Kingdom` : 'on for this project'}</span><i>dev</i></span>` : null}
    </span>
  </span>`;
}
