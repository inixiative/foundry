/**
 * @atlas
 * @kind component
 * @partOf feature:usage, feature:viewer
 */
/**
 * Analytics — first-class cost & token tracking panel.
 *
 * Shows: session totals, per-thread costs, model rankings, time-series,
 * recent call log with per-span cost, and budget status.
 */

import {
  analyticsRange,
  CapacityBand,
  RANGES,
  RangeControl,
  seriesTokens,
  TokensOverTime,
  useLogins,
  useSeries,
  windowUsed,
} from './analytics-capacity.js';
import { ComingSoon } from './coming-soon.js';
import { html, signal, useEffect, useState } from './lib.js';
import { analyticsPath, navigate, onLink, route } from './route.js';
import { loadSettings, settingsConfig } from './settings.js';
import { projects } from './store.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const analyticsTab = signal('overview'); // overview | chorus | threads | calls | models

// ---------------------------------------------------------------------------
// Data fetching
// ---------------------------------------------------------------------------

/** One poll: the snapshot, or why there is none. A refusal (unknown project, analytics off) ends polling. */
async function loadAnalytics(projectId) {
  try {
    const res = await fetch(
      projectId ? `/api/analytics?project=${encodeURIComponent(projectId)}` : '/api/analytics',
    );
    const body = await res.json();
    if (res.ok) return { data: body };
    return { error: body.error || `Analytics unavailable: ${res.status}`, final: res.status < 500 };
  } catch (err) {
    return { error: `Analytics failed to load: ${err.message}`, final: false };
  }
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function fmt$(n) {
  if (n == null) return 'Unavailable';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function fmtTokens(n) {
  if (n == null) return 'Unavailable';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return `${n}`;
}

function fmtPct(n) {
  if (n == null) return '0%';
  return `${(n * 100).toFixed(1)}%`;
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString();
}

// ---------------------------------------------------------------------------
// Overview — session totals + budget
// ---------------------------------------------------------------------------

/** The headline: window share and tokens; $ only when Foundry spends API keys (concept-v4). */
function Headline({ logins, series, range }) {
  const used = windowUsed(logins);
  return html`<div class="an-tiles">
    <div class="an-tile"><span class="an-tile-label">Window used · now</span>
      <b>${used == null ? '—' : `${used}%`}</b><small>of the busiest login's 5-hour window</small></div>
    <div class="an-tile"><span class="an-tile-label">Tokens · ${range[1]}</span>
      <b>${series === undefined ? '…' : fmtTokens(seriesTokens(series))}</b><small>${settingsConfig.value?.apiTokens ? 'subscriptions and API keys' : 'included in your subscriptions'}</small></div>
  </div>`;
}

/** The chorus: what the Wardens cost against what they were worth, region by region. */
function Chorus() {
  return html`<section class="an-box">
    <h3>Wardens</h3>
    <div class="an-tile"><span class="an-tile-label">Warden overhead</span>
      <${ComingSoon} inline=${true} what="The Wardens' share of your tokens, and the reminders the agent followed." /></div>
    <div class="an-tile"><span class="an-tile-label">Corrections recurred</span>
      <${ComingSoon} inline=${true} what="Applied corrections that came back, from Oracle." /></div>

    <${ComingSoon} what="Layer 1 and Layer 2 calls and tokens per Warden, the reminders each gave and how many the agent followed, and the Wardens that timed out." />
  </section>`;
}

/** Neither login capacity nor the timeseries endpoint is scoped to a project. */
function FoundryUsage() {
  const logins = useLogins();
  const series = useSeries(analyticsRange.value);
  const range = RANGES.find(([r]) => r === analyticsRange.value) ?? RANGES[2];
  return html`<${Headline} logins=${logins} series=${series} range=${range} />
    <${CapacityBand} logins=${logins} />
    <${TokensOverTime} series=${series} rangeLabel=${range[1]} />`;
}

function Overview({ data, projectId }) {
  useEffect(() => {
    if (!settingsConfig.value) loadSettings();
  }, []);
  const lead = projectId ? null : html`<${FoundryUsage} />`;
  if (!data?.session && !data?.observations?.calls)
    return html`<div class="analytics-overview">${lead}<div class="analytics-empty">${data ? 'No calls recorded yet.' : 'Loading analytics…'}</div></div>`;
  const api = !!settingsConfig.value?.apiTokens;

  // A project's view has no live session totals; it reads recorded history only.
  const s = data.session ?? {};
  const b = s.budget ?? {};
  const o = data.observations;
  const cacheRead = o ? o.knownCacheRead : s.tokens?.cacheRead;
  const cacheWrite = o ? o.knownCacheWrite : s.tokens?.cacheWrite;

  return html`
    <div class="analytics-overview">
      ${lead}
      <!-- Recorded totals; dollars only when Foundry spends API keys -->
      <h2 class="an-recorded">Recorded totals</h2>
      <div class="an-tiles">
        ${api ? html`<${StatCard} label="Cost" value=${fmt$(o?.unavailableCostCalls ? null : (o?.knownCost ?? s.totalCost))} />` : null}
        <${StatCard} label="Tokens" value=${fmtTokens(o?.knownTokens ?? s.totalTokens)} />
        <${StatCard} label="Calls" value=${o?.calls ?? s.totalCalls} />
        ${api ? html`<${StatCard} label="Average cost per call" value=${fmt$(o?.unavailableCostCalls ? null : o?.calls ? o.knownCost / o.calls : 0)} />` : null}
      </div>
      <!-- Budget gauge -->
      ${
        (b.limitTokens || b.limitCost) && !o?.unavailableCostCalls
          ? html`
        <div class="budget-section">
          <div class="section-label">BUDGET</div>
          <${BudgetGauge} budget=${b} />
        </div>
      `
          : null
      }

      <!-- Token breakdown -->
      <div class="breakdown-row">
        <div class="breakdown-half">
          <div class="section-label">INPUT TOKENS</div>
          <div class="breakdown-value">${fmtTokens(o?.knownInput ?? s.totalInput)}</div>
        </div>
        <div class="breakdown-half">
          <div class="section-label">OUTPUT TOKENS</div>
          <div class="breakdown-value">${fmtTokens(o?.knownOutput ?? s.totalOutput)}</div>
        </div>
      </div>

      <div class="breakdown-row">
        <div class="breakdown-half">
          <div class="section-label">CACHE READ TOKENS</div>
          <div class="breakdown-value">${cacheRead == null ? '—' : fmtTokens(cacheRead)}</div>
        </div>
        <div class="breakdown-half">
          <div class="section-label">CACHE WRITE TOKENS</div>
          <div class="breakdown-value">${cacheWrite == null ? '—' : fmtTokens(cacheWrite)}</div>
        </div>
      </div>
      <!-- Top models -->
      ${
        data.topModels?.length > 0
          ? html`
        <div class="ranked-section">
          <div class="section-label">TOP MODELS BY SPEND</div>
          ${data.topModels.slice(0, 5).map(
            (m) => html`
            <${RankedRow} key=${m.key} item=${m} unpriced=${!!o?.unavailableCostCalls} />
          `,
          )}
        </div>
      `
          : null
      }

      <!-- Top agents -->
      ${
        data.topAgents?.length > 0
          ? html`
        <div class="ranked-section">
          <div class="section-label">TOP AGENTS BY SPEND</div>
          ${data.topAgents.slice(0, 5).map(
            (a) => html`
            <${RankedRow} key=${a.key} item=${a} unpriced=${!!o?.unavailableCostCalls} />
          `,
          )}
        </div>
      `
          : null
      }
    </div>
  `;
}

function StatCard({ label, value }) {
  return html`<div class="an-tile"><span class="an-tile-label">${label}</span><b>${value}</b></div>`;
}

function BudgetGauge({ budget }) {
  const pct = Math.min(budget.percentage * 100, 100);
  const cls = budget.exceeded ? 'exceeded' : budget.warning ? 'warning' : 'ok';

  return html`
    <div class="budget-gauge">
      <div class="budget-bar">
        <div class="budget-fill budget-${cls}" style="width: ${pct}%"></div>
      </div>
      <div class="budget-labels">
        <span>${fmtPct(budget.percentage)} used</span>
        <span>
          ${budget.limitCost != null ? `${fmt$(budget.usedCost)} / ${fmt$(budget.limitCost)}` : ''}
          ${budget.limitTokens != null ? ` ${fmtTokens(budget.usedTokens)} / ${fmtTokens(budget.limitTokens)} tokens` : ''}
        </span>
      </div>
    </div>
  `;
}

function RankedRow({ item, unpriced }) {
  return html`
    <div class="ranked-row">
      <div class="ranked-bar" style="width: ${Math.max(item.percentage * 100, 2)}%"></div>
      <span class="ranked-key">${item.key}</span>
      <span class="ranked-cost">${fmt$(unpriced ? null : item.cost)}</span>
      <span class="ranked-tokens">${fmtTokens(item.tokens)}</span>
      <span class="ranked-calls">${item.calls} calls</span>
      <span class="ranked-pct">${unpriced ? '—' : fmtPct(item.percentage)}</span>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Threads — per-thread cost breakdown
// ---------------------------------------------------------------------------

function Threads({ data }) {
  const threads = data?.threads ?? [];
  if (threads.length === 0) return html`<div class="analytics-empty">No thread data yet.</div>`;

  return html`
    <div class="analytics-threads">
      <div class="section-label">THREAD COST BREAKDOWN</div>
      <div class="thread-table">
        <div class="thread-header">
          <span class="th-id">Thread</span>
          <span class="th-cost">Cost</span>
          <span class="th-tokens">Tokens</span>
          <span class="th-calls">Calls</span>
          <span class="th-avg">Avg/Call</span>
        </div>
        ${threads.map(
          (t) => html`
          <div key=${t.threadId} class="thread-row">
            <span class="th-id" title=${t.threadId}>${t.threadId}</span>
            <span class="th-cost">${fmt$(data.observations?.unavailableCostCalls ? null : t.cost)}</span>
            <span class="th-tokens">${fmtTokens(t.totalTokens)}</span>
            <span class="th-calls">${t.calls}</span>
            <span class="th-avg">${fmt$(data.observations?.unavailableCostCalls ? null : t.avgCostPerCall)}</span>
          </div>
        `,
        )}
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Calls — recent call log
// ---------------------------------------------------------------------------

function Calls({ data }) {
  const calls = data?.recentCalls ?? [];
  if (calls.length === 0) return html`<div class="analytics-empty">No calls recorded yet.</div>`;

  return html`
    <div class="analytics-calls">
      <div class="section-label">RECENT CALLS (last 100)</div>
      <div class="call-table">
        <div class="call-header">
          <span class="cl-time">Time</span>
          <span class="cl-model">Model</span>
          <span class="cl-agent">Agent</span>
          <span class="cl-in">In</span>
          <span class="cl-out">Out</span>
          <span class="cl-cost">Cost</span>
          <span class="cl-cache-read">Cache read</span>
          <span class="cl-cache-write">Cache write</span>
          <span class="cl-cached">Response cache</span>
        </div>
        ${calls.map(
          (c, i) => html`
          <div key=${i} class="call-row ${c.cached ? 'cached' : ''}">
            <span class="cl-time">${fmtTime(c.timestamp)}</span>
            <span class="cl-model" title=${c.model}>${c.model.split('/').pop()}</span>
            <span class="cl-agent">${c.agentId ?? '-'}</span>
            <span class="cl-in" data-label="Input">${fmtTokens(c.input)}</span>
            <span class="cl-out" data-label="Output">${fmtTokens(c.output)}</span>
            <span class="cl-cost" data-label="Cost">${fmt$(c.cost)}</span>
            <span class="cl-cache-read" data-label="Cache read" title=${JSON.stringify(c.providerUsage ?? {})}>${c.cacheRead == null ? '—' : fmtTokens(c.cacheRead)}</span>
            <span class="cl-cache-write" data-label="Cache write" title=${`5m: ${c.cacheWrite5m ?? 'unreported'}; 1h: ${c.cacheWrite1h ?? 'unreported'}`}>${c.cacheWrite == null ? '—' : fmtTokens(c.cacheWrite)}</span>
            <span class="cl-cached">${c.cached ? 'hit' : ''}</span>
          </div>
        `,
        )}
      </div>
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Models — provider/model breakdown
// ---------------------------------------------------------------------------

function Models({ data }) {
  if (!data?.session) return html`<${RecordedModels} data=${data} />`;
  const byProvider = data.session.byProvider ?? [];
  const byModel = data.session.byModel ?? [];

  if (byProvider.length === 0 && byModel.length === 0) {
    return html`<div class="analytics-empty">No model usage data yet.</div>`;
  }

  return html`
    <div class="analytics-models">
      ${
        byProvider.length > 0
          ? html`
        <div class="section-label">BY PROVIDER</div>
        <div class="model-table">
          ${byProvider.map(
            (p) => html`
            <div key=${p.key} class="model-row">
              <span class="md-name">${p.key}</span>
              <span class="md-cost">${fmt$(data.observations?.unavailableCostCalls ? null : p.cost)}</span>
              <span class="md-tokens">${fmtTokens(p.total)} tokens</span>
              <span class="md-calls">${p.calls} calls</span>
            </div>
          `,
          )}
        </div>
      `
          : null
      }

      ${
        byModel.length > 0
          ? html`
        <div class="section-label" style="margin-top: 16px">BY MODEL</div>
        <div class="model-table">
          ${byModel.map(
            (m) => html`
            <div key=${m.key} class="model-row">
              <span class="md-name">${m.key}</span>
              <span class="md-cost">${fmt$(data.observations?.unavailableCostCalls ? null : m.cost)}</span>
              <span class="md-in">${fmtTokens(m.input)} in</span>
              <span class="md-out">${fmtTokens(m.output)} out</span>
              <span class="md-calls">${m.calls} calls</span>
            </div>
          `,
          )}
        </div>
      `
          : null
      }
    </div>
  `;
}

function RecordedModels({ data }) {
  const unpriced = !!data?.observations?.unavailableCostCalls;
  const sections = [
    ['BY PROVIDER', data?.topProviders ?? []],
    ['BY MODEL', data?.topModels ?? []],
  ];
  if (!sections.some(([, items]) => items.length))
    return html`<div class="analytics-empty">No model usage data yet.</div>`;
  return html`<div class="analytics-models">
    ${sections.map(
      ([label, items]) => html`<div key=${label} class="ranked-section">
        <div class="section-label">${label}</div>
        ${items.map((item) => html`<${RankedRow} key=${item.key} item=${item} unpriced=${unpriced} />`)}
      </div>`,
    )}
  </div>`;
}

// ---------------------------------------------------------------------------
// Main Analytics Panel
// ---------------------------------------------------------------------------

export function AnalyticsPage() {
  const { projectId } = route.value;
  const [state, setState] = useState({});
  const data = state.projectId === projectId ? state.data : null;
  const observations = data?.observations;
  const incomplete =
    observations &&
    (observations.unavailableUsageCalls > 0 ||
      observations.unavailableCostCalls > 0 ||
      (observations.persistence && observations.persistence !== 'settled'));
  const tab = analyticsTab.value;
  const projectList = projects.value;
  const known = !projectId || projectList.some((p) => p.id === projectId);

  useEffect(() => {
    let live = true;
    let timer;
    setState({});
    const poll = async () => {
      const next = await loadAnalytics(projectId);
      if (!live) return;
      setState({ ...next, projectId });
      if (!next.final) timer = setTimeout(poll, 5000);
    };
    poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [projectId]);

  const tabs = [
    { id: 'overview', label: 'Overview' },
    { id: 'chorus', label: 'Wardens' },
    { id: 'threads', label: 'Threads' },
    { id: 'calls', label: 'Call Log' },
    { id: 'models', label: 'Models' },
  ];

  return html`
    <main class="analytics-page">
      <div class="analytics-header">
        <h1 class="analytics-title">Analytics</h1>
        <select class="settings-input small analytics-scope" aria-label="Analytics scope" value=${projectId ?? ''}
          onChange=${(e) => navigate(analyticsPath(e.target.value || null))}>
          <option value="">Foundry · every call</option>
          ${known ? null : html`<option value=${projectId}>${projectId} (not registered)</option>`}
          ${projectList.map((p) => html`<option key=${p.id} value=${p.id}>${p.label}</option>`)}
        </select>
        ${!projectId && tab === 'overview' && html`<${RangeControl} />`}
        <div class="analytics-tabs">
          ${tabs.map(
            (t) => html`
            <button
              key=${t.id}
              class="analytics-tab ${tab === t.id ? 'active' : ''}"
              onClick=${() => {
                analyticsTab.value = t.id;
              }}
            >${t.label}</button>
          `,
          )}
        </div>
      </div>

      <div class="analytics-body">
        ${
          state.error && !data
            ? html`<section class="settings-card coming-soon-card analytics-soon" title=${state.error}>
                <p class="settings-desc">Analytics are unavailable for this view.</p>
              </section>`
            : null
        }
        ${
          projectId &&
          html`<p class="analytics-availability">
          Calls recorded on this project’s threads.
          <a href=${analyticsPath(null)} onClick=${(event) => {
            onLink(event);
            if (event.defaultPrevented) analyticsTab.value = 'overview';
          }}>View Foundry usage and capacity</a>
        </p>`
        }
        ${
          incomplete &&
          html`<p class="analytics-availability">Totals include known usage and costs only. Usage is missing for ${observations.unavailableUsageCalls} calls and cost for ${observations.unavailableCostCalls} calls.
          ${observations.persistence && observations.persistence !== 'settled' && html`<span>Record status · ${observations.persistence}</span>`}</p>`
        }
        ${
          state.error && !data
            ? null
            : html`
        ${tab === 'overview' ? html`<${Overview} data=${data} projectId=${projectId} />` : null}
        ${tab === 'chorus' ? html`<${Chorus} />` : null}
        ${tab === 'threads' ? html`<${Threads} data=${data} />` : null}
        ${tab === 'calls' ? html`<${Calls} data=${data} />` : null}
        ${tab === 'models' ? html`<${Models} data=${data} />` : null}`
        }
      </div>
    </main>
  `;
}
