/**
 * @atlas
 * @kind component
 * @partOf feature:usage, feature:viewer
 */
/**
 * Analytics shows the capacity band
 * first (each subscription login's 5-hour and 7-day windows, the same record the Status view reads, never
 * per machine), and tokens over a chosen range. They read what Foundry already records:
 * `/api/providers/limits` (with `/api/providers/accounts` for each login's name) and
 * `/api/analytics/timeseries`. What Foundry doesn't record yet (run-out, tokens by spender, the
 * chorus's cost against its value, corrections that came back) shows as "Coming soon".
 */

import { html, signal, useEffect, useState } from './lib.js';
import { authFetch, vendorName } from './store.js';
import { readPools, resetsIn } from './subscriptions.js';

const getJson = (url) =>
  authFetch(url)
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);

/** The range every Analytics chart reads: [id, label, period, how far back]. */
const RANGES = [
  ['window', 'Last 5 hours', 'hourly', 5 * 3_600_000],
  ['today', 'Today', 'hourly', null],
  ['week', '7 days', 'daily', 7 * 86_400_000],
  ['month', '30 days', 'daily', 30 * 86_400_000],
];
const analyticsRange = signal('week');

/** Where the chosen range starts (today: local midnight). */
function rangeSince(range, now = Date.now()) {
  if (range[3]) return now - range[3];
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  return midnight.getTime();
}

function RangeControl() {
  const value = analyticsRange.value;
  return html`<span class="an-range" role="group" aria-label="Range">
    ${RANGES.map(
      ([id, label]) => html`<button key=${id} type="button" aria-pressed=${value === id}
        onClick=${() => {
          analyticsRange.value = id;
        }}>${label}</button>`,
    )}
  </span>`;
}

const SUBSCRIPTION_SOURCES = new Set(['login', 'profile', 'kingdom', 'gateway']);

const POOLED_PROVIDER = { claude: 'claude-code', codex: 'codex' };

/**
 * Each subscription login with its usage windows: { name, provider, limit, runs? }. This machine's
 * Claude and Codex logins come from their pools (`/api/providers/pools`, the record the Status view's
 * scale reads, with each login's turns in the last five hours); any other subscription from its account.
 */
function useLogins() {
  const [logins, setLogins] = useState(undefined);
  useEffect(() => {
    let live = true;
    Promise.all([
      getJson('/api/providers/accounts'),
      getJson('/api/providers/limits'),
      readPools(),
    ]).then(([accounts, limits, pools]) => {
      if (!live) return;
      const pooled = new Set((pools?.pools ?? []).map((p) => POOLED_PROVIDER[p.runtime]));
      const fromPools = (pools?.pools ?? []).flatMap((pool) =>
        pool.logins
          .filter((l) => l.status !== 'signing-in')
          .map((l) => ({
            name: l.name,
            provider: POOLED_PROVIDER[pool.runtime],
            runs: l.runs,
            status: l.status,
            plan: l.plan,
            account: l.account,
            limit: l.limits?.windows?.length
              ? { state: 'probed', snapshot: l.limits }
              : { state: 'unavailable' },
          })),
      );
      const subs = (Array.isArray(accounts) ? accounts : []).filter(
        (a) => SUBSCRIPTION_SOURCES.has(a.source) && !pooled.has(a.provider),
      );
      const left = [...(limits?.limits ?? [])];
      // The limits come back in the accounts' order, one per subscription login of a worker.
      const rows = [
        ...fromPools,
        ...subs.map((a) => {
          const at = left.findIndex((l) => l.provider === a.provider);
          const limit = at >= 0 ? left.splice(at, 1)[0] : null;
          return { name: a.detail || a.provider, provider: a.provider, limit };
        }),
      ];
      const complete = Array.isArray(accounts) && Array.isArray(pools?.pools);
      setLogins(!rows.length && !complete ? null : rows);
    });
    return () => {
      live = false;
    };
  }, []);
  return logins;
}

const windowOf = (limit, minutes) =>
  limit?.snapshot?.windows?.find((w) =>
    minutes < 1440 ? (w.windowMinutes ?? 0) < 1440 : (w.windowMinutes ?? 0) >= 1440,
  ) ?? null;

function Meter({ label, window }) {
  if (!window) return html`<span class="an-meter is-none">${label} <i>not reported</i></span>`;
  const used = Math.round(window.usedPercent);
  const level = used >= 100 ? 'is-out' : used >= 85 ? 'is-high' : '';
  return html`<span class="an-meter ${level}" title=${`${label} window: ${used}% used`}>
    ${label}<span class="an-bar"><i style=${`width:${Math.min(100, used)}%`}></i></span><b>${used}%</b>
  </span>`;
}

/** The capacity band: one row per subscription login, its 5-hour and 7-day windows and when they reset. */
export function CapacityBand() {
  const logins = useLogins();
  const used = windowUsed(logins);
  return html`<section class="an-box an-capacity" aria-label="Capacity">
    <header class="an-heading">
      <h3>Subscription usage</h3>
      ${used != null && html`<span class="an-dim">Busiest 5-hour window · <b>${used}%</b></span>`}
    </header>
    ${
      logins === undefined
        ? html`<div class="an-dim">Reading your logins…</div>`
        : logins === null
          ? html`<div class="an-dim" role="status">Subscription usage is unavailable.</div>`
          : logins.length
            ? logins.map((l, i) => {
                const five = windowOf(l.limit, 300);
                const week = windowOf(l.limit, 10_080);
                const reset = resetsIn(l.limit?.snapshot);
                const plan = l.plan ?? l.limit?.snapshot?.plan;
                return html`<div key=${i} class="an-cap-row">
                <span class="an-cap-name"><b>${plan ? `${plan} · ` : ''}${l.name}</b><small>${vendorName(l.provider) ?? l.provider}${typeof l.runs === 'number' ? ` · ${l.runs} turns in 5h` : ''}</small></span>
                ${
                  l.limit?.state === 'kingdom'
                    ? html`<span class="an-dim">A Kingdom pool: Kingdom reports its limits</span>`
                    : l.limit?.state === 'probed'
                      ? html`<${Meter} label="5-hour" window=${five} /><${Meter} label="7-day" window=${week} />
                        <span class="an-cap-reset">${reset && `5-hour window ${reset}`}</span>`
                      : html`<span class="an-dim">${l.status === 'expired' ? 'Needs signing in again' : "The CLI didn't report its usage windows"}</span>`
                }
              </div>`;
              })
            : html`<div class="an-dim">No subscription login is set up.</div>`
    }
  </section>`;
}

/** The share of the busiest login's 5-hour window used: the headline number when you pay by window. */
function windowUsed(logins) {
  const used = (logins ?? [])
    .map((l) => windowOf(l.limit, 300)?.usedPercent)
    .filter((n) => typeof n === 'number');
  return used.length ? Math.round(Math.max(...used)) : null;
}

const total = (b) => (b.input ?? 0) + (b.output ?? 0) + (b.cacheRead ?? 0) + (b.cacheWrite ?? 0);

/** Tokens per bucket over the chosen range (hourly within a day, daily beyond). */
function useSeries(range, calls) {
  const [series, setSeries] = useState({});
  useEffect(() => {
    let live = true;
    const [, , period] = range;
    getJson(`/api/analytics/timeseries?period=${period}&since=${rangeSince(range)}`).then(
      (body) => live && setSeries({ range, buckets: Array.isArray(body) ? body : null }),
    );
    return () => {
      live = false;
    };
  }, [range, calls]);
  return series.range === range ? series.buckets : undefined;
}

const seriesTokens = (series) => (series ?? []).reduce((n, b) => n + total(b), 0);

export function fmtTokens(n) {
  if (n == null) return 'Unavailable';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return `${n}`;
}

/** Daily rollups are calendar dates on the host. Parsing them as UTC shifts them west of Greenwich. */
function TokenChart({ series, daily }) {
  const [active, setActive] = useState(null);
  const points = series.map((b) => {
    const date = new Date(daily ? `${b.bucket.slice(0, 10)}T00:00` : b.bucket);
    const label = date.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const count = total(b);
    const tick = daily ? label : date.toLocaleTimeString([], { hour: 'numeric' });
    return {
      key: b.bucket,
      tick,
      count,
      detail: `${daily ? label : label + ' · ' + tick} · ${count.toLocaleString()} tokens · ${b.calls} ${b.calls === 1 ? 'call' : 'calls'}`,
    };
  });
  const max = Math.max(...points.map((p) => p.count));
  const selected = points.find((p) => p.key === active);
  return html`<div>
    <div class="an-readout">
      <span>${daily ? 'Days with calls' : 'Hours with calls'}</span>
      <span>${selected?.detail ?? `Peak · ${fmtTokens(max)} tokens`}</span>
    </div>
    <div class="an-chart" role="group" aria-label="Tokens by period">
    ${points.map(
      (p) => html`<button key=${p.key} type="button" class="an-col"
      aria-label=${p.detail} title=${p.detail} aria-pressed=${active === p.key}
      onClick=${() => setActive(active === p.key ? null : p.key)}>
      <i style=${`height:${p.count ? `max(2px, ${(p.count / max) * 100}%)` : 0}`}></i>
      <small>${p.tick}</small>
    </button>`,
    )}
    </div>
  </div>`;
}

/** This range applies only to this chart and its token count. */
export function TokensOverTime({ calls }) {
  const range = RANGES.find(([id]) => id === analyticsRange.value);
  const series = useSeries(range, calls);
  const [id, label, period] = range;
  return html`<section class="an-box an-tokens" aria-label="Tokens over time">
    <header class="an-heading">
      <h3>Tokens over time<span class="visually-hidden"> · ${label}</span></h3>
      <${RangeControl} />
    </header>
    <div class="an-usage" role="status">
      ${
        series === undefined
          ? 'Loading token usage…'
          : series === null
            ? 'Token usage is unavailable.'
            : series.length
              ? html`<b>${fmtTokens(seriesTokens(series))}</b> tokens`
              : 'No calls recorded in this range.'
      }
    </div>
    ${series?.length > 0 && html`<${TokenChart} key=${id} series=${series} daily=${period === 'daily'} />`}
  </section>`;
}
