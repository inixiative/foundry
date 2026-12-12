/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
/**
 * The Plan: what this thread is doing and where it stands, without scrolling the conversation.
 *
 * Start with what needs a reply. Prefer recorded outcomes over inferred steps, then show
 * the lifecycle, recorded decisions and provenance. Empty sections stay out of the way.
 */

import { useFlowStream } from './graph-view.js';
import { html, useState } from './lib.js';
import { liveThreadStatus, liveWorkLabel } from './live-state.js';
import { LifecycleStrip } from './loop-view.js';
import { InlineMarkdown } from './markdown.js';
import { buildChecklist, progress } from './plan-checklist.js';
import { STATES, StatusIcon } from './status-icons.js';
import {
  activeThreadId,
  allThreads,
  authFetch,
  commentOn,
  createThread,
  executeAction,
  focusTab,
  focusTurnId,
  messages,
  selectThread,
  showThreadView,
  showToast,
  threadData,
  threadStatusOf,
  waitingFor,
} from './store.js';
import { ReferenceChips, threadName } from './thread-labels.js';
import { promptState } from './thread-status.js';

function Line({ label, children }) {
  return html`<div class="plan-line"><span class="plan-label">${label}</span><div class="plan-value">${children}</div></div>`;
}

const openTurn = (turnId) => {
  showThreadView();
  focusTurnId.value = turnId;
};

function ChildNode({ child }) {
  return html`<li class="plan-child">
    <button class="rp-link plan-link" onClick=${() => selectThread(child.threadId)}>
      <${StatusIcon} state=${child.state} still=${true} /> ${child.name}
    </button>
  </li>`;
}

function Step({ step, turnLabel }) {
  const [open, setOpen] = useState(true);
  const kids = step.children.length;
  return html`<li class="plan-step" data-state=${step.state}>
    <div class="plan-step-row">
      ${
        kids
          ? html`<button class="plan-caret" aria-expanded=${open} aria-label=${open ? 'Collapse' : 'Expand'}
              onClick=${() => setOpen(!open)}>${open ? '▾' : '▸'}</button>`
          : html`<span class="plan-caret-space"></span>`
      }
      <${StatusIcon} state=${step.state} still=${true} />
      <${InlineMarkdown} className="plan-step-text" text=${step.text} />
      ${
        step.when
          ? html`<button class="plan-when" title="Open this turn in Thread" onClick=${() => openTurn(step.when)}>${turnLabel(step.when)}</button>`
          : null
      }
      <button type="button" class="comment-btn" title="Comment on this step"
        onClick=${() => commentOn({ kind: 'plan-step', label: `Plan › ${step.text}`, ...(step.when ? { turnId: step.when } : {}) })}>Comment</button>
    </div>
    ${kids && open ? html`<ul class="plan-children">${step.children.map((c) => html`<${ChildNode} key=${c.threadId} child=${c} />`)}</ul>` : null}
  </li>`;
}

/** The technical plan's decisions, as chips. */
const DECISIONS = {
  reuse: ['Reuse', 'uses what exists as is'],
  extend: ['Extend', 'adds to an existing system'],
  new: ['New system', 'nothing fits; the reason says why'],
  combine: ['Combine', 'merges with other work'],
  refactor: ['Refactor', 'moves old code onto it'],
  migrate: ['Migrate after', 'a data change once this lands'],
  none: ['None', 'nothing to do'],
};
const MARK = { done: '✓', doing: '◐', you: '!' };

/** The person ticking an outcome: done ↔ todo through the plan route, which marks without a milestone. */
async function patchOutcome(threadId, outcome, status) {
  try {
    const res = await authFetch(`/api/threads/${encodeURIComponent(threadId)}/plan`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outcome, status }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Error(data.error ?? res.statusText);
    if (data.meta) threadData.value = { ...threadData.value, meta: data.meta };
  } catch (error) {
    showToast(`Could not update the outcome: ${error.message}`, 'error');
  }
}

function PlanItem({ item, status, threadId }) {
  const box = status
    ? threadId
      ? html`<button type="button" class="plan-box s-${status}"
          title=${status === 'done' ? 'Reopen this outcome' : 'Tick this outcome off'}
          aria-label=${status === 'done' ? `Reopen "${item.text}"` : `Tick off "${item.text}"`}
          onClick=${() => patchOutcome(threadId, item.text, status === 'done' ? 'todo' : 'done')}>${MARK[status] ?? ''}</button>`
      : html`<span class="plan-box s-${status}" title=${status === 'you' ? 'waits on you' : status}>${MARK[status] ?? ''}</span>`
    : html`<span class="plan-dot"></span>`;
  return html`<li class="plan-item">
    ${box}
    <div><b><${InlineMarkdown} text=${item.text} /></b>${item.detail ? html`<small><${InlineMarkdown} text=${item.detail} /></small>` : null}</div>
  </li>`;
}

/** Outcomes under their group heads, in the order groups first appear; ungrouped outcomes keep no head. */
function groupedOutcomes(outcomes) {
  const groups = [];
  for (const outcome of outcomes) {
    const name = outcome.group ?? null;
    let entry = groups.find((g) => g.name === name);
    if (!entry) {
      entry = { name, items: [] };
      groups.push(entry);
    }
    entry.items.push(outcome);
  }
  return groups;
}

function PlanSection({ title, sub, items }) {
  if (!items?.length) return null;
  return html`<section class="plan-section" aria-label=${title}>
    <header class="plan-section-head"><h3 title=${sub}>${title}</h3></header>
    <ul class="plan-items">${items.map((it, i) => html`<${PlanItem} key=${i} item=${it} />`)}</ul>
  </section>`;
}

export function Plan() {
  const data = threadData.value;
  const threadId = activeThreadId.value;
  const flow = useFlowStream(threadId, !!threadId);
  if (!data || !threadId) return html`<div class="rp-empty">Open a thread to see its plan.</div>`;
  const meta = data.meta || {};
  const state = threadStatusOf(threadId, liveThreadStatus(messages.value));
  const lastAgent = [...messages.value].reverse().find((m) => m.actor === 'agent');
  const waiting = waitingFor(threadId);
  const parent = meta.parentThreadId
    ? allThreads.value.find((t) => t.threadId === meta.parentThreadId)
    : null;
  const refs = meta.context?.references ?? [];
  const turns = flow.turns ?? [];
  const order = new Map(turns.map((t, i) => [t.turnId, i + 1]));
  const turnLabel = (turnId) => (order.has(turnId) ? `t${order.get(turnId)}` : 'turn');
  const children = allThreads.value
    .filter((t) => t.meta?.parentThreadId === threadId)
    .map((t) => ({
      threadId: t.threadId,
      name: threadName(t),
      state: threadStatusOf(t.threadId),
      parentTurnId: t.meta?.parentTurnId,
    }));
  const checklist = buildChecklist({ turns, children, needsYou: waiting.length > 0 });
  const recorded = meta.plan ?? {};
  const { done, total } = progress(checklist, recorded.outcomes);

  return html`<article class="plan">
      ${
        waiting.length
          ? html`<${Line} label="Needs you">
            <ul class="plan-needs">${waiting.map(
              (p) => html`<li key=${p.id}>
                <${StatusIcon} state=${promptState(p)} still=${true} />
                <span>${p.message}</span>
                <button class="rp-link" onClick=${showThreadView}>Answer in Thread</button>
              </li>`,
            )}</ul>
          </${Line}>`
          : null
      }
    <section class="plan-section plan-checklist" aria-label="Checklist">
      <header class="plan-section-head">
        <h3>${recorded.outcomes?.length ? 'Your outcomes' : 'Checklist'}</h3>
        ${total ? html`<span class="rp-dim">${done} of ${total} done</span>` : null}
      </header>
      ${
        recorded.outcomes?.length
          ? groupedOutcomes(recorded.outcomes).map(
              (g) => html`<div key=${g.name ?? ''} class="plan-group">
                ${g.name ? html`<div class="plan-group-head">${g.name}</div>` : null}
                <ul class="plan-items">${g.items.map((o) => html`<${PlanItem} key=${o.text} item=${o} status=${o.status} threadId=${threadId} />`)}</ul>
              </div>`,
            )
          : checklist.goals.length
            ? checklist.goals.map(
                (g) => html`<div key=${g.source} class="plan-goal">
                  <ul class="plan-steps">${g.steps.map((s) => html`<${Step} key=${s.text} step=${s} turnLabel=${turnLabel} />`)}</ul>
                </div>`,
              )
            : html`<div class="rp-dim">No steps recorded in recent turns.</div>`
      }
      ${
        checklist.loose.length
          ? html`<div class="plan-goal">
              <div class="plan-goal-text">Child threads</div>
              <ul class="plan-children">${checklist.loose.map((c) => html`<${ChildNode} key=${c.threadId} child=${c} />`)}</ul>
            </div>`
          : null
      }
    </section>

    ${recorded.updatedAt && html`<p class="plan-intro">Last recorded by the agent ${new Date(recorded.updatedAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}</p>`}
    <section class="plan-lifecycle" aria-label="Where the work stands">
      <button type="button" class="rp-link" onClick=${() => focusTab('loop')}>Work loop →</button>
      <${LifecycleStrip} turns=${turns} meta=${meta} showNow=${true} />
    </section>

    <${PlanSection} title="Pain and friction" sub="what this removes" items=${recorded.pains} />
    <${PlanSection} title="Strategy" sub="how to get there"
      items=${recorded.strategy?.length ? recorded.strategy : checklist.goals.filter((g) => g.goal).map((g) => ({ text: g.goal }))} />
    <${PlanSection} title="Reasons" sub="why this way, and not the alternatives" items=${recorded.reasons} />

    ${
      !!recorded.technical?.length &&
      html`<section class="plan-section" aria-label="Technical plan">
      <header class="plan-section-head"><h3>Technical plan</h3></header>
      <div class="plan-tech">${recorded.technical.map(
        (r, i) => html`<div key=${i} class="plan-tech-row">
                <span class="plan-tech-concern">${r.concern}</span>
                <span class="plan-decision d-${r.decision}" title=${DECISIONS[r.decision]?.[1] ?? ''}>${DECISIONS[r.decision]?.[0] ?? r.decision}</span>
                <span class="plan-tech-system"><code class="cmd">${r.system}</code>${r.path ? html`<small>${r.path}</small>` : null}</span>
                <${InlineMarkdown} className="plan-tech-reason" text=${r.reason} />
              </div>`,
      )}</div>
    </section>`
    }
    <section class="plan-about" aria-label="About">
      <header class="plan-section-head"><h3>About this thread</h3></header>
      ${meta.description && meta.description !== threadName(data) ? html`<p class="plan-desc">${meta.description}</p>` : null}

      <${Line} label="From">
        ${parent ? html`<button class="rp-link plan-link" onClick=${() => selectThread(parent.threadId)}>Started from “${threadName(parent)}”</button>` : null}
        ${meta.spawn?.description ? html`<div>${meta.spawn.description}</div>` : null}
        ${refs.length ? html`<div class="plan-refs"><${ReferenceChips} meta=${meta} /></div>` : null}
        ${!parent && !meta.spawn && !refs.length ? html`<span class="rp-dim">You started it here.</span>` : null}
      </${Line}>

      <${Line} label="Now">
        <span class="plan-now"><${StatusIcon} state=${state} still=${true} /> ${STATES[state]?.label}${lastAgent?.streaming ? ` · ${liveWorkLabel(lastAgent)}` : ''}</span>
      </${Line}>

      <div class="plan-actions">
        <button class="proj-btn" onClick=${() => createThread({ description: `Follow-up to: ${threadName(data)}`, branch: meta.context?.branch ?? meta.branch ?? undefined })}>New follow-up</button>
        <button class="proj-btn" onClick=${() => executeAction('thread:archive', threadId)}>Close thread</button>
      </div>
    </section>



  </article>`;
}
