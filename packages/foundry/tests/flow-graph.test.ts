import { expect, test } from 'bun:test';
import {
  applyFlowFrame,
  edgePath,
  emptyFlow,
  layoutColumns,
  threadGraph,
  turnFlowGraph,
} from '../src/viewer/ui/flow-graph.js';

// Graph builders: recorded data in, positioned nodes and edges out. Absent records give absent nodes.

const thread = (
  threadId: string,
  meta: Record<string, unknown> = {},
  layers: Array<{ id: string; state: string }> = [],
) => ({
  threadId,
  meta: { status: 'idle', description: '', lastActiveAt: 0, ...meta },
  agents: [{ id: 'worker', agentId: 'worker' }],
  layers,
});

const overlaps = (nodes: any[]) =>
  nodes.some((a, i) =>
    nodes.some(
      (b, j) => i < j && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h,
    ),
  );

test('thread graph: subagent threads nest under their parent; a missing parent makes a root, a loop is cut once', () => {
  const g = threadGraph(
    [
      thread('main', { description: 'Main', lastActiveAt: 10 }, [
        { id: 'docs', state: 'warm' },
        { id: 'memory', state: 'cold' },
      ]),
      thread('sub-1', { parentThreadId: 'main', status: 'active' }),
      thread('sub-2', { parentThreadId: 'sub-1' }),
      thread('orphan', { parentThreadId: 'gone' }),
      thread('loop-a', { parentThreadId: 'loop-b' }),
      thread('loop-b', { parentThreadId: 'loop-a' }),
    ],
    { activeThreadId: 'sub-1', promptCounts: { main: 2 } },
  );
  const byId = new Map(g.nodes.map((n: any) => [n.id, n]));
  expect(g.edges.map((e: any) => `${e.from}->${e.to}`).sort()).toEqual([
    'loop-a->loop-b',
    'main->sub-1',
    'sub-1->sub-2',
  ]);
  expect(['main', 'orphan', 'loop-a'].every((id) => byId.get(id).depth === 0)).toBe(true);
  expect(byId.get('sub-2')).toMatchObject({ depth: 2, parentId: 'sub-1' });
  expect(byId.get('sub-1')).toMatchObject({ active: true, childCount: 1, status: 'active' });
  expect(byId.get('main')).toMatchObject({ label: 'Main', warm: 1, agents: 1, prompts: 2 });
  expect(byId.get('main').layers).toEqual([
    { id: 'docs', state: 'warm' },
    { id: 'memory', state: 'cold' },
  ]);
  // A child sits below its parent; no two nodes overlap.
  expect(byId.get('sub-1').y).toBeGreaterThan(byId.get('main').y);
  expect(overlaps(g.nodes)).toBe(false);
  expect(g.total).toBe(6);
});

test('thread graph: a big subtree folds past maxChildren into one node, expands on request, and the node budget folds the rest', () => {
  const threads = [
    thread('root'),
    ...Array.from({ length: 12 }, (_, i) =>
      thread(`kid-${i}`, { parentThreadId: 'root', lastActiveAt: 100 - i }),
    ),
    thread('grandkid', { parentThreadId: 'kid-11' }),
  ];
  const folded = threadGraph(threads, { maxChildren: 4 });
  const more = folded.nodes.find((n: any) => n.kind === 'more');
  expect(folded.nodes.filter((n: any) => n.kind === 'thread').map((n: any) => n.id)).toEqual([
    'root',
    'kid-0',
    'kid-1',
    'kid-2',
    'kid-3',
  ]);
  expect(more).toMatchObject({
    id: 'more:root',
    parentId: 'root',
    label: '+8 more',
    hiddenCount: 9,
    expandable: true,
  });
  expect(folded.hidden).toBe(9);
  const open = threadGraph(threads, { maxChildren: 4, expanded: new Set(['root']) });
  expect(open.nodes.filter((n: any) => n.kind === 'thread')).toHaveLength(14);
  expect(open.hidden).toBe(0);
  const capped = threadGraph([...threads, thread('other-root')], { maxChildren: 100, maxNodes: 6 });
  expect(capped.nodes.filter((n: any) => n.kind === 'thread')).toHaveLength(6);
  // Fold ids carry a colon, so they never collide with a thread id (even a thread named "root").
  expect(
    capped.nodes.filter((n: any) => n.kind === 'more').map((n: any) => [n.id, n.hiddenCount]),
  ).toEqual([
    ['more:root', 8],
    ['more:', 1],
  ]);
  expect(capped.hidden).toBe(9);
  expect(overlaps(capped.nodes)).toBe(false);
});

const turn = {
  threadId: 'a',
  turnId: 't1',
  status: 'completed',
  startedAt: 1000,
  endedAt: 1400,
  input: { preview: 'Perform the migration', chars: 21 },
  plan: null,
  snippets: null,
  phases: [
    {
      id: 'p2',
      turnId: 't1',
      phase: 'advice',
      record: {
        participants: [
          {
            domain: 'architecture',
            outcome: { status: 'answered', result: 'spoke' },
          },
          {
            domain: 'security',
            outcome: { status: 'failed', cause: 'timeout' },
            reason: 'deadline',
          },
        ],
      },
    },
    {
      id: 'p3',
      turnId: 't1',
      dispatchId: 'd',
      phase: 'guard-outcome',
      record: {
        observation: { momentId: 's1', tool: 'Bash', callId: 'c1' },
        status: 'reported',
        findings: 2,
        outcomes: [
          { domain: 'security', outcome: { status: 'answered', result: 'findings' }, findings: 2 },
        ],
      },
    },
  ],
  spans: [
    { kind: 'execute', name: 'execute:worker', agentId: 'worker', status: 'ok', durationMs: 380 },
  ],
  delivery: {
    layers: [
      { id: 'architecture', deliveredHash: 'bbb', drift: false },
      { id: 'thread-state', deliveredHash: 'k', deliveredRevision: 3, drift: false },
    ],
    committed: ['architecture', 'thread-state'],
  },
  outcome: { executionOutcome: 'completed' },
  tasks: [
    {
      source: 'TodoWrite',
      observedAt: 5,
      items: [
        { text: 'a', status: 'completed' },
        { text: 'b', status: 'in_progress' },
      ],
    },
  ],
  native: { events: 3, tools: 0 },
};
test('turn flow: input → domains → sealed phases → delivered layers → executor → guards, tasks, delivery', () => {
  const g = turnFlowGraph(turn);
  const byId = new Map(g.nodes.map((n: any) => [n.id, n]));
  expect(g.nodes.map((n: any) => n.id)).toEqual([
    'input',
    'domain:architecture',
    'domain:security',
    'plan',
    'layer:architecture',
    'layer:thread-state',
    'executor',
    'delivery',
    'tasks:TodoWrite',
    'guard:0',
  ]);
  // Columns strictly advance along the loop.
  const col = (id: string) => byId.get(id).col;
  expect(
    col('input') < col('domain:architecture') &&
      col('domain:architecture') === col('domain:security'),
  ).toBe(true);
  expect(
    col('plan') < col('layer:architecture') &&
      col('layer:architecture') < col('executor') &&
      col('executor') < col('delivery'),
  ).toBe(true);
  // The ledger heads the column after the executor, with the guards and tasks below it: the
  // executor→ledger edge never runs through another step.
  expect(col('guard:0')).toBe(col('delivery'));
  expect(col('tasks:TodoWrite')).toBe(col('delivery'));
  expect(byId.get('delivery').y).toBeLessThan(byId.get('guard:0').y);
  // Recorded decisions drive status; nothing absent is filled in.
  expect(byId.get('domain:architecture')).toMatchObject({
    status: 'ok',
    sub: 'answered:spoke',
  });
  expect(byId.get('domain:security').status).toBe('warn');
  expect(byId.get('plan')).toMatchObject({ status: 'skip', sub: 'journalled phases only' });
  expect(byId.get('layer:architecture')).toMatchObject({
    status: 'ok',
    sub: 'delivered',
    target: { type: 'layer', layerId: 'architecture' },
  });
  expect(byId.get('layer:thread-state').sub).toBe('delivered · rev 3');
  expect(byId.get('guard:0')).toMatchObject({ status: 'warn', sub: 'reported · 2 findings' });
  expect(byId.get('tasks:TodoWrite')).toMatchObject({ sub: '1/2 completed', status: 'pending' });
  expect(byId.get('delivery').sub).toBe('2 layers committed');
  // Decisions ride the edges; every node but input has an incoming edge.
  const edge = (from: string, to: string) =>
    g.edges.find((e: any) => e.from === from && e.to === to);
  expect(edge('domain:security', 'plan').label).toBe('failed:timeout');
  expect(edge('executor', 'guard:0')).toMatchObject({ label: 'Bash', status: 'warn' });
  expect(edge('executor', 'delivery').label).toBe('delivered');
  const targets = new Set(g.edges.map((e: any) => e.to));
  expect(g.nodes.filter((n: any) => n.id !== 'input' && !targets.has(n.id))).toEqual([]);
  expect(g.nodes.every((n: any) => n.target)).toBe(true);
  expect(overlaps(g.nodes)).toBe(false);
  expect(g.width).toBeGreaterThan(0);
});

test('turn flow: a sealed plan supplies timings; a running turn with no delivery ends at the executor; no turn, no graph', () => {
  const running = {
    ...turn,
    status: 'active',
    phases: [],
    delivery: null,
    tasks: [],
    spans: [],
    plan: {
      elapsed: 42,
      layers: ['architecture'],
      unanswered: [{ operation: 'chorus.advise', kind: 'timeout', reason: 'no answer' }],
      contributions: [
        {
          domain: 'architecture',
          outcome: { status: 'answered', result: 'no-comment' },
          provenance: { elapsedMs: 17 },
          snippets: [],
        },
      ],
    },
  };
  const g = turnFlowGraph(running);
  const byId = new Map(g.nodes.map((n: any) => [n.id, n]));
  expect(g.nodes.map((n: any) => n.id)).toEqual([
    'input',
    'domain:architecture',
    'plan',
    'executor',
  ]);
  expect(byId.get('plan')).toMatchObject({ status: 'warn', sub: '1 layer · 42 ms' });
  expect(byId.get('domain:architecture')).toMatchObject({
    status: 'skip',
    sub: 'answered:no-comment · 17 ms',
  });
  expect(byId.get('executor').status).toBe('pending');
  expect(turnFlowGraph(null)).toEqual({ nodes: [], edges: [], width: 0, height: 0 });
});

test('flow frames: snapshot replaces, a turn append upserts in start order within the window', () => {
  let state = applyFlowFrame(emptyFlow('a'), {
    action: 'snapshot',
    payload: {
      threadId: 'a',
      journal: 'available',
      turns: [
        { turnId: 't2', startedAt: 2 },
        { turnId: 't1', startedAt: 1 },
      ],
      limits: { turns: 2 },
    },
  });
  expect(state.turns.map((t: any) => t.turnId)).toEqual(['t1', 't2']);
  state = applyFlowFrame(state, {
    action: 'append',
    payload: { kind: 'turn', turn: { turnId: 't1', startedAt: 1, status: 'completed' } },
  });
  expect(state.turns.map((t: any) => [t.turnId, t.status])).toEqual([
    ['t1', 'completed'],
    ['t2', undefined],
  ]);
  state = applyFlowFrame(state, {
    action: 'append',
    payload: { kind: 'turn', turn: { turnId: 't3', startedAt: 3 } },
  });
  expect(state.turns.map((t: any) => t.turnId)).toEqual(['t2', 't3']);
});

test("layout and edges: columns never overlap; paths leave the source's right edge (lr) or bottom (tb)", () => {
  const nodes = [{ col: 0 }, { col: 1 }, { col: 1 }, { col: 1 }, { col: 3 }].map((n, i) => ({
    id: `n${i}`,
    ...n,
  }));
  const size = layoutColumns(nodes);
  expect(overlaps(nodes)).toBe(false);
  expect(size.width).toBe(Math.max(...nodes.map((n: any) => n.x + n.w)));
  const a = { x: 0, y: 0, w: 100, h: 40 },
    b = { x: 200, y: 100, w: 100, h: 40 };
  expect(edgePath(a, b).d.startsWith('M100,20 ')).toBe(true);
  expect(edgePath(a, b).d.endsWith(' 200,120')).toBe(true);
  expect(edgePath(a, b, 'tb').d.startsWith('M50,40 ')).toBe(true);
  // An edge that runs backwards leaves the top centre of its source and lands on its target's.
  expect(edgePath(b, a).d).toMatch(/^M250,100 C250,-14 50,-14 50,0$/);
});

test("turn flow: guards recorded only on the turn's result meta still show; an unreadable turn is an error, not a gap; labels are clipped", () => {
  const legacy = {
    ...turn,
    phases: turn.phases.filter((p) => p.phase !== 'guard-outcome'),
    guards: [
      {
        observation: { tool: 'Edit', callId: 'c9' },
        status: 'reported',
        findings: 0,
        outcomes: [],
      },
    ],
  };
  const g = turnFlowGraph(legacy);
  expect(g.nodes.find((n: any) => n.id === 'guard:0')).toMatchObject({
    label: 'Guard Edit',
    status: 'ok',
  });
  const unreadable = turnFlowGraph({
    threadId: 'a',
    turnId: 'u',
    status: 'unreadable',
    startedAt: null,
    error: 'checksum',
    input: { preview: '', chars: 0 },
    phases: [],
    spans: [],
    tasks: [],
  });
  expect(unreadable.nodes.map((n: any) => n.id)).toEqual(['input', 'executor']);
  expect(unreadable.nodes[1].status).toBe('error');
  const long = turnFlowGraph({
    ...turn,
    phases: [
      {
        id: 'r',
        turnId: 't1',
        phase: 'advice',
        record: {
          participants: Array.from({ length: 12 }, (_, i) => ({
            domain: `d${i}`,
            outcome: { status: 'answered', result: 'spoke' },
            snippets: ['a', 'b'],
          })),
        },
      },
    ],
  });
  expect(long.edges.every((e: any) => !e.label || e.label.length <= 24)).toBe(true);
});

test('thread graph: a parent cycle is cut once, at its smallest id; the rest keep their parents', () => {
  const g = threadGraph([
    thread('b', { parentThreadId: 'a' }),
    thread('a', { parentThreadId: 'c' }),
    thread('c', { parentThreadId: 'b' }),
    thread('d', { parentThreadId: 'c' }),
  ]);
  expect(g.edges.map((e: any) => `${e.from}->${e.to}`).sort()).toEqual(['a->b', 'b->c', 'c->d']);
  expect(g.nodes.filter((n: any) => n.depth === 0).map((n: any) => n.id)).toEqual(['a']);
});

test('flow frames: a rejected open empties the view; a turn after a listing error makes it available again', () => {
  const rejected = applyFlowFrame(
    { ...emptyFlow('a'), journal: 'available', turns: [{ turnId: 't' }] },
    { action: 'rejected', stream: 'flow:a' },
  );
  expect(rejected).toMatchObject({ threadId: 'a', journal: 'rejected', turns: [] });
  const recovered = applyFlowFrame(
    { ...emptyFlow('a'), journal: 'error', error: 'x' },
    { action: 'append', payload: { kind: 'turn', turn: { turnId: 't', startedAt: 1 } } },
  );
  expect(recovered).toMatchObject({ journal: 'available', error: null });
});
