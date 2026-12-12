/**
 * @atlas
 * @kind component
 * @partOf feature:threadTree, feature:viewer
 */
/**
 * Thread list — the lower half of the navigation column: the threads of the selected scope
 * (a project, Global, or Forge Master's one thread), each with its status, branch and references.
 */

import { ChorusBadges } from './chorus-badges.js';
import { FeedbackStrip, feedbackIn } from './feedback.js';
import { html, useLayoutEffect, useRef, useState } from './lib.js';
import { DeviceBadge } from './machine-icons.js';
import { RenameModal } from './modal.js';
import { openNewThread } from './run-picker.js';
import {
  isSnoozed,
  snooze,
  snoozeCondition,
  snoozedUntil,
  snoozeUntilQuotaReset,
  tomorrowMorning,
  unsnooze,
} from './snooze.js';
import { isDangerous, STATES, StatusIcon } from './status-icons.js';
import {
  activePanel,
  activeThreadId,
  allThreads,
  executeAction,
  openProjectHome,
  projectListScope,
  promptCounts,
  prompts,
  railExpanded,
  renameThread,
  selectScope,
  selectThread,
} from './store.js';
import {
  harnessName,
  isUnnamed,
  nameSourceLabel,
  projectLabel,
  threadName,
  threadPlace,
} from './thread-labels.js';
import {
  backgroundJobsOf,
  CLOSED_STATUSES,
  categoryOf,
  statusText,
  subagentParentOf,
  threadState,
} from './thread-status.js';

// ---------------------------------------------------------------------------
// Subagent toggle: a counter on the row that steps closed → active → active + finished → closed
// ---------------------------------------------------------------------------

/** A subagent is active while it runs or waits on the person; otherwise it has finished. */
const isActive = (child) => ['working', 'attention'].includes(categoryOf(nodeState(child)));

const CLOSED = 0;
const ACTIVE = 1;
const ALL = 2;

/** The next step, skipping one with nothing new to show. */
export function nextSubagentStep(step, active, finished) {
  if (step === CLOSED) return active ? ACTIVE : finished ? ALL : CLOSED;
  if (step === ACTIVE) return finished ? ALL : CLOSED;
  return CLOSED;
}

const contains = (node, id) => (node.children || []).some((c) => c.id === id || contains(c, id));

/** Where a row starts: closed, unless the selected thread sits under it. */
function startingStep(children, selectedId) {
  const holder = children.find((c) => c.id === selectedId || contains(c, selectedId));
  if (!holder) return CLOSED;
  return isActive(holder) ? ACTIVE : ALL;
}

// ---------------------------------------------------------------------------
// Thread actions — overflow menu per thread (mirrors MessageActions)
// ---------------------------------------------------------------------------

/** A thread's ⋯ menu. `lead` items (the Board's Open, Another thread for this) come first. */
export function ThreadActions({ thread, lead = [] }) {
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [at, setAt] = useState(null);
  const trigger = useRef(null);
  // Fixed to the viewport beside the ⋯ button, so the list's scroll frame never clips the menu.
  useLayoutEffect(() => {
    if (!open) return;
    const r = trigger.current?.getBoundingClientRect();
    if (r)
      setAt({
        left: Math.max(8, Math.min(window.innerWidth - 248, r.right - 240)),
        top: Math.min(window.innerHeight - 320, r.bottom + 2),
      });
  }, [open]);
  const toggle = (e) => {
    e.stopPropagation();
    setOpen((v) => !v);
  };
  const run = (kind) => (e) => {
    e.stopPropagation();
    setOpen(false);
    executeAction(kind, thread.id);
  };
  const local = (fn) => (e) => {
    e.stopPropagation();
    setOpen(false);
    fn();
  };

  const status = thread.status || 'idle';
  const canPause = status === 'active' || status === 'idle';
  const canResume = status === 'waiting';
  const isArchived = CLOSED_STATUSES.has(status);

  return html`
    <div class="thread-actions ${open ? 'thread-actions-open' : ''}">
      <button ref=${trigger} class="thread-action-btn thread-action-trigger" onClick=${toggle}
        title="Thread actions" aria-haspopup="menu" aria-expanded=${open}>⋯</button>
      ${
        open
          ? html`<div class="thread-action-menu" role="menu" style=${at ? `position:fixed;left:${at.left}px;top:${at.top}px;right:auto;min-width:240px` : ''} onClick=${(e) => e.stopPropagation()}>
        ${lead.map((item) => html`<button key=${item.label} role="menuitem" onClick=${local(item.onClick)}>${item.label}</button>`)}
        ${canPause ? html`<button role="menuitem" onClick=${run('thread:pause')}>Pause</button>` : null}
        ${canResume ? html`<button role="menuitem" onClick=${run('thread:resume')}>Resume</button>` : null}
        ${!isArchived ? html`<button role="menuitem" onClick=${run('thread:archive')}>Archive</button>` : null}
        ${
          isSnoozed(thread.id)
            ? html`<button role="menuitem" onClick=${local(() => unsnooze(thread.id))}>Wake it (snoozed until ${snoozeCondition(thread.id) === 'quota-reset' ? 'the quota resets, ' : ''}${new Date(snoozedUntil(thread.id)).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })})</button>`
            : !isArchived
              ? html`<div class="thread-action-group" role="group" aria-label="Snooze">
                  <span class="thread-action-label">Snooze</span>
                  <button role="menuitem" onClick=${local(() => snooze(thread.id, Date.now() + 3_600_000))}>1 hour</button>
                  <button role="menuitem" onClick=${local(() => snooze(thread.id, tomorrowMorning()))}>Until tomorrow</button>
                  <button role="menuitem" onClick=${local(() => snoozeUntilQuotaReset(thread.id))}>Until quota resets</button>
                  <button role="menuitem" disabled title="Foundry doesn't track CI for a thread yet">Until CI finishes · not built</button>
                </div>`
              : null
        }
        <button role="menuitem" onClick=${run('thread:inspect')}>Inspect</button>
        <button role="menuitem" onClick=${(e) => {
          e.stopPropagation();
          setOpen(false);
          setRenaming(true);
        }}>Rename</button>
      </div>`
          : null
      }
      ${
        renaming
          ? html`<${RenameModal} title="Rename thread" label="Thread name" value=${thread.name}
              onClose=${() => setRenaming(false)} onSave=${(next) => renameThread(thread.id, next)} />`
          : null
      }
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Thread node — shows metadata (model, temp, agent count, layers)
// ---------------------------------------------------------------------------

/** Rows for a list of listed threads: children nest under their parent; unread member posts rise. */
export function threadTree(threads) {
  const nodeById = new Map(
    threads.map((t) => [
      t.threadId,
      {
        id: t.threadId,
        status: t.meta?.status || 'idle',
        name: threadName(t),
        unnamed: isUnnamed(t),
        nameSource: t.title?.source || null,
        meta: t.meta || {},
        branch: threadPlace(t.meta).branch,
        cwd: t.meta?.cwd || null,
        parentThreadId: subagentParentOf(t.meta),
        conversation: t.conversation || null,
        lastTurn: t.lastTurn || null,
        permissionMode: t.permissionMode || null,
        children: [],
      },
    ]),
  );
  const roots = [];
  for (const node of nodeById.values()) {
    const parent = node.parentThreadId ? nodeById.get(node.parentThreadId) : null;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  // A thread with an unread member post rises to the top (a post revived it).
  roots.sort((a, b) => (b.conversation?.unread ? 1 : 0) - (a.conversation?.unread ? 1 : 0));
  return roots;
}

/** A row's status: its own fields, its pending prompts, and whether a child (a subagent) is working. */
export function nodeState(node) {
  const childrenWorking = (node.children || []).some((c) => categoryOf(nodeState(c)) === 'working');
  return threadState(node, {
    prompts: prompts.value.filter((p) => p.threadId === node.id),
    childrenWorking,
  });
}

export function ThreadNode({ thread, depth = 0, selectedId, onSelect, inactive = false }) {
  const children = thread.children || [];
  // Subagents start folded; the Running panel's reveal (railExpanded) opens the active ones.
  const [chosen, setStep] = useState(() => startingStep(children, selectedId));
  const step = chosen === CLOSED && railExpanded.value.has(thread.id) ? ACTIVE : chosen;
  const isSelected = selectedId === thread.id;
  const activeChildren = children.filter(isActive);
  const finishedChildren = children.filter((c) => !isActive(c));
  const failedRuns = finishedChildren.filter((c) => nodeState(c) === 'error').length;
  const hasChildren = children.length > 0;
  const next = nextSubagentStep(step, activeChildren.length, finishedChildren.length);
  const shown =
    step === ALL ? [...activeChildren, ...finishedChildren] : step === ACTIVE ? activeChildren : [];
  const jobs = backgroundJobsOf(thread);
  const counter = [
    jobs ? `${jobs} job${jobs === 1 ? '' : 's'} running` : null,
    activeChildren.length ? `${activeChildren.length} active` : null,
    finishedChildren.length ? `${finishedChildren.length} finished` : null,
    failedRuns ? `${failedRuns} failed` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  const nextTitle =
    next === ACTIVE
      ? 'Show active subagents'
      : next === ALL
        ? 'Show finished subagents too'
        : 'Fold subagents';

  return html`
    <div class="tree-level" style="padding-left: ${depth ? 8 : 0}px">
      <div
        class="tree-node tree-node--two ${isSelected ? 'selected' : ''} ${inactive ? 'dimmed' : ''}"
        onClick=${() => onSelect(thread.id)}
        title=${`${thread.name} · ${projectLabel(thread.meta.projectId)}`}
      >
        <div class="tree-row tree-row--name">
          <span class="tree-label ${thread.unnamed ? 'tree-label--unnamed' : ''}" data-name-source=${thread.nameSource || ''}
            title=${`${thread.id}${thread.nameSource ? ` · ${nameSourceLabel[thread.nameSource]}` : ''}`}>${thread.name}</span>
          <${ThreadActions} thread=${thread} />
        </div>
        <div class="tree-row tree-row--meta">
          <${StatusIcon} state=${nodeState(thread)} />
          <span class=${`row-status${nodeState(thread) === 'done' && statusText(thread, 'done') ? ' row-done' : ''}`} title=${statusText(thread, nodeState(thread)) && nodeState(thread) === 'done' ? 'Your next message clears it' : null}>${statusText(thread, nodeState(thread)) ?? STATES[nodeState(thread)]?.label ?? nodeState(thread)}</span>
          <span class="row-project" title=${thread.meta.worker ? `Runs on ${thread.meta.worker}` : null}>· ${projectLabel(thread.meta.projectId)}${thread.meta.worker ? ` · ${harnessName(thread.meta.worker) ?? thread.meta.worker}` : ''}</span>
          <${DeviceBadge} thread=${thread} />
          ${isDangerous(thread.permissionMode) ? html`<span class="row-dangerous" title="Dangerous: every permission check is skipped">Dangerous</span>` : null}
          ${
            thread.conversation?.unread
              ? html`<span class="row-count conversation-unread-badge" title="${thread.conversation.unread} unread member post${thread.conversation.unread > 1 ? 's' : ''}">${thread.conversation.unread}</span>`
              : null
          }
          ${
            thread.conversation?.paused
              ? html`<span class="row-count conversation-paused-badge" title="Conversation paused">paused</span>`
              : null
          }
          ${(() => {
            const count = (promptCounts.value || {})[thread.id] || 0;
            return count > 0
              ? html`<span class="row-count prompt-badge ${count > 2 ? 'urgent' : ''}" title="${count} pending prompt${count > 1 ? 's' : ''}">${count}</span>`
              : null;
          })()}
        </div>
      </div>

      ${
        hasChildren
          ? html`<button type="button" class="subagent-toggle" data-step=${step}
              aria-expanded=${step !== CLOSED} title=${nextTitle}
              onClick=${(e) => {
                e.stopPropagation();
                if (next === CLOSED)
                  railExpanded.value = new Set(
                    [...railExpanded.value].filter((id) => id !== thread.id),
                  );
                setStep(next);
              }}>
              <span class="subagent-toggle-caret">${step === CLOSED ? '▸' : step === ACTIVE ? '▾' : '▴'}</span>
              <span class="subagent-toggle-count">${counter}</span>
            </button>`
          : jobs
            ? html`<div class="subagent-toggle" data-step="jobs"><span class="subagent-toggle-count">${counter}</span></div>`
            : null
      }
      ${shown.map(
        (child) =>
          html`<${ThreadNode}
            key=${child.id} thread=${child} depth=${depth + 1}
            selectedId=${selectedId} onSelect=${onSelect} inactive=${!isActive(child)}
          />`,
      )}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Collapsible section with optional [+] button
// ---------------------------------------------------------------------------

// Signals for creation mode (consumed by detail-drawer)
/** In the Feedback scope, below its threads: feedback by project, where it was given, one click away. */
function FeedbackByProject() {
  const items = feedbackIn();
  const scopes = new Map();
  for (const item of items) {
    const key = item.projectId ?? null;
    const entry = scopes.get(key) ?? { open: 0, total: 0 };
    entry.total++;
    if (item.inbox === 'open') entry.open++;
    scopes.set(key, entry);
  }
  return html`
    <section class="thread-list" aria-label="Feedback by project">
      <div class="sidebar-header">
        <span class="sidebar-section-title">BY PROJECT</span>
        <span class="sidebar-scope-chip scope-global">Feedback</span>
      </div>
      <div class="sidebar-threads-list">
        ${
          scopes.size
            ? [...scopes].map(
                ([
                  projectId,
                  counts,
                ]) => html`<button type="button" key=${projectId ?? '*'} class="feedback-scope-row"
                  onClick=${() => {
                    selectScope(projectId);
                    activePanel.value = 'feedback';
                  }}>
                  <span>${projectLabel(projectId)}</span>
                  <span class="feedback-dim">${counts.open} open / ${counts.total}</span>
                </button>`,
              )
            : html`<div class="sidebar-empty">No feedback yet</div>`
        }
      </div>
    </section>
  `;
}

/** The selected scope's threads: a project's, Global's, or a Foundry scope's (Forge Master, Feedback). */
export function ThreadList() {
  const scope = projectListScope();
  const forge = scope === '@forge';
  const inbox = scope === '@feedback';
  const pinned = forge || inbox;
  const selectedThread = activeThreadId.value;
  const activeProject = pinned ? null : scope;
  const scopeLabel = forge ? 'Forge Master' : inbox ? 'Feedback' : projectLabel(activeProject);
  const empty = forge
    ? 'No Forge Master threads yet: ask it about this Foundry'
    : inbox
      ? 'No Feedback threads yet: work through the inbox with one'
      : activeProject
        ? 'No threads in this project'
        : 'No threads';

  // Filter to the selected scope so ThreadList stays scope-accurate even while `threads:all` streams
  // for a cross-project tab open on the opposite pane.
  const scopedThreads = allThreads.value.filter((t) => {
    if (forge) return t.scope === 'forge';
    if (inbox) return t.scope === 'feedback';
    if (activeProject) return (t.meta?.projectId ?? null) === activeProject && !t.scope;
    return !t.meta?.projectId && !t.scope;
  });
  const threadNodes = threadTree(scopedThreads);

  return html`
    <section class="thread-list" aria-label="Threads">
      <div class="sidebar-header">
        <span class="sidebar-section-title">THREADS</span>
        <span class="sidebar-scope-chip ${activeProject ? 'scope-project' : 'scope-global'}" title=${scopeLabel}>${scopeLabel}</span>
        ${activeProject ? html`<${ChorusBadges} projectId=${activeProject} />` : null}
      </div>

      <div class="scope-actions">
        ${!pinned && html`<button type="button" class="project-home-link" onClick=${() => openProjectHome(activeProject)}>${activeProject ? 'Project home' : 'Global home'}</button>`}
        <button type="button" class="rail-new-thread rail-new-thread--block" onClick=${() => openNewThread({ where: scope })}>+ New thread</button>
      </div>
      ${activeProject ? html`<${FeedbackStrip} projectId=${activeProject} />` : null}

      <div class="sidebar-threads-list">
        ${
          threadNodes.length > 0
            ? threadNodes.map(
                (t) => html`
            <${ThreadNode} key=${t.id} thread=${t} selectedId=${selectedThread} onSelect=${selectThread} />
          `,
              )
            : html`<div class="sidebar-empty">${empty}</div>`
        }
      </div>
    </section>
    ${inbox ? html`<${FeedbackByProject} />` : null}
  `;
}
