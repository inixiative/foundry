/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
/**
 * A project's Knowledge and Wardens page: whether the project's threads have Wardens, why not, its
 * hosted Chorus as last reported (`/api/projects/:id/chorus`), and its Oracle progress and live
 * Appraiser metrics (`/api/projects/:id/oracle`) read through Kingdom's Signet execute path.
 */

import { html, useEffect, useState } from './lib.js';
import { navigate } from './route.js';
import { activeProjectId, authFetch, projectPage, projects } from './store.js';

function useJson(url, reloadKey = 0) {
  const [value, setValue] = useState(undefined);
  useEffect(() => {
    let live = true;
    setValue(undefined);
    authFetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
      .then((body) => live && setValue(body));
    return () => {
      live = false;
    };
  }, [url, reloadKey]);
  return value;
}

const formatIso = (iso) => {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
};

const MISS_LABELS = {
  'knowledge-missing': 'Knowledge missing',
  'knowledge-unrecognized': 'Knowledge unrecognized',
  'process-trigger-absent': 'Process trigger absent',
  'region-too-broad': 'Region too broad',
  'task-specific': 'Task-specific',
};

const SCHEDULE_LABELS = {
  manual: 'Manual',
  nightly: 'Nightly',
  weekly: 'Weekly',
};

function OracleSection({ projectId }) {
  const id = encodeURIComponent(projectId);
  const [reloadKey, setReloadKey] = useState(0);
  const [running, setRunning] = useState(false);
  const [runNote, setRunNote] = useState(null);
  const body = useJson(`/api/projects/${id}/oracle`, reloadKey);
  const oracle = body?.oracle;

  const triggerRun = async () => {
    setRunning(true);
    setRunNote(null);
    try {
      const response = await authFetch(`/api/projects/${id}/oracle/run`, { method: 'POST' });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        setRunNote({ warn: true, text: payload?.error ?? `Run failed (${response.status})` });
      } else if (payload?.result?.triggered) {
        setRunNote({
          warn: false,
          text: `Oracle run started (${payload.result.commit.slice(0, 7)}).`,
        });
        setReloadKey((n) => n + 1);
      } else {
        setRunNote({
          warn: true,
          text: `Oracle run did not start (${payload?.result?.reason ?? 'unavailable'}).`,
        });
      }
    } catch {
      setRunNote({ warn: true, text: 'Could not reach Foundry to start Oracle.' });
    } finally {
      setRunning(false);
    }
  };

  if (body === undefined) {
    return html`<section class="ph-box oracle-panel">
      <h4>Oracle & Appraiser</h4>
      <div class="ph-meta">Reading Oracle status and Appraiser metrics from Kingdom…</div>
    </section>`;
  }

  if (body === null || !oracle) {
    return html`<section class="ph-box oracle-panel">
      <h4>Oracle & Appraiser</h4>
      <p class="kwarn">Oracle status could not be read.</p>
    </section>`;
  }

  if (!oracle.on) {
    return html`<section class="ph-box oracle-panel">
      <h4>Oracle & Appraiser</h4>
      <p>${oracle.reason}.</p>
      ${oracle.fix ? html`<p class="ph-meta">${oracle.fix}</p>` : null}
    </section>`;
  }

  const { progress, appraisal, canRun, errors } = oracle;
  const summary = appraisal?.summary ?? null;
  const regions = appraisal?.regions ?? [];
  const recentCorrections = appraisal?.recentCorrections ?? [];
  const missEntries = summary
    ? Object.entries(summary.corrections.byMissClass).filter(([, n]) => n > 0)
    : [];

  return html`<section class="ph-box oracle-panel">
    <div class="oracle-panel-head">
      <h4>Oracle & Appraiser</h4>
      <div class="oracle-panel-actions">
        <button type="button" class="proj-btn" onClick=${() => setReloadKey((n) => n + 1)}>Refresh</button>
        ${
          canRun
            ? html`<button type="button" class="proj-btn is-go" disabled=${running || progress?.isRunning} onClick=${triggerRun}>
                ${running ? 'Starting…' : progress?.isRunning ? 'Oracle running' : 'Run Oracle'}
              </button>`
            : null
        }
      </div>
    </div>

    ${runNote ? html`<p class=${runNote.warn ? 'kwarn' : 'rp-dim'}>${runNote.text}</p>` : null}
    ${errors?.length ? html`<p class="kwarn">${errors.join(' · ')}</p>` : null}

    ${
      progress
        ? html`<dl class="ph-facts oracle-facts">
            <dt>State</dt>
            <dd>${progress.isRunning ? 'Running now' : progress.lastFinishedStatus ? `Last run: ${progress.lastFinishedStatus} (${formatIso(progress.lastFinishedAt)})` : 'No finished runs yet'}</dd>
            <dt>Schedule</dt>
            <dd>${SCHEDULE_LABELS[progress.schedule] ?? progress.schedule}${progress.schedulePause ? ` · paused (${progress.schedulePause.reason})` : ''}</dd>
            <dt>Live Wardens</dt>
            <dd>${progress.wardensLiveSince ? `Live since ${formatIso(progress.wardensLiveSince)}` : progress.wardenWaits ? `Waiting (${progress.wardenWaits.reason})` : 'Not live yet'}</dd>
            ${
              progress.wardenRating
                ? html`<dt>Last trial</dt><dd>${progress.wardenRating.helped} of ${progress.wardenRating.tasks} tasks helped · ${progress.wardenRating.used} of ${progress.wardenRating.pointers} pointers used</dd>`
                : null
            }
          </dl>`
        : null
    }

    <div class="oracle-appraisal">
      <h5>Appraiser</h5>
      ${
        summary
          ? html`
              <div class="oracle-metrics">
                <div class="oracle-metric"><span>Sessions</span><b>${summary.sessionsAppraised}</b></div>
                <div class="oracle-metric"><span>Chimes</span><b>${summary.chimes.total}</b></div>
                <div class="oracle-metric"><span>Spoke</span><b>${summary.chimes.spoke}</b></div>
                <div class="oracle-metric"><span>Helpful</span><b>${summary.chimes.helpful}</b></div>
                <div class="oracle-metric"><span>Vague</span><b>${summary.chimes.vague}</b></div>
                <div class="oracle-metric"><span>Misleading</span><b>${summary.chimes.misleading}</b></div>
                <div class="oracle-metric"><span>Corrections</span><b>${summary.corrections.total}</b></div>
              </div>
              <p class="rp-dim">
                Updated ${formatIso(summary.at)} · followed ${summary.chimes.followed}, rejected ${summary.chimes.reasonablyRejected}, ignored ${summary.chimes.ignored}, misread ${summary.chimes.misread} · silent ${summary.chimes.silent}, unanswered ${summary.chimes.unanswered}, failed ${summary.chimes.failed}.
              </p>
              ${
                missEntries.length
                  ? html`<p class="rp-dim">Miss classes: ${missEntries.map(([k, n]) => `${MISS_LABELS[k] ?? k}: ${n}`).join(' · ')}</p>`
                  : null
              }
            `
          : html`<p class="ph-meta">No chime appraisals recorded yet — Oracle scores chimes as Wardens advise live sessions.</p>`
      }

      ${
        regions.length
          ? html`<div class="oracle-table-wrap">
              <table class="oracle-table">
                <thead>
                  <tr>
                    <th>Region</th>
                    <th>Type</th>
                    <th>Spoke</th>
                    <th>Helpful</th>
                    <th>Vague</th>
                    <th>Misleading</th>
                    <th>Followed</th>
                    <th>Corrections</th>
                  </tr>
                </thead>
                <tbody>
                  ${regions.map(
                    (row) => html`<tr key=${row.regionId}>
                      <td>${row.title ?? row.regionId}</td>
                      <td>${row.category ?? '—'}</td>
                      <td>${row.spoke}</td>
                      <td>${row.helpful}</td>
                      <td>${row.vague}</td>
                      <td>${row.misleading}</td>
                      <td>${row.followed}</td>
                      <td>${row.corrections}</td>
                    </tr>`,
                  )}
                </tbody>
              </table>
            </div>`
          : null
      }

      ${
        recentCorrections.length
          ? html`<div class="oracle-corrections">
              <h6>Recent corrections</h6>
              <ul>
                ${recentCorrections.map(
                  (item) => html`<li key=${item.id}>
                    <b>${item.regionTitle ?? item.regionId ?? 'Unassigned'}</b>
                    <span> (${MISS_LABELS[item.missClass] ?? item.missClass} · ${item.signal})</span>:
                    ${' '}${item.theme}
                  </li>`,
                )}
              </ul>
            </div>`
          : null
      }
    </div>
  </section>`;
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
      <span class="ph-meta">Oracle builds ${name}'s topics and appraises chimes; its hosted Chorus runs the Wardens, reached through Kingdom</span>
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
      <div>
        <button type="button" class="proj-btn" onClick=${() => navigate(`/projects/${id}/settings/chorus`)}>Wardens settings</button>
      </div>
      <${OracleSection} projectId=${projectId} />
    </div>
  </section>`;
}
