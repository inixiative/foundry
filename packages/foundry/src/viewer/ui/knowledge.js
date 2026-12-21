/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
/**
 * A project's Knowledge and Wardens page: whether the project's threads have Wardens, why not, and
 * its hosted Chorus as last reported (`/api/projects/:id/chorus`), with the project's Kingdoms
 * (`/about`). Oracle builds a project's topics and its hosted Chorus runs the Wardens; Foundry only
 * asks it.
 */

import { html, useEffect, useState } from './lib.js';
import { navigate } from './route.js';
import { activeProjectId, projectPage, projects } from './store.js';

function useJson(url) {
  const [value, setValue] = useState(undefined);
  useEffect(() => {
    let live = true;
    setValue(undefined);
    fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((body) => live && setValue(body));
    return () => {
      live = false;
    };
  }, [url]);
  return value;
}

export function KnowledgePage() {
  const projectId = activeProjectId.value;
  const project = projects.value.find((p) => p.id === projectId);
  const name = project?.label ?? projectId;
  const id = encodeURIComponent(projectId);
  const body = useJson(`/api/projects/${id}/chorus`);
  const about = useJson(`/api/projects/${id}/about`);
  const chorus = body?.chorus;
  const host = body?.host;
  const kingdoms = about?.kingdoms ?? [];

  return html`<section class="knowledge" aria-label=${`${name}: Knowledge and Wardens`}>
    <header class="ph-head">
      <button type="button" class="proj-btn" onClick=${() => {
        projectPage.value = 'home';
      }}>‹ ${name}</button>
      <h2>Knowledge and Wardens</h2>
      <span class="ph-meta">Oracle builds ${name}'s topics; its hosted Chorus runs the Wardens, reached through Kingdom</span>
    </header>
    ${body === undefined ? html`<div class="ph-meta">Reading the Wardens…</div>` : null}
    <div class="know">
      ${
        chorus
          ? html`<p>${chorus.on ? 'Wardens are on: the hosted Chorus serves this project.' : `No Wardens run${chorus.reason ? `: ${chorus.reason}` : ''}.`}</p>`
          : body === null
            ? html`<p class="kwarn">The Wardens could not be read.</p>`
            : null
      }
      ${
        host
          ? html`<p class="rp-dim">Chorus host: ${host.status}${host.reason ? ` (${host.reason})` : ''}; ${host.held} of ${host.expected} Wardens ready${host.wardensDown?.length ? `; down: ${host.wardensDown.join(', ')}` : ''}.</p>`
          : null
      }
      <div>Kingdom: <b>${about === undefined ? '…' : kingdoms.length ? kingdoms.join(', ') : 'not linked'}</b></div>
      <button type="button" class="proj-btn" onClick=${() => navigate(`/projects/${id}/settings/chorus`)}>Wardens settings</button>
    </div>
  </section>`;
}
