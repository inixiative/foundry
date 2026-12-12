/**
 * @atlas
 * @kind component
 * @partOf feature:viewer
 */
/**
 * One selector for the registered left views. ⌥, and ⌥. step through them.
 *
 * Attention is the open top-level threads that need you, across projects: red (can't proceed) first,
 * then orange (a decision for you: a question, an approval, a request; or an answer you haven't
 * read), by `effectiveCategory`, the one "needs you" definition. A thread only waiting (a plan
 * outcome left on you, a draft, a pause) is in Open, not here (Aron, 2026-11-14: "Attention means I
 * have to look at it, and it needs a decision from me, or it has an answer for me"). A thread that is
 * working, queued or idle drops out and comes back when it hands back. The thread you opened stays
 * listed until you navigate (`attentionHold`); replying to the last one opens its project's page.
 *
 * Open is every open thread across projects except a schedule's runs, in two fixed halves that each
 * scroll on their own: Yours on top, Shared (another party is a member) below. Projects is today's
 * sidebar: the pinned scopes, the project list, and the selected scope's threads. Rows are two
 * lines: the name, then the status icon, the project and any counts. A schedule's runs live in the
 * Scheduled workspace view (schedules.js), never in Open; a schedule's newest run is in Attention
 * only while it waits on you or is stuck (attention.js `promotedRunIds`), and its finished answer
 * is no unread hand-back (Aron, 2026-11-29: "I should be able to look at the scheduler and see less
 * about individual runs… and more about processes that I'm trying to interact with over a long
 * timescale"). Status is this machine and its resources (machine-status.js), a view of its own so
 * the thread views keep the rail's full height (Aron, 2026-11-14).
 */
import { Attention, effectiveCategory, openListRoots, openRoots } from './attention.js';
import { ExtensionBoundary, safeCall } from './error-boundary.js';
import { disableExtension } from './extension-loader.js';
import { IncomingRows } from './incoming.js';
import { html } from './lib.js';
import { MachineStatus } from './machine-status.js';
import { PanelMenu } from './panel-menu.js';
import { Chevron, panelFit, SizeControls } from './panel-sizes.js';
import { ProjectSidebar } from './project-sidebar.js';
import { Pane } from './rail-pane.js';
import { openNewThread } from './run-picker.js';
import { SectionList } from './slot.js';
import {
  activeProjectId,
  activeThreadId,
  attentionHold,
  focusTab,
  leftSize,
  projectSidebarOpen,
  railView,
  selectThread,
  threadData,
  threadLaunch,
} from './store.js';
import { ThreadNode } from './thread-tree.js';
import {
  leftTabs,
  RIGHT_PANEL_FLAG_DEFAULTS,
  readTabInfo,
  registerBuiltinLeftTab,
  resolveActiveId,
  useComponentFlags,
} from './ui-registry.js';

/** Shared: another party (a Signet member) is in the thread. */
const isShared = (node) => (node.conversation?.members ?? 0) > 0;

/** Red before orange in the Attention rail. */
const URGENCY = { problem: 0, attention: 1 };

function renderTabBadge(tab, ctx) {
  if (typeof tab.badge !== 'function') return null;
  if (tab.requiresThread && !ctx.threadId) return null;
  const val = tab.extId
    ? safeCall(tab.extId, () => tab.badge(ctx), null, 'leftTab.badge')
    : tab.badge(ctx);
  if (val === null || val === undefined || val === false || val === 0 || val === '') return null;
  if (typeof val === 'number' || typeof val === 'string') {
    return html`<span class="rail-toggle-badge">${val}</span>`;
  }
  return val;
}

function RailToggle({ activeId, ctx }) {
  const tabs = leftTabs();
  const active = tabs.find((tab) => tab.id === activeId);
  const trigger = ({
    id,
    place,
    open,
  }) => html`<button type="button" class="rail-toggle-btn is-active"
    data-rail-id=${activeId} popovertarget=${id} aria-expanded=${open} onClick=${place}
    title="Choose a view · ⌥, ⌥.">
    <span>${active?.label}</span><${Chevron} toward=${open ? 'up' : 'down'} />
  </button>`;
  return html`<div class="rail-toggle">
    <${PanelMenu} side="left" label="Thread lists" trigger=${trigger}>
      ${(close) =>
        tabs.map(
          (tab) => html`<button key=${tab.id} type="button" class="rail-toggle-btn"
        data-rail-id=${tab.id} aria-pressed=${tab.id === activeId}
        onClick=${() => {
          close();
          focusTab(tab.id);
        }}>
        ${tab.label}${renderTabBadge(tab, ctx)}
      </button>`,
        )}
    </${PanelMenu}>
  </div>`;
}

function OpenRail() {
  const roots = openListRoots();
  const yours = roots.filter((n) => !isShared(n));
  const shared = roots.filter(isShared);
  const selected = activeThreadId.value;
  const rows = (nodes) =>
    nodes.map(
      (n) =>
        html`<${ThreadNode} key=${n.id} thread=${n} selectedId=${selected} onSelect=${selectThread} />`,
    );
  return html`<div class="active-rail">
    <${Pane} title="Yours" count=${yours.length} nodes=${yours} empty="No open threads of your own.">${rows(yours)}</${Pane}>
    <${Pane} title="Shared" count=${shared.length} nodes=${shared} empty="No thread is shared with anyone." lead=${html`<${IncomingRows} />`}>${rows(shared)}</${Pane}>
  </div>`;
}

function AttentionRail() {
  const selected = activeThreadId.value;
  const needs = openRoots()
    .map((node) => ({ node, cat: effectiveCategory(node) }))
    .filter(({ node, cat }) => cat in URGENCY || node.id === attentionHold.value)
    .sort((a, b) => (URGENCY[a.cat] ?? 2) - (URGENCY[b.cat] ?? 2))
    .map(({ node }) => node);
  return html`<div class="active-rail">
    <${Pane} title="Needs you" count=${needs.length} nodes=${needs} empty="Nothing needs you. Open shows what's running.">
      ${needs.map((n) => html`<${ThreadNode} key=${n.id} thread=${n} selectedId=${selected} onSelect=${selectThread} />`)}
    </${Pane}>
  </div>`;
}

registerBuiltinLeftTab({
  id: 'attention',
  label: 'Attention',
  info: 'Open threads that need your decision or answer',
  row: 0,
  wideShare: false,
  render: () => html`<${AttentionRail} />`,
});
registerBuiltinLeftTab({
  id: 'open',
  label: 'Open threads',
  badge: () => openListRoots().length,
  info: 'Every open thread across your projects',
  row: 0,
  wideShare: false,
  render: () => html`<${OpenRail} />`,
});
registerBuiltinLeftTab({
  id: 'projects',
  label: 'Projects',
  info: 'Projects, pinned scopes, and their threads',
  row: 0,
  wideShare: true,
  render: () => html`<${ProjectSidebar} />`,
});
registerBuiltinLeftTab({
  id: 'status',
  label: 'Status',
  info: 'This machine, daemon health, and resources',
  row: 1,
  wideShare: false,
  render: () => html`<${MachineStatus} />`,
});

const LEFT_RAIL_CONTROLS = [
  { id: 'size-controls', render: () => html`<${SizeControls} side="left" />` },
];

export function NavRail({ onSpanSelect } = {}) {
  if (leftSize.value === 'hidden') return html`<div class="panel-hidden" aria-hidden="true"></div>`;
  // Folded, the rail is today's thin strip of project dots.
  if (!projectSidebarOpen.value || panelFit.value.leftFolded)
    return html`<${ProjectSidebar} folded=${true} />`;
  const tabs = leftTabs();
  const activeId = resolveActiveId(tabs, railView.value, 'attention');
  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const threadId = activeThreadId.value;
  const projectId = activeProjectId.value;
  const flags = useComponentFlags('rightPanel', RIGHT_PANEL_FLAG_DEFAULTS);
  const ctx = {
    railView: activeId,
    activeThreadId: threadId,
    threadId,
    projectId,
    thread: threadData.value,
    launch: threadLaunch.value,
    flags,
    side: 'left',
    onSpanSelect,
  };
  const movedFromRight = activeTab?.defaultSide === 'right';
  const needsThread = Boolean(activeTab?.requiresThread);
  const hasThread = Boolean(threadId && threadData.value);

  let body = null;
  if (activeTab) {
    if (movedFromRight) {
      if (needsThread && !hasThread) {
        body = html`<div class="rail-moved-frame rp-frame" role="tabpanel" aria-label=${activeTab.label}>
          <header class="rp-tab-head">
            <h2 class="rp-title">${activeTab.label}</h2>
          </header>
          <div class="rail-empty">Select a thread to view ${activeTab.label}</div>
        </div>`;
      } else {
        const info = readTabInfo(activeTab, ctx, 'leftTab.info');
        body = html`<div class="rail-moved-frame rp-frame" role="tabpanel" aria-label=${activeTab.label}>
          <header class="rp-tab-head">
            <h2 class="rp-title">${activeTab.label}</h2>
            ${info ? html`<div class="rp-info">${info}</div>` : null}
          </header>
          ${
            activeTab.extId
              ? html`<${ExtensionBoundary} key=${activeTab.id} extId=${activeTab.extId} slot="leftRail.tabs" onDisable=${disableExtension} render=${activeTab.render} ctx=${ctx} />`
              : activeTab.render(ctx)
          }
        </div>`;
      }
    } else {
      body = activeTab.extId
        ? html`<${ExtensionBoundary} key=${activeTab.id} extId=${activeTab.extId} slot="leftRail.tabs" onDisable=${disableExtension} render=${activeTab.render} ctx=${ctx} />`
        : activeTab.render(ctx);
    }
  }

  return html`<div class="nav-rail">
    <div class="rail-head-row">
      <${RailToggle} activeId=${activeId} ctx=${ctx} />
      ${
        activeId !== 'attention' &&
        tabs.some((tab) => tab.id === 'attention') &&
        html`<button type="button" class="rail-attention"
        title="Attention" aria-label="Attention" onClick=${() => focusTab('attention')}><${Attention} nodes=${openRoots()} /></button>`
      }
      <button type="button" class="rail-new-thread" aria-label="New thread" title="New thread · ⌥N" onClick=${() => openNewThread()}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M18 3a2 2 0 0 1 3 3L11 16l-4 1 1-4Z"/></svg>
      </button>
      <${SectionList} slot="leftRail.controls" items=${LEFT_RAIL_CONTROLS} context=${ctx} />
    </div>
    ${body}
  </div>`;
}
