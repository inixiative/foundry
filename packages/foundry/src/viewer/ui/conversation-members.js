/**
 * @atlas
 * @kind component
 * @partOf feature:conversations, feature:viewer
 */
/**
 * A conversation thread's participants panel (docs/reference/CONVERSATIONS.md §4.7): who the
 * members are and what they hold (signet's conversation permissions) and how sends to them leave,
 * who is here now, the floor, posts as they
 * arrived (unread ones marked), held sends to release, and where to invite someone in Kingdom.
 * Everything is read from `GET /api/threads/:id/conversation`, re-read whenever the thread's line in
 * the sessions list changes (the existing `threads` stream).
 */

import { kingdomIntegrationOf, ownerName } from './kingdom-holder.js';
import { html, useEffect, useState } from './lib.js';
// thread-agents.js imports this module too; AgentsLine is read at render, so the cycle is safe.
import { Chevron } from './panel-sizes.js';
// settings.js imports this module's settings card; the signal is read at render, so the cycle is safe.
import { SettingRow } from './setting-row.js';
import { settingsConfig } from './settings.js';
import {
  activeThreadId,
  isTabActive,
  kingdomStatus,
  prompts,
  resolvePrompt,
  showToast,
  threadData,
} from './store.js';
import { AgentsLine, projectOf } from './thread-agents.js';
import { layeredActions, sourceOf } from './thread-settings.js';

/** What the host's agent may do on a turn that took a member's words in (signet `conversationActLevel`, §4.12). */
const ACT_LABELS = {
  ask: 'agent asks before acting',
  read: 'agent may read freely',
  full: 'agent acts freely',
};

/** Whether a member holds a conversation permission (signet `conversationPermissionSchema`). */
export const holds = (member, permission) => !!member.permissions?.includes(permission);

/** The shared log starts when sharing begins. Host-agent replies stay private. */
export function memberReads(member) {
  if (!member.permissions?.length) return 'Read access unknown';
  if (!holds(member, 'member.log')) return 'Own posts, direct sends and asides';
  if (member.ownerClient || member.member.kind === 'local') return 'Thread messages';
  return 'Shared messages since sharing began';
}

/** The act level its permissions give (signet `conversationActLevel`). */
export const actLevel = (member) =>
  holds(member, 'agent.act') ? 'full' : holds(member, 'agent.read') ? 'read' : 'ask';

/** A member there through a standing grant over this Foundry's conversations, not one naming this thread. */
const STANDING_TITLE =
  "It holds a standing grant over this Foundry's conversations; Kingdom decides which threads it reaches and let it into this one";

const FLOORS = [
  ['talk', 'Talk'],
  ['speak-when-spoken-to', 'Speak when spoken to'],
  ['conch', 'Conch'],
];

/** A conversation request; a refusal is a toast. True when it went through. */
export async function post(path, body, method = 'POST') {
  const thread = /^\/api\/threads\/([^/]+)\//.exec(path)?.[1];
  const about = thread ? { thread: decodeURIComponent(thread) } : {};
  try {
    const res = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    if (res.ok) return true;
    showToast((await res.json()).error || 'Conversation request failed', 'error', about);
  } catch (error) {
    showToast(`Conversation request failed: ${error.message}`, 'error', about);
  }
  return false;
}

const ago = (iso) => {
  if (!iso) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86_400)} d ago`;
};

/** One held send or post: release as written, edit then release, or withdraw. */
export function HeldPromptCard({ prompt }) {
  const held = prompt.meta.conversationHeld;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(held.text ?? '');
  const [busy, setBusy] = useState(false);
  const act = async (action, input) => {
    setBusy(true);
    const ok = await post(`/api/conversations/held/${encodeURIComponent(held.heldId)}/answer`, {
      action,
      ...(input !== undefined ? { input } : {}),
    });
    setBusy(false);
    if (ok) setEditing(false);
  };
  const to =
    held.kind === 'send'
      ? `to ${held.toName ?? held.to?.id}`
      : `into ${held.remoteThreadId} (another Foundry)`;
  return html`<div class="prompt-card conversation-held" data-held=${held.heldId}>
    <div class="prompt-card-header">
      <span class="prompt-kind">${held.kind === 'send' ? 'held send' : 'held post'}</span>
      <span class="prompt-agent">${to}</span>
    </div>
    ${
      editing
        ? html`<div class="conversation-held-edit">
          <textarea class="prompt-input" rows="3" aria-label="Text to release" value=${text}
            onInput=${(e) => setText(e.target.value)}></textarea>
          <div class="prompt-card-actions">
            <button class="prompt-btn prompt-btn-approve" disabled=${busy || !text.trim()}
              onClick=${() => act('edit', text.trim())}>Release edited</button>
            <button class="prompt-btn" onClick=${() => setEditing(false)}>Cancel</button>
          </div>
        </div>`
        : html`<div class="prompt-card-message conversation-held-text">${held.text}</div>
        <div class="prompt-card-actions">
          <button class="prompt-btn prompt-btn-approve" disabled=${busy}
            onClick=${() => act('release')}>Release</button>
          <button class="prompt-btn" disabled=${busy} onClick=${() => setEditing(true)}>Edit, then release</button>
          <button class="prompt-btn" disabled=${busy} onClick=${() => act('withdraw')}>Withdraw</button>
        </div>`
    }
  </div>`;
}

function MemberRow({ member, threadId, conch }) {
  // The owner's choice shows at once; the next view read carries it too.
  const [chosen, setChosen] = useState(null);
  const outbound = chosen ?? member.outbound;
  const outside = member.member.kind === 'signet' && !member.ownerClient;
  const setOutbound = async (value) => {
    if (
      await post(`/api/threads/${encodeURIComponent(threadId)}/conversation/outbound`, {
        member: member.member.id,
        outbound: value,
      })
    )
      setChosen(value);
  };
  return html`<li class="conversation-member ${member.present ? 'is-present' : ''}"
      data-member=${member.member.id}>
    <span class="conversation-presence" title=${member.present ? 'Here now' : `Last seen ${ago(member.lastSeen)}`}></span>
    <span class="conversation-member-name">${member.displayName}</span>
    ${member.listed ? null : html`<span class="context-bar-chip context-bar-chip--dim" title="Kingdom no longer lists this Signet on the thread (revoked, narrowed, or not yet in a snapshot)">unlisted</span>`}
    ${member.standing ? html`<span class="context-bar-chip" data-term="standing" title=${STANDING_TITLE}>standing grant</span>` : null}
    ${
      member.listed
        ? html`<span class="context-bar-chip" title="What it reads">${memberReads(member)}</span>
          <span class="context-bar-chip" title="How its posts arrive">${holds(member, 'member.wake') ? 'posts wake the agent' : 'posts as notes'}</span>`
        : null
    }
    ${
      outside
        ? html`<span class="context-bar-chip" data-term="posts" title="How the agent takes its posts">${holds(member, 'agent.instruct') ? 'posts as instructions' : 'posts as data'}</span>
          <span class="context-bar-chip" data-term="act" title="What the agent may do for it">${ACT_LABELS[actLevel(member)]}</span>
          ${holds(member, 'member.agent') ? html`<span class="context-bar-chip" data-term="agent" title="It may bring its own agent">brings an agent</span>` : null}`
        : null
    }
    ${
      // A member no longer listed is always reviewed (§4.5): only a listed one has the control.
      outside && member.listed
        ? html`<select class="context-bar-chip conversation-outbound" data-term="outbound"
            title="Sends to this member" aria-label=${`Sends to ${member.displayName}`}
            value=${outbound} onChange=${(e) => setOutbound(e.target.value)}>
            <option value="review">sends reviewed</option>
            <option value="auto">sends leave at once</option>
          </select>`
        : html`<span class="context-bar-chip ${outbound === 'review' ? '' : 'context-bar-chip--dim'}"
          title="Sends to this member">${outbound === 'review' ? 'sends reviewed' : 'sends leave at once'}</span>`
    }
    ${member.holdsConch ? html`<span class="context-bar-chip" title="Holds the conch">conch</span>` : null}
    ${(() => {
      // A raised hand is a Needs-you prompt; answer it here or on the board.
      const hand = prompts.value.find(
        (p) =>
          p.threadId === threadId &&
          p.meta?.conversationFloorRequest?.member?.id === member.member.id,
      );
      return hand
        ? html`<span class="conversation-hand" title=${hand.message}>✋ asks for the conch</span>
          <button class="proj-btn proj-btn-ok" onClick=${() => resolvePrompt(hand.id, 'give')}>Give it</button>
          <button class="proj-btn" onClick=${() => resolvePrompt(hand.id, 'not-now')}>Not now</button>`
        : null;
    })()}
    <span class="conversation-dim">${member.present ? 'here now' : ago(member.lastSeen)}</span>
    ${
      conch && member.listed && !member.holdsConch
        ? html`<button class="proj-btn" onClick=${() => post(`/api/threads/${encodeURIComponent(threadId)}/conversation/conch`, { to: member.member.id })}>Give conch</button>`
        : null
    }
  </li>`;
}

/**
 * Where to invite someone into this thread (§5.5): one link to Kingdom's grant form per paired
 * owner, the project's own owner first. Plain links, so the browser opens them on the click itself
 * (a window opened after a read is a popup the browser blocks). With no conversation yet it reads
 * the view itself, again whenever a pairing changes.
 */
export function InviteLinks({ threadId, projectId = null, view = null }) {
  const integrations = kingdomStatus.value?.integrations ?? [];
  const pairings = integrations.map((i) => `${i.id}:${i.status}`).join(',');
  const [read, loaded] = useConversationView(threadId, view ? null : `invites:${pairings}`);
  const source = view ?? read;
  const own = kingdomIntegrationOf(settingsConfig.value, kingdomStatus.value, projectId)?.id;
  const invites = (source?.invites ?? [])
    .filter((candidate) => candidate.url)
    .map((candidate) => {
      const holder = integrations.find((i) => i.id === candidate.kingdomId)?.holder;
      return { ...candidate, label: ownerName(holder) ?? `Kingdom ${candidate.kingdomId}` };
    })
    .sort((a, b) => (b.kingdomId === own) - (a.kingdomId === own));
  if (!source)
    return loaded
      ? html`<span class="conversation-dim">Could not read where to invite from.</span>`
      : html`<span class="conversation-dim">Reading where to invite from…</span>`;
  if (!invites.length)
    return html`<span class="conversation-dim">Kingdom did not describe where to invite from; check Settings → Kingdom.</span>`;
  return html`<span class="conversation-invites">${invites.map(
    (candidate) =>
      html`<a key=${candidate.kingdomId} class="proj-btn" data-invite=${candidate.kingdomId} href=${candidate.url}
        target="_blank" rel="noopener" title=${`Invite as ${candidate.label}, in Kingdom`}>Invite as ${candidate.label}</a>`,
  )}</span>`;
}

/** In-flight reads, so the band, the panel and the agents modal share one GET per change. */
const reading = new Map();
function readView(threadId, lineKey) {
  const key = `${threadId}\n${lineKey}`;
  let read = reading.get(key);
  if (!read) {
    read = fetch(`/api/threads/${encodeURIComponent(threadId)}/conversation`)
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .finally(() => reading.delete(key));
    reading.set(key, read);
  }
  return read;
}

/**
 * The thread's conversation view (members, floor, posts), read only for a thread whose line in the
 * sessions list carries `conversation`, and re-read whenever that line changes. The last view stays
 * until the new one arrives, so counts don't flicker on every post. The second value is true once a
 * read has settled, so a null view after it is a failed read, not one still loading.
 */
export function useConversationView(threadId, line) {
  const [read, setRead] = useState(null);
  // Switching participants can leave the member count unchanged. Recheck on inspection and return.
  const lineKey = JSON.stringify([line, isTabActive('participants')]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-read when the thread's line changes.
  useEffect(() => {
    if (!threadId || !line) return;
    let live = true;
    const refresh = () =>
      readView(threadId, lineKey).then((view) => {
        if (live) setRead({ threadId, view });
      });
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      live = false;
    };
  }, [threadId, lineKey]);
  const settled = !!line && read?.threadId === threadId;
  return [settled ? read.view : null, settled];
}

/**
 * The participants panel, shown on a thread that has a conversation (its line in the sessions list
 * carries `conversation`), or folded to its agents and invite links on any other thread.
 */
export function ParticipantsPanel() {
  const threadId = activeThreadId.value;
  const line = threadData.value?.conversation ?? null;
  const [view] = useConversationView(threadId, line);
  const [open, setOpen] = useState(true);
  if (!threadId) return null;
  const paired = !!settingsConfig.value?.kingdomIntegrations?.length;
  if (!line)
    return html`<div class="conversation-panel conversation-panel--empty">
      <${AgentsLine} threadId=${threadId} view=${null} />
      ${paired ? html`<div class="conversation-floor"><${InviteLinks} threadId=${threadId} projectId=${projectOf(threadId)} /></div>` : null}
    </div>`;
  if (!view) return null;
  const unread = view.posts.filter((p) => p.unread).length;
  const conch = view.floor.mode === 'conch';
  const base = `/api/threads/${encodeURIComponent(threadId)}/conversation`;
  return html`<section class="conversation-panel" aria-label="Conversation participants">
    <button type="button" class="conversation-panel-head" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${Chevron} toward=${open ? 'down' : 'right'} />
      <strong>Conversation</strong>
      <span class="context-bar-chip">${view.members.length} member${view.members.length === 1 ? '' : 's'}</span>
      ${unread ? html`<span class="conversation-unread">${unread} unread</span>` : null}
      ${view.paused ? html`<span class="context-bar-chip conversation-paused">paused (${view.paused.reason === 'depth' ? `${view.depth.count} agent turns` : 'by you'})</span>` : null}
      ${view.held.length ? html`<span class="context-bar-chip">${view.held.length} held</span>` : null}
    </button>
    ${
      open
        ? html`<div class="conversation-panel-body">
        <${AgentsLine} threadId=${threadId} view=${view} />
        <div class="conversation-floor">
          <label>Floor
            <select value=${view.floorFrom === 'thread' ? view.floor.mode : ''}
              onChange=${(e) => post(`${base}/floor`, { mode: e.target.value || null })}>
              <option value="">Inherit (${FLOORS.find(([id]) => id === view.inherited)?.[1] ?? view.inherited})</option>
              ${FLOORS.map(([id, label]) => html`<option value=${id}>${label}</option>`)}
            </select>
          </label>
          <span class="conversation-dim">from ${view.floorFrom}</span>
          <span class="conversation-dim">depth ${view.depth.count}/${view.depth.max}</span>
          ${
            conch
              ? html`<span class="conversation-dim">conch: ${
                  view.floor.holder
                    ? (view.members.find((m) => m.member.id === view.floor.holder.id)
                        ?.displayName ?? view.floor.holder.id)
                    : 'the host'
                }</span>
                ${view.floor.holder ? html`<button class="proj-btn" onClick=${() => post(`${base}/conch`, { to: null })}>Take conch</button>` : null}`
              : null
          }
          <label>Agents
            <select value=${view.settings?.agents ?? ''}
              onChange=${(e) => post(`${base}/agents`, { mode: e.target.value || null })}>
              <option value="">Inherit</option>
              <option value="silent">Agents: listening only</option>
              <option value="drafting">Agents may draft</option>
            </select>
          </label>
          ${
            view.floorFrom === 'shared'
              ? html`<span class="conversation-dim" title="A thread with a member starts from the shared defaults">shared · conch</span>
                <button class="proj-btn" title="Members read from when the thread was shared; this lets them read what came before"
                  onClick=${() => post(`${base}/share-history`)}>Share earlier history</button>`
              : null
          }
          ${
            view.paused
              ? html`<button class="proj-btn proj-btn-ok" onClick=${() => post(`${base}/resume`)}>Resume</button>`
              : html`<button class="proj-btn" onClick=${() => post(`${base}/pause`)}>Pause members</button>`
          }
          ${paired ? html`<${InviteLinks} threadId=${threadId} projectId=${projectOf(threadId)} view=${view} />` : null}
        </div>
        ${
          view.requests?.length
            ? html`<div class="conversation-requests">Asking for the conch: ${view.requests.map(
                (r) =>
                  html`<button class="proj-btn" onClick=${() => post(`${base}/conch`, { to: r.member.id })}>${r.displayName}</button>`,
              )}</div>`
            : null
        }
        <ul class="conversation-members">
          ${view.members.map(
            (member) =>
              html`<${MemberRow} key=${member.member.id} member=${member} threadId=${threadId} conch=${conch} />`,
          )}
        </ul>
        ${
          view.posts.length
            ? html`<ol class="conversation-posts">
            ${view.posts.slice(-20).map(
              (
                p,
              ) => html`<li key=${p.journalSeq} class="conversation-post ${p.unread ? 'is-unread' : ''} ${p.withdrawn ? 'is-withdrawn' : ''}">
                <div class="conversation-post-head">
                  <span class="conversation-post-who">${p.displayName}</span>
                  <span class="conversation-dim">${p.delivery === 'turn' ? 'woke the agent' : 'note'} · ${ago(p.at)}${p.withdrawn ? ' · withdrawn' : ''}</span>
                </div>
                <div class="conversation-post-text">${p.text}</div>
              </li>`,
            )}
          </ol>`
            : html`<div class="conversation-dim">No posts yet.</div>`
        }
      </div>`
        : null
    }
  </section>`;
}

/** A conversations field: its path under `conversations`, its label, and how to read its value. */
const CONVERSATION_FIELDS = [
  ['floor', 'floor', 'Floor', 'Who may post when more than your agent is in a thread.'],
  [
    'maxAgentTurns',
    'maxAgentTurns',
    'Agent turns before a pause',
    'Other parties pause after this many turns in a row without you.',
  ],
  [
    'holdSeconds',
    'conch.holdSeconds',
    'Conch hold (seconds)',
    'How long the conch stays with whoever holds it.',
  ],
  [
    'agentMayPass',
    'conch.agentMayPass',
    'The agent may pass the conch',
    'Off: only people pass the conch.',
  ],
];

const at = (root, path) => path.split('.').reduce((node, key) => node?.[key], root);

/**
 * A project's `conversations` setting (§4.6), one row per field: the value in effect, where it
 * comes from (yours over the repository's over the default) and ⋯ to set it for me or for everyone,
 * through /api/projects/:id/setting like every project setting.
 */
export function ProjectConversations({ projectId }) {
  const [state, setState] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  const load = () =>
    fetch(`${base}/conversations`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setState)
      .catch(() => setState(null));
  // biome-ignore lint/correctness/useExhaustiveDependencies: load once per project.
  useEffect(() => {
    load();
  }, [projectId]);
  if (state === undefined) return html`<div class="settings-empty">Reading conversations…</div>`;
  if (state === null)
    return html`<div class="settings-empty">The conversations setting could not be read.</div>`;
  const save = async (scope, values) => {
    setBusy(true);
    try {
      const res = await fetch(`${base}/setting`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, values }),
      });
      if (!res.ok) return showToast((await res.json()).error || 'Not saved', 'error');
      const cleared = Object.values(values).every((v) => v === null);
      showToast(cleared ? 'Reset' : scope === 'me' ? 'Saved for you' : 'Saved for everyone', 'ok');
      await load();
    } finally {
      setBusy(false);
    }
  };
  const row = ([field, sub, label, help]) => {
    const path = `conversations.${sub}`;
    const value = at(state.settings, sub);
    const layer = {
      mine: at(state.mine, sub) ?? null,
      repository: at(state.repository, sub) ?? null,
      from: state.from[field],
      notForEveryone: null,
    };
    const control =
      field === 'floor'
        ? html`<select class="settings-input small" aria-label=${label} disabled=${busy} value=${value}
            onChange=${(e) => save('me', { [path]: e.target.value })}>
            ${FLOORS.map(([id, text]) => html`<option key=${id} value=${id}>${text}</option>`)}
          </select>`
        : field === 'agentMayPass'
          ? html`<input type="checkbox" aria-label=${label} disabled=${busy} checked=${value}
              onChange=${(e) => save('me', { [path]: e.target.checked })} />`
          : html`<input class="settings-input small" type="number" aria-label=${label} disabled=${busy}
              min=${field === 'holdSeconds' ? 10 : 1} max=${field === 'maxAgentTurns' ? 100 : undefined} value=${value}
              onChange=${(e) => save('me', { [path]: Number(e.target.value) })} />`;
    return html`<${SettingRow} key=${field} path=${path} label=${label} help=${help} busy=${busy}
      source=${sourceOf(layer)} actions=${layeredActions(layer, save, { [path]: value })}>${control}</${SettingRow}>`;
  };
  return html`<section class="settings-card setting-rows conversation-settings" data-setting="conversations">
    ${state.repositoryError ? html`<p class="settings-desc">${state.repositoryFile}: ${state.repositoryError}</p>` : null}
    ${CONVERSATION_FIELDS.map(row)}
  </section>`;
}
