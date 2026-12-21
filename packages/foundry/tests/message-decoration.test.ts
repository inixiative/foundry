import { afterEach, describe, expect, test } from 'bun:test';
import {
  ContextLayer,
  ContextStack,
  callOutcomeLabel,
  computeHash,
  Executor,
  type LLMMessage,
  type LLMProvider,
  layerPart,
  type MessageDecoration,
  SignalBus,
} from '@inixiative/foundry-core';
import { FlowOrchestrator, type InjectionPlan } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import { buildAgents, ThreadFactory } from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import { starterConfig } from '../src/viewer/config';
import { type FakeChorus, fakeChorus } from './helpers/fake-chorus';

// Message decoration (CORE-002 "Message Decoration", CORE-003 G3a), asked of the hosted Chorus.
// One call per moment carries the frozen input; each Warden the answer reports is one contribution,
// composed in answer order; a call that brought nothing back is recorded once, on the call; the
// plan is sealed; hydration prepares without committing the delivery ledger.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function setup(names: string[], opts: { budget?: number; chorus?: FakeChorus } = {}) {
  const signals = new SignalBus();
  const layers = names.map((name) => {
    const layer = new ContextLayer({ id: name, prompt: `Instructions for ${name}`, staleness: 1 });
    layer.set(`DOMAIN-${name}-REVISION-A`);
    return layer;
  });
  const stack = new ContextStack(layers);
  const librarian = new Librarian({ stack, signals });
  const chorus = opts.chorus ?? fakeChorus(names);
  for (const name of names) {
    chorus.speak[name] ??= [`ADVICE-${name}`];
    chorus.layers[name] ??= [name];
  }
  const flow = new FlowOrchestrator({
    stack,
    signals,
    librarian,
    chorus: () => chorus.remote,
    contributionBudget: opts.budget,
  });
  cleanups.push(() => {
    flow.dispose();
    librarian.dispose();
  });
  return { flow, stack, librarian, signals, chorus, layers };
}

describe('message decoration from the hosted Chorus', () => {
  test('one call per moment; contributions compose in the answer order, and only spoken ones add snippets', async () => {
    const chorus = fakeChorus(['gamma', 'alpha', 'beta']);
    chorus.speak = { gamma: ['ADVICE-gamma'], beta: ['ADVICE-beta'] };
    const { flow } = setup(['gamma', 'alpha', 'beta'], { chorus });
    delete chorus.speak.alpha;
    const plan = await flow.preMessage('Compose in answer order');
    expect(chorus.sent.map((c) => c.operation)).toEqual(['chorus.advise']);
    expect(chorus.sent[0].input.domains).toBeUndefined();
    expect(plan.contributions.map((c) => c.domain)).toEqual(['gamma', 'alpha', 'beta']);
    expect(plan.contributions.map((c) => callOutcomeLabel(c.outcome))).toEqual([
      'answered:spoke',
      'answered:no-comment',
      'answered:spoke',
    ]);
    expect(plan.snippets).toEqual(['ADVICE-gamma', 'ADVICE-beta']);
    expect(plan.rosterRevision).toBe('r1');
    expect(plan.wholeChorusAnswered).toBe(true);
  });

  test('a sealed plan is frozen and nothing afterwards changes it', async () => {
    const { flow, chorus } = setup(['security']);
    const plan = await flow.preMessage('Seal it');
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.contributions)).toBe(true);
    const snapshot = JSON.stringify(plan);
    chorus.speak.security = ['LATER'];
    await flow.preMessage('Another moment');
    expect(JSON.stringify(plan)).toBe(snapshot);
  });

  test('a call that brought nothing back is recorded once, on the call, never as a Warden that abstained', async () => {
    const { flow, chorus } = setup(['ok', 'other']);
    chorus.refuseNext(1);
    const plan = await flow.preMessage('Refused');
    expect(plan.contributions).toEqual([]);
    expect(plan.snippets).toEqual([]);
    expect(plan.unanswered).toHaveLength(1);
    expect(plan.unanswered[0]).toMatchObject({
      operation: 'chorus.advise',
      kind: 'not-sent',
      refusal: 'chorus_warming',
    });
    expect(plan.wholeChorusAnswered).toBe(false);
  });

  test('every contribution carries the frozen input and its provenance', async () => {
    const { flow, librarian } = setup(['security']);
    const message = 'Provenance please';
    const threadState = librarian.layer.content;
    const plan = await flow.preMessage(message);
    const c = plan.contributions[0];
    expect(c.provenance.inputHash).toBe(computeHash(message));
    expect(c.provenance.threadStateHash).toBe(computeHash(threadState));
    expect(c.provenance.rosterRevision).toBe('r1');
    expect(c.request.status).toBe('supplied');
    if (c.request.status === 'supplied')
      expect(JSON.stringify(c.request.messages)).toContain(message);
    expect(plan.input).toMatchObject({ message, hash: computeHash(message) });

    const prepared = await flow.hydrateDelta(plan);
    const block = prepared.decoration.blocks.find((b) => b.source === 'security')!;
    expect(block.segment).toBe('domain-knowledge');
    expect(block.text).toBe('The security Warden chimed in:\n- ADVICE-security');
    expect(
      prepared.decoration.participants.map((p) => [p.id, callOutcomeLabel(p.outcome)]),
    ).toEqual([['security', 'answered:spoke']]);
  });

  test('budget exclusions are recorded as omissions, not silently dropped', async () => {
    const { flow } = setup(['first', 'second'], { budget: 'ADVICE-first'.length });
    const plan = await flow.preMessage('Tight budget');
    expect(plan.snippets).toEqual(['ADVICE-first']);
    expect(callOutcomeLabel(plan.contributions.find((c) => c.domain === 'second')!.outcome)).toBe(
      'answered:omitted-budget',
    );
    expect(plan.omissions).toEqual([{ domain: 'second', reason: 'budget' }]);
  });

  test('hydration prepares pending ledger records and commit only happens on explicit delivery evidence', async () => {
    const { flow, librarian, layers, signals } = setup(['security']);
    const loaded: string[] = [];
    signals.on('context_loaded', (s) => {
      loaded.push((s.content as { layerId: string }).layerId);
    });
    const plan = await flow.preMessage('Prepare');
    const prepared = await flow.hydrateDelta(plan);
    expect(prepared.pending).toEqual([{ id: 'security', hash: layerPart(layers[0]).hash }]);
    expect(prepared.revisions).toEqual([{ id: 'security', deliveredHash: layers[0].hash }]);
    expect(loaded).toEqual([]);
    expect(librarian.state.injectedLayers).toEqual([]);

    flow.commitDelivery({ layers: prepared.pending });
    await sleep(0);
    expect(loaded).toEqual(['security']);
    expect(librarian.state.injectedLayers.map((r) => [r.id, r.hash])).toEqual([
      ['security', layerPart(layers[0]).hash],
    ]);
  });

  test('a thread with no chorus makes no call and has no Warden contributions', async () => {
    const signals = new SignalBus();
    const stack = new ContextStack([]);
    const librarian = new Librarian({ stack, signals });
    const flow = new FlowOrchestrator({ stack, signals, librarian, chorus: () => undefined });
    cleanups.push(() => {
      flow.dispose();
      librarian.dispose();
    });
    const plan = await flow.preMessage('Nobody to ask');
    expect(plan.contributions).toEqual([]);
    expect(plan.unanswered).toEqual([]);
  });
});

describe('bounded settings', () => {
  test('bounded settings must be finite positive numbers', () => {
    const signals = new SignalBus();
    const stack = new ContextStack([]);
    const librarian = new Librarian({ stack, signals });
    cleanups.push(() => librarian.dispose());
    const make = (extra: Record<string, unknown>) =>
      new FlowOrchestrator({ stack, signals, librarian, chorus: () => undefined, ...extra });

    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => make({ warmTimeoutMs: bad })).toThrow(/warmTimeoutMs/);
    }
    for (const bad of [0, -1, Number.NaN]) {
      expect(() => make({ contributionBudget: bad })).toThrow(/contributionBudget/);
    }
    expect(() =>
      make({ contributionBudget: Number.POSITIVE_INFINITY, warmTimeoutMs: 5 }),
    ).not.toThrow();
  });
});

describe('production runtime delivery', () => {
  function runtimeSetup(handler?: (context: string, payload: string) => Promise<string>) {
    const config = starterConfig('mock', 'mock');
    config.agents = {
      worker: {
        id: 'worker',
        kind: 'executor',
        provider: 'mock',
        model: 'mock',
        prompt: '',
        temperature: 0,
        enabled: true,
      },
    };
    const layer = new ContextLayer({ id: 'security', prompt: 'Review security' });
    layer.set('Known security conventions');
    const stack = new ContextStack([layer]);
    let providerInput: LLMMessage[] = [];
    const provider: LLMProvider = {
      id: 'mock',
      complete: async (messages) => {
        providerInput = structuredClone(messages);
        return { model: 'mock', content: 'done' };
      },
    };
    const chorus = fakeChorus(['security']);
    chorus.speak.security = ['GENERATED-ADVICE-ONLY'];
    chorus.layers.security = ['security'];
    const runtime = new ThreadRuntimeManager({
      config,
      log: () => {},
      warn: () => {},
      chorusRemote: () => chorus.remote,
    });
    cleanups.push(() => runtime.disposeAll());
    const agents = handler
      ? new Map([
          [
            'worker',
            new Executor({
              id: 'worker',
              stack,
              handler: async (context, payload: string) => handler(context, payload),
            }),
          ],
        ])
      : buildAgents(config, stack, { provider });
    const factory = new ThreadFactory({ stack, agents, runtime });
    return { factory, runtime, layer, getProviderInput: () => providerInput };
  }

  test('delivered decoration is recorded on the artifact and committed to the ledger only after completion', async () => {
    const { factory, runtime, layer, getProviderInput } = runtimeSetup();
    const thread = factory.create('delivered', { projectId: 'P' });
    const result = await thread.dispatch('worker', 'ORIGINAL-USER-MESSAGE');

    const artifact = result.meta?.injection as {
      providerMessages?: LLMMessage[];
      userMessage: string;
      decoration?: MessageDecoration;
    };
    expect(artifact.userMessage).toBe('ORIGINAL-USER-MESSAGE');
    expect(artifact.providerMessages).toEqual(getProviderInput());
    expect(JSON.stringify(artifact.providerMessages)).toContain('GENERATED-ADVICE-ONLY');
    expect(
      artifact.decoration?.participants.map((p) => [p.id, callOutcomeLabel(p.outcome)]),
    ).toEqual([['security', 'answered:spoke']]);
    expect(
      artifact.decoration?.blocks.some(
        (b) => b.source === 'security' && b.segment === 'domain-knowledge',
      ),
    ).toBe(true);

    const ledger = runtime.get('delivered')!.librarian.state.injectedLayers;
    expect(ledger.map((r) => [r.id, r.hash])).toContainEqual(['security', layerPart(layer).hash]);
  });

  test('a failure before send leaves the delivery ledger empty', async () => {
    const { factory, runtime } = runtimeSetup(async () => {
      throw new Error('provider unreachable');
    });
    const thread = factory.create('failed', { projectId: 'P' });
    await expect(thread.dispatch('worker', 'ORIGINAL-USER-MESSAGE')).rejects.toThrow(
      'provider unreachable',
    );
    expect(runtime.get('failed')!.librarian.state.injectedLayers).toEqual([]);
  });

  test('the delivery record names what was delivered, and the ledger records it', async () => {
    const { factory, runtime } = runtimeSetup();
    const thread = factory.create('delivery', { projectId: 'P' });
    const layer = thread.stack.getLayer('security')!;
    const result = await thread.dispatch('worker', 'Deliver');
    const delivery = result.meta?.delivery as import('@inixiative/foundry-core').DeliveryRecord;
    expect(delivery.layers.find((l) => l.id === 'security')).toMatchObject({
      id: 'security',
      projectId: 'P',
      threadId: 'delivery',
      deliveredHash: layer.hash,
      drift: false,
    });
    expect(delivery.committed).toContain('security');
    const ledger = runtime.get('delivery')!.librarian.state.injectedLayers;
    expect(ledger.find((r) => r.id === 'security')!.hash).toBe(layerPart(layer).hash);
  });

  test('a sealed plan is exposed to the executor', async () => {
    const { factory } = runtimeSetup();
    const thread = factory.create('sealed', { projectId: 'P' });
    const result = await thread.dispatch('worker', 'Seal it');
    const plan = (result.meta?.injection as { plan?: InjectionPlan }).plan;
    expect(plan).toBeDefined();
    expect(Object.isFrozen(plan)).toBe(true);
    expect(plan!.input.message).toBe('Seal it');
  });
});
