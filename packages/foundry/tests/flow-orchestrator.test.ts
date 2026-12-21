import { beforeEach, describe, expect, it } from 'bun:test';
import { ContextLayer, ContextStack, SignalBus } from '@inixiative/foundry-core';
import { FlowOrchestrator } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import type { ToolObservation } from '../src/agents/tool-activity';
import { fakeChorus } from './helpers/fake-chorus';

const oneCall = (observation: ToolObservation) => ({ turnId: null, observations: [observation] });

/** Four layers, and a hosted Chorus whose convention Warden asks for one of them. */
function setup() {
  const signals = new SignalBus();
  const authConventions = new ContextLayer({ id: 'auth-conventions' });
  authConventions.set(
    'Use JWT for API auth. Rotate keys every 30 days. Validate tokens on every request.',
  );
  const securityPatterns = new ContextLayer({ id: 'security-patterns' });
  securityPatterns.set('OWASP top 10. SQL injection prevention. XSS sanitization. No eval().');
  const testingPatterns = new ContextLayer({ id: 'testing-patterns' });
  testingPatterns.set('Use bun:test. Fixtures in tests/fixtures/. Mock external APIs.');
  const archRules = new ContextLayer({ id: 'architecture-boundaries' });
  archRules.set('Module boundaries: auth/ cannot import from payments/. One direction dependency.');
  const stack = new ContextStack([authConventions, securityPatterns, testingPatterns, archRules]);
  const librarian = new Librarian({ signals, stack });
  const chorus = fakeChorus(['convention', 'security']);
  chorus.speak.convention = ['Always use camelCase for function names'];
  chorus.layers.convention = ['auth-conventions'];
  chorus.guard = {
    convention: ['Function uses snake_case'],
    security: ['eval() is banned — code injection risk'],
  };
  const orchestrator = new FlowOrchestrator({
    chorus: () => chorus.remote,
    librarian,
    stack,
    signals,
  });
  return { orchestrator, signals, stack, librarian };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FlowOrchestrator', () => {
  describe('preMessage flow', () => {
    it('takes every answered Warden and the layers of one that contributes', async () => {
      const { orchestrator } = setup();
      const plan = await orchestrator.preMessage('Fix the JWT validation in auth middleware');

      expect(plan.layers).toContain('auth-conventions');
      expect(plan.contributions.map((c) => c.domain)).toEqual(['convention', 'security']);
    });

    it('does NOT include testing layers for auth message', async () => {
      const { orchestrator } = setup();
      const plan = await orchestrator.preMessage('Fix the JWT validation in auth middleware');

      expect(plan.layers).not.toContain('testing-patterns');
      expect(plan.layers).not.toContain('architecture-boundaries');
    });

    it('emits context_loaded signals only on delivery commit (not preMessage, not hydration)', async () => {
      const { orchestrator, signals } = setup();
      const emitted: any[] = [];
      signals.on('context_loaded', (s) => {
        emitted.push(s);
      });

      const plan = await orchestrator.preMessage('Fix auth middleware');
      // The plan is what's WANTED; hydration prepares what WOULD be sent
      expect(emitted.length).toBe(0);

      const prepared = await orchestrator.hydrateDelta(plan);
      expect(emitted.length).toBe(0);
      expect(prepared.pending.some((p) => p.id === 'auth-conventions')).toBe(true);

      // Only evidence of delivery commits the ledger
      await orchestrator.commitDelivery({ layers: prepared.pending });
      expect(emitted.length).toBeGreaterThan(0);
      expect(emitted.some((s) => s.content.layerId === 'auth-conventions')).toBe(true);
      expect(emitted.every((s) => typeof s.content.hash === 'string')).toBe(true);
    });

    it('includes elapsed time', async () => {
      const { orchestrator } = setup();
      const plan = await orchestrator.preMessage('anything');

      expect(plan.elapsed).toBeGreaterThanOrEqual(0);
    });

    it('updates Librarian thread-state via signals after delivery commit', async () => {
      const { orchestrator, librarian } = setup();
      const plan = await orchestrator.preMessage('Fix auth middleware');
      const prepared = await orchestrator.hydrateDelta(plan);
      expect(librarian.state.injectedLayers).toEqual([]);
      await orchestrator.commitDelivery({ layers: prepared.pending });

      // commitDelivery emits context_loaded → Librarian updates inContext + injectedLayers
      expect(librarian.state.inContext.length).toBeGreaterThan(0);
      expect(librarian.state.injectedLayers.length).toBeGreaterThan(0);
      // Ledger records include hashes
      expect(librarian.state.injectedLayers[0].hash).toBeTruthy();
    });
  });

  describe('hydrate', () => {
    it('assembles content from the injection plan', async () => {
      const { orchestrator } = setup();
      const plan = await orchestrator.preMessage('Fix auth middleware');
      const context = await orchestrator.hydrate(plan);

      expect(context).toContain('JWT');
      expect(context).toContain('auth');
    });

    it('only hydrates layers in the plan', async () => {
      const { orchestrator } = setup();
      const plan = await orchestrator.preMessage('Fix auth middleware');
      const context = await orchestrator.hydrate(plan);

      // Testing patterns should NOT be in the hydrated context
      expect(context).not.toContain('bun:test');
    });
  });

  describe('postAction flow', () => {
    it('checks the activity with every Warden of the chorus', async () => {
      const { orchestrator } = setup();
      const report = await orchestrator.postAction(
        oneCall({
          tool: 'file_write',
          input: { file_path: 'src/auth/service.ts' },
          output: 'function get_user() { ... }',
        }),
      );

      expect(report.wardensChecked).toContain('convention');
      expect(report.wardensChecked).toContain('security');
    });

    it('reports the advisory findings a Warden points at', async () => {
      const { orchestrator } = setup();
      const report = await orchestrator.postAction(
        oneCall({
          tool: 'file_write',
          input: { file_path: 'src/utils.ts' },
          output: 'const result = eval(userInput);',
        }),
      );

      // The security Warden points at eval() (advisory: a Warden never gives a verdict)
      expect(report.findings.length).toBeGreaterThan(0);
      expect(report.findings.every((f) => f.severity === 'advisory')).toBe(true);
    });

    it('emits tool_observation signal', async () => {
      const { orchestrator, signals } = setup();
      const emitted: any[] = [];
      signals.on('tool_observation', (s) => {
        emitted.push(s);
      });

      await orchestrator.postAction(
        oneCall({
          tool: 'file_write',
          input: { file_path: 'src/x.ts' },
        }),
      );

      expect(emitted).toHaveLength(1);
      expect(emitted[0].content.tool).toBe('file_write');
      expect(emitted[0].content.guardsRan).toBeDefined();
    });

    it('reports elapsed time', async () => {
      const { orchestrator } = setup();
      const report = await orchestrator.postAction(
        oneCall({
          tool: 'file_write',
          input: { file_path: 'src/x.ts' },
        }),
      );

      expect(report.elapsed).toBeGreaterThanOrEqual(0);
    });
  });

  describe('full lifecycle', () => {
    it('pre-message → execution (simulated) → post-action', async () => {
      const { orchestrator, librarian } = setup();

      // 1. Pre-message: auth task arrives
      const plan = await orchestrator.preMessage('Fix the JWT validation bug in auth middleware');
      expect(plan.layers.length).toBeGreaterThan(0);

      // 2. Prepare context for the executor (no ledger commit yet)
      const prepared = await orchestrator.hydrateDelta(plan);
      expect(prepared.content).toContain('JWT');
      expect(librarian.state.inContext).toEqual([]);

      // 2b. The executor received it: commit the delivery ledger
      await orchestrator.commitDelivery({ layers: prepared.pending });

      // 3. Post-action: executor wrote a file
      const report = await orchestrator.postAction(
        oneCall({
          tool: 'file_write',
          input: { file_path: 'src/auth/middleware.ts' },
          output: 'function validate_jwt(token: string) { ... }',
          filesAffected: ['src/auth/middleware.ts'],
        }),
      );

      // Convention guard should have flagged snake_case
      expect(report.wardensChecked).toContain('convention');

      // 4. Librarian should have updated thread state throughout
      expect(librarian.state.inContext.length).toBeGreaterThan(0);
      expect(librarian.state.recentActivity.length).toBeGreaterThan(0);
    });
  });

  describe('eviction + rehydration invalidation', () => {
    it('marks plan as invalidated when a loaded layer gets evicted', async () => {
      const { orchestrator, signals } = setup();
      await orchestrator.preMessage('Fix the JWT validation in auth middleware');
      expect(orchestrator.isInvalidated).toBe(false);

      // Simulate eviction of a layer the plan depends on
      await signals.emit({
        id: 'evict-1',
        kind: 'context_evicted',
        source: 'lifecycle',
        content: { layerId: 'auth-conventions' },
        timestamp: Date.now(),
      });

      expect(orchestrator.isInvalidated).toBe(true);
      expect(orchestrator.pendingInvalidations).toHaveLength(1);
      expect(orchestrator.pendingInvalidations[0].reason).toBe('eviction');
      expect(orchestrator.pendingInvalidations[0].affectedLayers).toContain('auth-conventions');
    });

    it('fires invalidation listener', async () => {
      const { orchestrator, signals } = setup();
      await orchestrator.preMessage('Fix the JWT validation in auth middleware');

      const events: any[] = [];
      orchestrator.onInvalidation((e) => events.push(e));

      await signals.emit({
        id: 'evict-2',
        kind: 'context_evicted',
        source: 'lifecycle',
        content: { layerId: 'auth-conventions' },
        timestamp: Date.now(),
      });

      expect(events).toHaveLength(1);
      expect(events[0].reason).toBe('eviction');
    });

    it('refire() re-runs preMessage with the last message', async () => {
      const { orchestrator, signals } = setup();
      const original = await orchestrator.preMessage('Fix the JWT validation in auth middleware');
      expect(original.fresh).toBe(true);

      // Invalidate via eviction
      await signals.emit({
        id: 'evict-2b',
        kind: 'context_evicted',
        source: 'lifecycle',
        content: { layerId: 'auth-conventions' },
        timestamp: Date.now(),
      });
      expect(orchestrator.isInvalidated).toBe(true);

      // Re-fire
      const refired = await orchestrator.refire();
      expect(refired).not.toBeNull();
      expect(refired!.fresh).toBe(false);
      expect(orchestrator.isInvalidated).toBe(false);
      expect(orchestrator.pendingInvalidations).toHaveLength(0);
    });

    it('freezes caller identity before async planning and retains it through refire and decoration', async () => {
      const { orchestrator } = setup();
      try {
        const identity = { messageId: 'first', threadId: 'work', projectId: 'P' };
        const pending = orchestrator.preMessage('Fix auth middleware', identity);
        identity.messageId = 'mutated';
        const plan = await pending;
        expect(plan.input.currentMessage?.messageId).toBe('first');
        expect(Object.isFrozen(plan.input.currentMessage)).toBe(true);
        expect((await orchestrator.refire())?.input.currentMessage).toEqual(
          plan.input.currentMessage,
        );
        expect((await orchestrator.hydrateDelta(plan)).decoration.input.currentMessage).toEqual(
          plan.input.currentMessage,
        );
        const historical = JSON.stringify(plan);
        await orchestrator.preMessage('Fix auth middleware');
        expect((await orchestrator.refire())?.input.currentMessage).toBeUndefined();
        expect(JSON.stringify(plan)).toBe(historical);
      } finally {
        orchestrator.dispose();
      }
    });

    it('refire() returns null if no previous message', async () => {
      const { orchestrator } = setup();
      const result = await orchestrator.refire();
      expect(result).toBeNull();
    });

    it('does NOT invalidate on its own context_loaded emissions', async () => {
      const { orchestrator } = setup();
      const plan = await orchestrator.preMessage('Fix the JWT validation in auth middleware');
      // commitDelivery emits context_loaded signals from "flow-orchestrator" source
      const prepared = await orchestrator.hydrateDelta(plan);
      await orchestrator.commitDelivery({ layers: prepared.pending });

      // Those self-emitted signals should not have invalidated the plan
      expect(orchestrator.isInvalidated).toBe(false);
    });

    it('preMessage clears invalidation state', async () => {
      const { orchestrator, signals } = setup();
      await orchestrator.preMessage('Fix the JWT validation in auth middleware');

      // Invalidate
      await signals.emit({
        id: 'evict-3',
        kind: 'context_evicted',
        source: 'lifecycle',
        content: { layerId: 'auth-conventions' },
        timestamp: Date.now(),
      });
      expect(orchestrator.isInvalidated).toBe(true);

      // New preMessage should clear the invalidation
      await orchestrator.preMessage('Fix auth middleware');
      expect(orchestrator.isInvalidated).toBe(false);
      expect(orchestrator.pendingInvalidations).toHaveLength(0);
    });

    it('dispose stops listening to invalidation signals', async () => {
      const { orchestrator, signals } = setup();
      await orchestrator.preMessage('Fix the JWT validation in auth middleware');

      orchestrator.dispose();

      await signals.emit({
        id: 'evict-4',
        kind: 'context_evicted',
        source: 'lifecycle',
        content: { layerId: 'auth-conventions' },
        timestamp: Date.now(),
      });

      // Should NOT be invalidated since we disposed
      expect(orchestrator.isInvalidated).toBe(false);
    });
  });
});

describe('warming never holds the turn (Wardens never block)', () => {
  it('a warm that hangs or fails comes back as a recorded shortfall within the warm deadline', async () => {
    const { librarian, stack, signals } = setup();
    const orchestrator = new FlowOrchestrator({
      chorus: () => undefined,
      librarian,
      stack,
      signals,
      warmTimeoutMs: 40,
    });
    const started = performance.now();
    const shortfalls = await orchestrator.warmWithin([
      { id: 'hangs', warm: () => new Promise(() => {}) },
      { id: 'fails', warm: () => Promise.reject(Error('source unreachable')) },
      {
        id: 'throws',
        warm: () => {
          throw Error('bad config');
        },
      },
      { id: 'ok', warm: async () => {} },
    ]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(shortfalls).toEqual([
      { id: 'hangs', outcome: 'timeout', reason: 'not warm within 40ms' },
      { id: 'fails', outcome: 'error', reason: 'source unreachable' },
      { id: 'throws', outcome: 'error', reason: 'bad config' },
    ]);
  });
});

describe('compaction before any plan', () => {
  it('clears the delivery ledger even when no pre-message plan ever succeeded', async () => {
    const signals = new SignalBus();
    const stack = new ContextStack();
    const librarian = new Librarian({ signals, stack });
    const flow = new FlowOrchestrator({
      chorus: () => undefined,
      librarian,
      stack,
      signals,
    });
    // A turn delivered and committed although pre-message failed (no plan).
    await flow.commitDelivery({ layers: [{ id: 'conventions', hash: 'H2' }] });
    expect(librarian.state.injectedLayers.map((record) => record.id)).toEqual(['conventions']);
    await signals.emit({
      id: 'compact-1',
      kind: 'session_compacted',
      source: 'session-adapter:fake',
      content: {},
      timestamp: Date.now(),
    });
    // What rode in a message may be summarized away: the next turn sends it again.
    expect(librarian.state.injectedLayers).toEqual([]);
  });

  it('re-warms stale layers before assembly and leaves fresh ones alone', async () => {
    const signals = new SignalBus();
    let text = 'RULE v1';
    let reads = 0;
    const instructions = new ContextLayer({
      id: 'instructions',
      sources: [
        {
          id: 'src',
          load: async () => {
            reads++;
            return text;
          },
          changed: () => reads > 0 && text !== 'RULE v1',
        },
      ],
    });
    const stack = new ContextStack([instructions]);
    const librarian = new Librarian({ signals, stack });
    const flow = new FlowOrchestrator({
      chorus: () => undefined,
      librarian,
      stack,
      signals,
    });
    await instructions.warm();
    expect(await flow.refreshStale()).toEqual([]);
    text = 'RULE v2';
    expect(await flow.refreshStale()).toEqual(['instructions']);
    expect(instructions.content).toBe('RULE v2');
    expect(reads).toBe(2);
  });
});
