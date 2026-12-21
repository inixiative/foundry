/**
 * @atlas
 * @kind component
 * @partOf feature:viewer, integration:kingdom
 */
/**
 * Settings → Kingdom (also the standalone /kingdom page): what Kingdom is, a link to it, and every
 * paired Kingdom as a table row named the way Kingdom describes it (owner, you, the integration this
 * Foundry is, who approved it). Pairing runs in the background: Kingdom shows a review code, a person
 * approves it there, and the row appears. A custom Kingdom URL is a dev-mode field.
 */

import { ComingSoon } from './coming-soon.js';
import { devMode, setDevMode } from './dev-mode.js';
import { operatorOf, ownerName } from './kingdom-holder.js';
import { html, useEffect, useState } from './lib.js';
import { authFetch, showToast } from './store.js';
import { SignIn, useLoginPools } from './subscriptions.js';
import { Switch } from './switch.js';

const STATUS_TEXT = {
  connected: 'Connected',
  unavailable: 'Unavailable',
  revoked: 'Revoked in Kingdom',
};

const grantName = (grant) =>
  grant.kind === 'project' ? 'Project' : [grant.provider, grant.kind].filter(Boolean).join(' · ');

const grantReach = (grant) => {
  if (grant.localProjects.length) return grant.localProjects.join(', ');
  if (grant.kingdomProjectId) return 'A Kingdom project not linked on this machine';
  return grant.everyResource ? 'Every resource of this kind' : 'One resource';
};

/** What one paired owner lets this Foundry use: each grant, the local project it serves and its operations. */
function KingdomGrants({ grants }) {
  if (!grants.length)
    return html`<p class="settings-desc">Granted nothing yet. Grant it resources in Kingdom.</p>`;
  return html`<ul class="signet-grants" aria-label="Grants">${grants.map(
    (grant) => html`<li key=${grant.id}>
      <strong>${grantName(grant)}</strong>
      <span class="settings-desc">${grantReach(grant)}</span>
      <span class="settings-desc" title=${grant.operations.join(', ')}>${grant.full ? 'Everything it offers' : `${grant.operations.length} operations`}</span>
    </li>`,
  )}</ul>`;
}

/** Where to open Kingdom: a paired Kingdom's web address, else its API's /dashboard redirect. */
const kingdomHome = (state) => {
  const described = state?.integrations?.find((k) => k.holder?.webUrl);
  if (described) return described.holder.webUrl;
  try {
    return new URL('/dashboard', state?.integrations?.[0]?.url ?? state?.defaultUrl).toString();
  } catch {
    return null;
  }
};

/** Upload Claude or ChatGPT subscriptions directly from this Foundry to a paired Kingdom owner. */
function KingdomSubscriptions({
  kingdom,
  activeSetup,
  uploadableLogins,
  onStart,
  onUpload,
  onSetupSettled,
}) {
  const [selectedLoginId, setSelectedLoginId] = useState('');
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const [uploadError, setUploadError] = useState('');
  const chosenId = uploadableLogins.some((login) => login.id === selectedLoginId)
    ? selectedLoginId
    : (uploadableLogins[0]?.id ?? '');
  const startSignIn = async (runtime) => {
    setUploading(true);
    setUploadError('');
    setNotice('');
    try {
      await onStart(kingdom.id, runtime);
    } catch (error) {
      setUploadError(error.message);
    } finally {
      setUploading(false);
    }
  };
  const uploadExisting = async () => {
    if (!chosenId) return;
    setUploading(true);
    setUploadError('');
    setNotice('');
    try {
      const result = await onUpload(kingdom.id, chosenId);
      setNotice(`Uploaded ${result.name} to Kingdom.`);
      showToast(`${result.name} uploaded to Kingdom`, 'ok');
    } catch (error) {
      setUploadError(error.message);
    } finally {
      setUploading(false);
    }
  };
  return html`<section aria-label="Subscriptions">
    <h4>Subscriptions</h4>
    <p class="settings-desc">Sign in natively on this machine and upload encrypted to ${ownerName(kingdom.holder) ?? 'this Kingdom owner'} (a fresh sign-in leaves nothing on disk).</p>
    ${
      activeSetup
        ? html`<${SignIn}
            key=${activeSetup.id}
            setup=${activeSetup}
            basePath="/api/kingdom/logins/setup"
            heading=${`Uploading “${activeSetup.name}”.`}
            savingText="Uploading encrypted login to Kingdom…"
            doneMessage=${`${activeSetup.name} uploaded to Kingdom`}
            onSettled=${(finalView) => {
              if (finalView.state === 'done') setNotice(`Uploaded ${finalView.name} to Kingdom.`);
              onSetupSettled();
            }}
          />`
        : html`<div class="signet-actions">
            <button class="action-btn subtle" disabled=${uploading || kingdom.status === 'revoked'}
              onClick=${() => startSignIn('claude')}>Connect Claude subscription</button>
            <button class="action-btn subtle" disabled=${uploading || kingdom.status === 'revoked'}
              onClick=${() => startSignIn('codex')}>Connect ChatGPT subscription</button>
          </div>`
    }
    ${
      !activeSetup && uploadableLogins.length
        ? html`<div class="pool-add">
            <select class="settings-input small" aria-label="Foundry Claude login to upload"
              value=${chosenId} onChange=${(e) => setSelectedLoginId(e.target.value)}>
              ${uploadableLogins.map(
                (login) =>
                  html`<option key=${login.id} value=${login.id}>${login.name} (Claude)</option>`,
              )}
            </select>
            <button class="action-btn subtle" disabled=${uploading || !chosenId || kingdom.status === 'revoked'}
              onClick=${uploadExisting}>${uploading ? 'Uploading…' : 'Upload Claude token'}</button>
          </div>`
        : null
    }
    ${notice && html`<p role="status" class="settings-desc">${notice}</p>`}
    ${uploadError && html`<p role="alert">${uploadError}</p>`}
  </section>`;
}

/**
 * One card per paired Kingdom, built around the Signet this Foundry holds from it (concept-v4,
 * Aron 11-02): Look (who it's for and what it grants), Manage (reconnect issues a new Signet;
 * disconnect drops this machine's), Get more (a request the owner approves) and Adjust (narrow it).
 * What Kingdom doesn't give a paired Foundry yet (each grant's resource, actions and anchor, and the
 * request flow) says Coming soon.
 */
function SignetCards({
  integrations,
  loginSetups,
  uploadableLogins,
  busy,
  pending,
  onReconnect,
  onDisconnect,
  onOpensViewer,
  onStartLogin,
  onUploadLogin,
  onSetupSettled,
}) {
  return html`<div class="signet-cards">${integrations.map((k) => {
    const holder = k.holder;
    const you = operatorOf(holder);
    const activeSetup = (loginSetups ?? []).find(
      (s) => s.kingdomId === k.id && !['done', 'cancelled'].includes(s.state),
    );
    return html`<article key=${k.id} class="kingdom-row signet-card" data-status=${k.status} aria-label=${`${ownerName(holder) ?? 'Kingdom'} Signet`}>
      <header class="signet-card-head">
        <span><strong>${ownerName(holder) ?? 'Owner'}</strong>
          <span class="settings-desc">${new URL(k.url).host}${holder ? '' : html` · <code title=${k.owner}>${k.owner.split(':')[0]}</code>`}</span></span>
        <span class="mode-chip tone-${k.status === 'connected' ? 'ok' : 'warn'}">${STATUS_TEXT[k.status] ?? k.status}</span>
      </header>
      <div class="signet-card-grid">
        <section aria-label="Look">
          <h4>Look</h4>
          <dl class="signet-facts">
            <dt>Integration</dt><dd>${holder?.integration.name ?? html`<code>${k.integrationId.slice(0, 8)}</code>`}</dd>
            <dt>You</dt><dd>${you ? html`${you.name ?? ''} <span class="settings-desc">${you.email}</span>` : html`<span class="settings-desc">Not described</span>`}</dd>
            <dt>Approved by</dt><dd>${holder?.issuedBy ? html`${holder.issuedBy.name ?? ''} <span class="settings-desc">${holder.issuedBy.email}</span>` : html`<span class="settings-desc">—</span>`}</dd>
          </dl>
          <${KingdomGrants} grants=${k.grants ?? []} />
        </section>
        <section aria-label="Manage">
          <h4>Manage</h4>
          <p class="settings-desc">Reconnecting pairs again and issues a new Signet; disconnecting deletes this machine's.</p>
          <span class="signet-actions">
            <button class="action-btn subtle" disabled=${busy || !!pending} onClick=${() => onReconnect(k)}>Reconnect</button>
            <button class="action-btn subtle danger" disabled=${busy} onClick=${() => onDisconnect(k)}>Disconnect</button>
          </span>
          <label class="settings-desc signet-opens-viewer">
            <input type="checkbox" checked=${k.opensViewer} disabled=${busy}
              onChange=${(event) => onOpensViewer(k, event.currentTarget.checked)} />
            Whoever manages this Foundry in ${new URL(k.url).host} may open it from there.
          </label>
        </section>
        <section aria-label="Get more">
          <h4>Get more</h4>
          <${ComingSoon} inline=${true} what="Ask for more under it: a request the owner approves in Kingdom." />
        </section>
        <section aria-label="Adjust">
          <h4>Adjust</h4>
          <p class="settings-desc">Narrow what it grants, or revoke it, in Kingdom.</p>
          ${holder?.manageUrl ? html`<a class="action-btn subtle" href=${holder.manageUrl} target="_blank" rel="noopener noreferrer">Manage in Kingdom</a>` : null}
        </section>
        <${KingdomSubscriptions}
          kingdom=${k}
          activeSetup=${activeSetup}
          uploadableLogins=${uploadableLogins}
          onStart=${onStartLogin}
          onUpload=${onUploadLogin}
          onSetupSettled=${onSetupSettled}
        />
      </div>
    </article>`;
  })}</div>`;
}

export function KingdomSettings({ standalone = false }) {
  const [url, setUrl] = useState('');
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** The paired Kingdom being paired again, or null when adding one. */
  const [replacing, setReplacing] = useState(null);
  const refresh = () =>
    fetch('/api/kingdom/status')
      .then((r) => {
        if (!r.ok) throw Error('Unable to read paired Kingdoms');
        return r.json();
      })
      .then(setState);
  const call = async (action, body) => {
    const response = await fetch(`/api/kingdom/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    const value = await response.json();
    if (!response.ok) throw Error(value.error || 'Pairing failed');
    setState(value);
    return value;
  };
  useEffect(() => {
    refresh().catch((e) => setError(e.message));
  }, []);
  const pending = state?.pending;
  // Pairing completes in the background once approved in Kingdom; follow it until it does.
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      refresh()
        .then(() => setError(''))
        .catch((e) => setError(e.message));
    }, 2000);
    return () => clearInterval(timer);
  }, [!!pending]);
  const act = async (action, body) => {
    setBusy(true);
    setError('');
    try {
      await call(action, body);
      if (action === 'pair') setReplacing(null);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const poolData = useLoginPools();
  const uploadableLogins = (poolData?.pools ?? [])
    .filter((pool) => pool.runtime === 'claude')
    .flatMap((pool) =>
      (pool.logins ?? [])
        .filter((login) => login.status !== 'signing-in' && !login.own)
        .map((login) => ({ id: login.id, name: login.name, runtime: pool.runtime })),
    );
  const startLogin = async (kingdomId, runtime) => {
    const response = await authFetch('/api/kingdom/logins/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kingdomId, runtime }),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(value.error || 'Could not start sign-in');
    await refresh();
    return value;
  };
  const uploadLogin = async (kingdomId, loginId) => {
    const response = await authFetch('/api/kingdom/logins/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kingdomId, loginId }),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw Error(value.error || 'Could not upload login');
    return value;
  };
  const integrations = state?.integrations ?? [];
  const shown = error || state?.error;
  const target = replacing?.url ?? (devMode.value && url.trim() ? url.trim() : state?.defaultUrl);
  const home = kingdomHome(state);
  return html`<section class="kingdom-pairing">
    <div class="settings-card kingdom-intro">
      <p class="settings-desc">Kingdom is where you and your organization decide what may act for you: it approves this Foundry, grants it models and resources through revocable Signets, and hosts your Archives. Keys and Signets stay on this machine.</p>
      ${home ? html`<a class="kingdom-home" href=${home} target="_blank" rel="noopener noreferrer">Open Kingdom ↗</a>` : null}
    </div>
    ${shown && html`<p role="alert">${shown}</p>`}
    ${
      !state
        ? html`<p>Loading paired Kingdoms…</p>`
        : html`
      <div class="settings-card" data-setting="kingdomIntegrations">
        <div class="settings-card-header"><span class="settings-card-title">Your Signets · one per paired Kingdom</span></div>
        ${
          integrations.length
            ? html`<${SignetCards} integrations=${integrations} loginSetups=${state.loginSetups}
                uploadableLogins=${uploadableLogins} busy=${busy} pending=${pending}
                onReconnect=${(k) => setReplacing(k)}
                onDisconnect=${(k) => act('disconnect', { id: k.id })}
                onOpensViewer=${(k, opensViewer) => act('viewer', { id: k.id, opensViewer })}
                onStartLogin=${startLogin}
                onUploadLogin=${uploadLogin}
                onSetupSettled=${() => refresh().catch(() => {})} />
              <p class="settings-desc">Disconnecting deletes this machine's Signet for that Kingdom only; revoke the Foundry integration in Kingdom too. Grants, expiry and revocation are managed there.</p>`
            : html`<p class="settings-desc">Not paired with a Kingdom yet.</p>`
        }
      </div>
      <div class="settings-card kingdom-pair">
      ${
        pending
          ? html`
        <p>Pairing ${pending.url}${pending.replace ? ' again' : ''}. Code: <strong class="review-code">${pending.reviewCode}</strong></p>
        <p>Expires ${new Date(pending.expiresAt).toLocaleTimeString()}</p>
        <a class="action-btn" href=${pending.review} target="_blank" rel="noopener noreferrer">Log in to Kingdom and approve</a>
        <p class="settings-desc">Only approve a request you started here, and check the code matches. Waiting for approval…</p>
        ${pending.waiting && html`<p class="settings-desc">Still waiting: ${pending.waiting}</p>`}
        <button class="action-btn subtle" disabled=${busy} onClick=${() => act('cancel')}>Cancel pairing</button>
        <p class="settings-desc">If already approved in Kingdom, revoke that Foundry integration there before starting again.</p>
      `
          : html`
        <h3>${replacing ? `Reconnect ${ownerName(replacing.holder) ?? new URL(replacing.url).host}` : integrations.length ? 'Pair another Kingdom' : 'Pair a Kingdom'}</h3>
        <p class="settings-desc">Pairs as <strong>${state.installationName}</strong> (change it in Profile) with ${target}. Kingdom shows a review code; approve it there.</p>
        ${
          devMode.value && !replacing
            ? html`<label class="settings-field dev-field">
                <span class="settings-label">Kingdom API address <span class="dev-tag">dev</span></span>
                <input id="kingdom-api-url" class="settings-input mono" value=${url} placeholder=${state.defaultUrl}
                  onInput=${(e) => setUrl(e.target.value)} />
              </label>`
            : null
        }
        <div class="settings-card-actions">
          <button class="action-btn" disabled=${busy || !target}
            onClick=${() => act('pair', { url: target, ...(replacing ? { replace: replacing.id } : {}) })}>${busy ? 'Connecting…' : replacing ? 'Reconnect with Kingdom approval' : 'Connect to Kingdom'}</button>
          ${replacing && html`<button class="action-btn subtle" disabled=${busy} onClick=${() => setReplacing(null)}>Cancel</button>`}
        </div>
      `
      }
      </div>
    `
    }
    ${
      standalone
        ? html`<label class="dev-mode-switch"><${Switch} checked=${devMode.value} label="Dev mode" onChange=${setDevMode} /> Dev mode</label>`
        : null
    }
  </section>`;
}
