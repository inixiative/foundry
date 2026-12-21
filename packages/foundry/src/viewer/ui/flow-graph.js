/**
 * @atlas
 * @kind component
 * @partOf feature:flow, feature:viewer
 */
/**
 * Graph builders for the viewer's graph panel: recorded data in, positioned nodes and edges out.
 * No DOM. Every builder reads what the runtime recorded (thread meta, the `flow:<threadId>` stream's
 * bounded turn records) through the inspector's existing extractors; absent data yields absent
 * nodes, never inferred ones.
 *
 *   applyFlowFrame   `flow:<threadId>` snapshot/append → panel state
 *   threadGraph      thread + subagent hierarchy (meta.parentThreadId), big subtrees folded
 *   turnFlowGraph    one turn's loop: input → Wardens → sealed plan → layers → executor → delivery ∥ guards ∥ tasks
 */

import { outcomeLabel, outcomeTone } from './call-outcome.js';
import { deliverySummary, guardOutcomes, wardenParticipants } from './inspector-data.js';
import { CLOSED_STATUSES } from './thread-status.js';

// ---------------------------------------------------------------------------
// Stream state
// ---------------------------------------------------------------------------

/** @param {string | null} [threadId] */
export const emptyFlow = (threadId = null) => ({
  threadId,
  journal: 'loading',
  error: null,
  turns: [],
  limits: { turns: 16 },
});

/** Apply one `flow:<threadId>` frame. Returns the same object when nothing changed. */
export function applyFlowFrame(state, frame) {
  // The server refused the open: the thread is gone.
  if (frame.action === 'rejected') return { ...emptyFlow(state.threadId), journal: 'rejected' };
  const payload = frame.payload;
  if (frame.action === 'snapshot') {
    return {
      threadId: payload.threadId,
      journal: payload.journal,
      error: payload.error ?? null,
      turns: sortTurns(payload.turns ?? []),
      limits: payload.limits ?? state.limits,
    };
  }
  if (payload.kind === 'turn') {
    const rest = state.turns.filter((turn) => turn.turnId !== payload.turn.turnId);
    // A turn read after a failed listing proves the journal readable again.
    return {
      ...state,
      journal: state.journal === 'error' ? 'available' : state.journal,
      error: state.journal === 'error' ? null : state.error,
      turns: sortTurns([...rest, payload.turn]).slice(-state.limits.turns),
    };
  }
  return state;
}

const sortTurns = (turns) =>
  turns.slice().sort((a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity));

// ---------------------------------------------------------------------------
// Shared layout
// ---------------------------------------------------------------------------

export const NODE_W = 176;
export const NODE_H = 46;
const COL_GAP = 64;
const ROW_GAP = 18;

/** Column layout: each node carries `col`; rows stack within a column, centred on the tallest column. */
export function layoutColumns(
  nodes,
  { colGap = COL_GAP, rowGap = ROW_GAP, nodeW = NODE_W, nodeH = NODE_H } = {},
) {
  const columns = new Map();
  for (const node of nodes) {
    if (!columns.has(node.col)) columns.set(node.col, []);
    columns.get(node.col).push(node);
  }
  const tallest = Math.max(0, ...[...columns.values()].map((list) => list.length));
  const height = tallest * nodeH + Math.max(0, tallest - 1) * rowGap;
  const order = [...columns.keys()].sort((a, b) => a - b);
  order.forEach((col, index) => {
    const list = columns.get(col);
    const own = list.length * nodeH + (list.length - 1) * rowGap;
    for (const [row, node] of list.entries())
      Object.assign(node, {
        x: index * (nodeW + colGap),
        y: (height - own) / 2 + row * (nodeH + rowGap),
        w: nodeW,
        h: nodeH,
      });
  });
  return {
    width: Math.max(nodeW, order.length * nodeW + Math.max(0, order.length - 1) * colGap),
    height: Math.max(nodeH, height),
  };
}

const fmtMs = (ms) =>
  !Number.isFinite(ms)
    ? null
    : ms >= 1000
      ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`
      : `${Math.round(ms)} ms`;
const short = (text, max = 28) =>
  !text ? '' : text.length > max ? `${text.slice(0, max - 1)}…` : text;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// ---------------------------------------------------------------------------
// Thread graph
// ---------------------------------------------------------------------------

/**
 * Threads and their subagent threads as a top-down tree. A thread whose parent is not in view is a root.
 * A node shows at most `maxChildren` children unless expanded; the rest fold into one "+N more" node,
 * as does everything past `maxNodes`.
 * @param {unknown[] | null | undefined} threads
 * @param {{ activeThreadId?: string | null, expanded?: Set<string>, maxChildren?: number, maxNodes?: number, promptCounts?: Record<string, number> }} [options]
 */
export function threadGraph(
  threads,
  {
    activeThreadId = null,
    expanded = new Set(),
    maxChildren = 8,
    maxNodes = 120,
    promptCounts = {},
  } = {},
) {
  const byId = new Map();
  for (const t of threads ?? []) {
    const layers = Array.isArray(t.layers) ? t.layers : [];
    byId.set(t.threadId, {
      id: t.threadId,
      threadId: t.threadId,
      parentId: t.meta?.parentThreadId ?? null,
      status: t.meta?.status ?? 'idle',
      label: t.title?.text || t.meta?.description || t.threadId,
      branch: t.meta?.branch ?? null,
      lastActiveAt: t.meta?.lastActiveAt ?? null,
      agents: Array.isArray(t.agents) ? t.agents.length : 0,
      layers: layers.map((l) => ({ id: l.id, state: l.state })),
      warm: layers.filter((l) => l.state === 'warm' || l.state === 'warming').length,
      prompts: promptCounts[t.threadId] ?? 0,
      children: [],
    });
  }
  // A parent cycle is cut once, at its smallest id, which becomes a root; the rest of the cycle and
  // everything hanging off it keep their parents.
  const cycleOf = (id) => {
    const path = [];
    for (let at = byId.get(id)?.parentId; at && byId.has(at); at = byId.get(at).parentId) {
      if (at === id) return [id, ...path];
      if (path.includes(at)) return null;
      path.push(at);
    }
    return null;
  };
  const roots = [];
  for (const node of byId.values()) {
    const parent = node.parentId ? byId.get(node.parentId) : null;
    const cycle = parent ? cycleOf(node.id) : null;
    if (parent && parent !== node && !(cycle && node.id === [...cycle].sort()[0]))
      parent.children.push(node);
    else roots.push(node);
  }
  const recency = (a, b) =>
    CLOSED_STATUSES.has(a.status) - CLOSED_STATUSES.has(b.status) ||
    (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0);
  roots.sort(recency);

  const nodes = [],
    edges = [];
  let hidden = 0;
  const place = (node, depth, parent) => {
    const visible = {
      ...node,
      kind: 'thread',
      depth,
      childCount: node.children.length,
      active: node.id === activeThreadId,
      inactive: CLOSED_STATUSES.has(node.status),
      children: undefined,
      detail: {
        thread: node.id,
        status: node.status,
        branch: node.branch,
        agents: node.agents,
        'warm layers':
          node.layers
            .filter((l) => l.state === 'warm' || l.state === 'warming')
            .map((l) => l.id)
            .join(', ') || 'none',
        layers: node.layers.length,
        subagents: node.children.length || null,
        'pending prompts': node.prompts || null,
      },
    };
    nodes.push(visible);
    if (parent)
      edges.push({
        id: `${parent.id}->${node.id}`,
        from: parent.id,
        to: node.id,
        kind: 'subagent',
      });
    const kids = node.children.slice().sort(recency);
    const limit = expanded.has(node.id) ? kids.length : maxChildren;
    const shown = [];
    for (const kid of kids) {
      if (shown.length >= limit || nodes.length >= maxNodes) break;
      shown.push(kid);
      place(kid, depth + 1, visible);
    }
    const folded = kids.length - shown.length;
    if (folded > 0) {
      const count = kids.slice(shown.length).reduce((n, kid) => n + subtreeSize(kid), 0);
      hidden += count;
      const more = {
        id: `more:${node.id}`,
        kind: 'more',
        parentId: node.id,
        depth: depth + 1,
        label: `+${folded} more`,
        sub: `${plural(count, 'thread')} folded`,
        hiddenCount: count,
        expandable: nodes.length < maxNodes,
      };
      nodes.push(more);
      edges.push({ id: `${node.id}->${more.id}`, from: node.id, to: more.id, kind: 'folded' });
    }
  };
  let skippedRoots = 0,
    skippedThreads = 0;
  for (const root of roots) {
    if (nodes.length >= maxNodes) {
      skippedRoots++;
      skippedThreads += subtreeSize(root);
      continue;
    }
    place(root, 0, null);
  }
  if (skippedRoots) {
    hidden += skippedThreads;
    nodes.push({
      id: 'more:',
      kind: 'more',
      parentId: null,
      depth: 0,
      label: `+${skippedRoots} more`,
      sub: `${plural(skippedThreads, 'thread')} over the ${maxNodes}-node limit`,
      hiddenCount: skippedThreads,
      expandable: false,
    });
  }
  const { width, height } = layoutTree(nodes, edges);
  return { nodes, edges, width, height, hidden, total: byId.size };
}

const subtreeSize = (node) => 1 + node.children.reduce((n, kid) => n + subtreeSize(kid), 0);

/** Tidy top-down tree: leaves take consecutive slots, a parent centres over its children. */
function layoutTree(nodes, edges, { gapX = 24, gapY = 56 } = {}) {
  const kids = new Map(nodes.map((n) => [n.id, []]));
  const hasParent = new Set();
  for (const e of edges) {
    kids.get(e.from)?.push(e.to);
    hasParent.add(e.to);
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let slot = 0;
  const assign = (id) => {
    const node = byId.get(id);
    const children = kids.get(id);
    if (!children.length) node.cx = slot++;
    else {
      children.forEach(assign);
      node.cx = (byId.get(children[0]).cx + byId.get(children.at(-1)).cx) / 2;
    }
  };
  for (const node of nodes) if (!hasParent.has(node.id)) assign(node.id);
  let depth = 0;
  for (const node of nodes) {
    Object.assign(node, {
      x: node.cx * (NODE_W + gapX),
      y: node.depth * (NODE_H + gapY),
      w: NODE_W,
      h: NODE_H,
    });
    delete node.cx;
    depth = Math.max(depth, node.depth);
  }
  return {
    width: Math.max(NODE_W, slot * NODE_W + Math.max(0, slot - 1) * gapX),
    height: (depth + 1) * NODE_H + depth * gapY,
  };
}

// ---------------------------------------------------------------------------
// Turn flow
// ---------------------------------------------------------------------------

const TURN_STATUS = {
  completed: 'ok',
  failed: 'error',
  interrupted: 'warn',
  active: 'pending',
  queued: 'pending',
  unreadable: 'error',
};
const MAX_LAYER_NODES = 10;

/**
 * A staged Warden's run (classify) on one line: each stage's task, outcome and the model that
 * answered, in order. Null for today's single stage, which journals no trace.
 * @param {any} classified
 * @returns {string | null}
 */
function stageLine(classified) {
  if (!Array.isArray(classified?.stages) || !classified.stages.length) return null;
  return classified.stages
    .map(
      (/** @type {any} */ s) =>
        `Layer ${s.stage + 1} · ${s.stage === 0 ? 'detection' : 'confirm and pick'}: ${s.outcome ?? (s.timedOut ? 'timed out' : s.malformed ? 'malformed' : 'failed')}${s.model ? ` (${s.model})` : ''}`,
    )
    .join(' → ');
}

/**
 * One turn's recorded loop as a left-to-right graph. Edges carry the decision that connects two steps.
 * @param {unknown} turn
 */
export function turnFlowGraph(turn) {
  if (!turn) return { nodes: [], edges: [], width: 0, height: 0 };
  const nodes = [],
    edges = [];
  const turnTarget = { type: 'turn', threadId: turn.threadId, turnId: turn.turnId };
  const add = (node) => {
    nodes.push({ target: turnTarget, ...node });
    return node.id;
  };
  const link = (from, to, label, status) =>
    edges.push({
      id: `${from}->${to}`,
      from,
      to,
      label: label ? short(label, 24) : null,
      status: status ?? null,
    });
  const plan = turn.plan ?? null;
  // The inspector's own record shape: journalled phase rows, and the guards on the turn's result meta as its fallback.
  const record = {
    detail: {
      phases: turn.phases ?? [],
      messages: turn.guards ? [{ actor: 'agent', meta: { phases: { guards: turn.guards } } }] : [],
    },
  };
  const spans = Array.isArray(turn.spans) ? turn.spans : [];

  let col = 0;
  let last = [
    add({
      id: 'input',
      kind: 'input',
      col,
      label: 'Input',
      sub: short(turn.input?.preview, 30) || `${turn.input?.chars ?? 0} chars`,
      status: 'ok',
      detail: {
        message: turn.input?.preview,
        chars: turn.input?.chars,
        started: turn.startedAt,
        turn: turn.turnId,
      },
    }),
  ];

  // Pre-message: the chorus's answer, one node per Warden it reported.
  const contributions = Array.isArray(plan?.contributions) ? plan.contributions : null;
  const participants = contributions
    ? contributions.map((c) => ({
        id: c.domain,
        outcome: c.outcome ?? null,
        reason: c.reason ?? null,
        confidence: c.confidence ?? null,
        elapsedMs: c.provenance?.elapsedMs ?? null,
        layers: c.layers ?? [],
        snippets: Array.isArray(c.snippets) ? c.snippets.length : 0,
        stages: stageLine(c.classified),
      }))
    : (wardenParticipants(null, turn.phases)?.participants ?? []).map((p) => ({
        id: p.id,
        outcome: p.outcome,
        reason: p.reason,
        confidence: p.confidence,
        elapsedMs: null,
        layers: p.layers,
        snippets: p.snippets.length,
        stages: null,
      }));
  const assessed = [];
  if (participants.length) col++;
  for (const p of participants) {
    assessed.push(
      add({
        id: `domain:${p.id}`,
        kind: 'domain',
        col,
        domain: p.id,
        label: p.id,
        sub: [outcomeLabel(p.outcome), fmtMs(p.elapsedMs)].filter(Boolean).join(' · '),
        status: outcomeTone(p.outcome),
        detail: {
          outcome: outcomeLabel(p.outcome),
          reason: p.reason,
          confidence: p.confidence,
          elapsed: fmtMs(p.elapsedMs),
          layers: p.layers?.join(', ') || 'none',
          snippets: p.snippets,
          stages: p.stages,
        },
      }),
    );
  }
  for (const from of last) for (const to of assessed) link(from, to, null);
  if (assessed.length) last = assessed;

  // The sealed plan: what every participant decided, frozen before the executor is called.
  if (plan || assessed.length) {
    col++;
    const unanswered = Array.isArray(plan?.unanswered) ? plan.unanswered.length : 0;
    const id = add({
      id: 'plan',
      kind: 'plan',
      col,
      label: 'Sealed plan',
      sub: plan
        ? [plural(plan.layers?.length ?? 0, 'layer'), fmtMs(plan.elapsed)]
            .filter(Boolean)
            .join(' · ')
        : 'journalled phases only',
      status: unanswered ? 'warn' : plan ? 'ok' : 'skip',
      detail: plan
        ? {
            elapsed: fmtMs(plan.elapsed),
            layers: plan.layers?.join(', ') || 'none',
            snippets: turn.snippets,
            consulted:
              [...new Set((contributions ?? []).map((c) => c.domain))].join(', ') || 'none',
            'not heard': plan.unanswered?.map((u) => `${u.kind}: ${u.reason}`).join('; ') || null,
            omitted: plan.omissions?.map((o) => `${o.domain}: ${o.reason}`).join('; ') || null,
            fresh: plan.fresh,
          }
        : { note: "No sealed plan on this turn's injection; phase rows only." },
    });
    for (const from of last) {
      const p = participants.find((x) => `domain:${x.id}` === from);
      const label = p
        ? outcomeLabel(p.outcome) + (p.snippets ? ` · ${plural(p.snippets, 'snippet')}` : '')
        : null;
      link(from, id, label || null, p ? outcomeTone(p.outcome) : undefined);
    }
    last = [id];
  }

  // Delivered layers: what the executor was actually given.
  const layers =
    deliverySummary(turn.delivery ? { delivery: turn.delivery } : null, null)?.layers ?? [];
  if (layers.length) {
    col++;
    const layerIds = [];
    for (const layer of layers.slice(0, MAX_LAYER_NODES)) {
      layerIds.push(
        add({
          id: `layer:${layer.id}`,
          kind: 'layer',
          col,
          layerId: layer.id,
          label: short(layer.id, 24),
          sub:
            layer.deliveredRevision === null
              ? 'delivered'
              : `delivered · rev ${layer.deliveredRevision}`,
          status: 'ok',
          target: { type: 'layer', layerId: layer.id },
          detail: {
            delivered: layer.deliveredHash?.slice(0, 12),
            'delivered revision': layer.deliveredRevision,
          },
        }),
      );
    }
    if (layers.length > MAX_LAYER_NODES)
      layerIds.push(
        add({
          id: 'layer:more',
          kind: 'more',
          col,
          label: `+${layers.length - MAX_LAYER_NODES} layers`,
          sub: 'see turn detail',
          status: 'skip',
        }),
      );
    for (const from of last) for (const to of layerIds) link(from, to, null);
    last = layerIds;
  }

  // The executor dispatch.
  col++;
  const execute = spans.filter((s) => s.kind === 'execute').at(-1);
  const outcome = turn.outcome?.executionOutcome ?? turn.status;
  const executor = add({
    id: 'executor',
    kind: 'executor',
    col,
    label: execute?.agentId ? `Executor ${short(execute.agentId, 14)}` : 'Executor',
    sub: [
      turn.status,
      fmtMs(execute?.durationMs ?? (turn.endedAt ? turn.endedAt - turn.startedAt : null)),
    ]
      .filter(Boolean)
      .join(' · '),
    status: TURN_STATUS[turn.status] ?? 'warn',
    detail: {
      status: turn.status,
      outcome,
      native: turn.outcome?.nativeOutcome,
      persistence: turn.outcome?.persistence,
      duration: fmtMs(execute?.durationMs),
      'trace total': fmtMs(turn.trace?.durationMs),
      error: turn.error,
    },
  });
  for (const from of last)
    link(
      from,
      executor,
      from === 'plan' && plan
        ? `${plural(plan.layers?.length ?? 0, 'layer')} · ${plural(turn.snippets ?? 0, 'snippet')}`
        : null,
    );
  last = [executor];

  // After the executor, one column: the delivery ledger first (it continues the loop), then the executor's
  // own task lists and the post-action guards beside it, so no edge crosses another step.
  col++;
  const delivery = deliverySummary(turn.delivery ? { delivery: turn.delivery } : null, null);
  if (delivery) {
    const id = add({
      id: 'delivery',
      kind: 'delivery',
      col,
      label: 'Delivery ledger',
      sub: `${plural(delivery.committed.length, 'layer')} committed`,
      status: 'ok',
      detail: { committed: delivery.committed.join(', ') || 'none' },
    });
    link(executor, id, 'delivered', 'ok');
  }

  // The executor's own task lists, recorded as its plan-tool input.
  for (const list of turn.tasks ?? []) {
    const done = list.items.filter((i) => i.status === 'completed').length;
    const id = add({
      id: `tasks:${list.source}`,
      kind: 'tasks',
      col,
      label: `Tasks (${list.source})`,
      sub: `${done}/${list.items.length} completed`,
      status: done === list.items.length ? 'ok' : 'pending',
      detail: {
        ...(list.goal ? { goal: list.goal } : {}),
        ...Object.fromEntries(list.items.map((i, n) => [`${n + 1}. ${i.status}`, i.text])),
      },
    });
    link(executor, id, 'plan tool');
  }

  // Post-action guards, one per tool observation, beside the executor.
  const guards = guardOutcomes(record) ?? [];
  if (guards.length) {
    const gcol = col;
    guards.slice(0, 12).forEach((g, n) => {
      const status =
        g.status === 'pending'
          ? 'pending'
          : g.status === 'failed'
            ? 'error'
            : (g.findings ?? 0) > 0
              ? 'warn'
              : 'ok';
      const id = add({
        id: `guard:${n}`,
        kind: 'guard',
        col: gcol,
        label: `Guard ${short(g.tool, 18)}`,
        sub: [g.status, g.findings === null ? null : plural(g.findings, 'finding')]
          .filter(Boolean)
          .join(' · '),
        status,
        detail: {
          tool: g.tool,
          call: g.callId,
          status: g.status,
          findings: g.findings,
          correlation: g.correlation,
          domains:
            g.outcomes
              .map(
                (o) =>
                  `${o.domain}: ${outcomeLabel(o.outcome)}${o.findings ? ` (${o.findings})` : ''}`,
              )
              .join('; ') || 'none',
          error: g.error,
        },
      });
      link(executor, id, g.tool, status);
    });
    if (guards.length > 12)
      link(
        executor,
        add({
          id: 'guard:more',
          kind: 'more',
          col: gcol,
          label: `+${guards.length - 12} guards`,
          sub: 'see turn detail',
          status: 'skip',
        }),
        null,
      );
  }

  // Wide gaps: the decisions ride the edges and need the room.
  const { width, height } = layoutColumns(nodes, { colGap: 140 });
  return { nodes, edges, width, height };
}

/** Straight-in cubic path between two positioned nodes (left→right, or top→bottom for trees). An edge
 * that runs backwards leaves the top of its source and lands on the top of its target. */
export function edgePath(from, to, direction = 'lr') {
  if (direction === 'tb') {
    const x1 = from.x + from.w / 2,
      y1 = from.y + from.h,
      x2 = to.x + to.w / 2,
      y2 = to.y,
      dy = Math.max(16, (y2 - y1) / 2);
    return {
      d: `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`,
      mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
    };
  }
  // A backward or same-column edge arcs above both nodes.
  if (to.x <= from.x) {
    // Lifted just clear of the nodes.
    const x1 = from.x + from.w / 2,
      y1 = from.y,
      x2 = to.x + to.w / 2,
      y2 = to.y,
      lift = Math.min(y1, y2) - 14;
    return {
      d: `M${x1},${y1} C${x1},${lift} ${x2},${lift} ${x2},${y2}`,
      mid: { x: (x1 + x2) / 2, y: lift + 6 },
    };
  }
  const x1 = from.x + from.w,
    y1 = from.y + from.h / 2,
    x2 = to.x,
    y2 = to.y + to.h / 2,
    dx = Math.max(16, (x2 - x1) / 2);
  return {
    d: `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`,
    mid: { x: (x1 + x2) / 2, y: (y1 + y2) / 2 },
  };
}
