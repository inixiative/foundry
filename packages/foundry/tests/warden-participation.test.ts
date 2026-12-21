import { afterEach, expect, test } from 'bun:test';
import {
  type AdviceOutcome,
  ContextLayer,
  ContextStack,
  callOutcomeLabel,
  type LLMMessage,
  SignalBus,
} from '@inixiative/foundry-core';
import { PLAN_ASK_NOTE } from '../src/agents/chorus-reception';
import { FlowOrchestrator } from '../src/agents/flow-orchestrator';
import { Librarian } from '../src/agents/librarian';
import { buildAgents, ThreadFactory } from '../src/agents/thread-factory';
import { ThreadRuntimeManager } from '../src/agents/thread-runtime';
import type { ToolObservation } from '../src/agents/tool-activity';
import { starterConfig } from '../src/viewer/config';
import { fakeChorus } from './helpers/fake-chorus';

// Every Warden is asked at every trigger point that reaches it, through one call to the project's
// hosted Chorus; NO_COMMENT is the expected answer and adds nothing to the thread.

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

const text = (messages: readonly LLMMessage[]) =>
  messages
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');

function runtimeFixture(says?: string[]) {
  const inputs: LLMMessage[][] = [];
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
  const stack = new ContextStack([]);
  const chorus = fakeChorus(['security']);
  if (says) chorus.speak.security = says;
  const manager = new ThreadRuntimeManager({
    config,
    log() {},
    warn() {},
    chorusRemote: () => chorus.remote,
  });
  const factory = new ThreadFactory({
    stack,
    runtime: manager,
    agents: buildAgents(config, stack, {
      provider: {
        id: 'mock',
        async complete(messages) {
          inputs.push(structuredClone(messages));
          return { model: 'mock', content: 'done' };
        },
      },
    }),
  });
  const thread = factory.create('participation', { projectId: 'P' });
  cleanups.push(() => manager.disposeAll());
  return { thread, inputs };
}

test('a NO_COMMENT adds nothing to the message delivered to the native session', async () => {
  const silent = runtimeFixture();
  const message = 'Harden the security of the webhook endpoint';
  const result = await silent.thread.dispatch('worker', message, undefined, { messageId: 'm1' });
  const plan = (
    result.meta?.injection as
      | { plan?: { contributions: Array<{ domain: string; outcome: AdviceOutcome }> } }
      | undefined
  )?.plan;
  // Asked (the trigger fired), answered NO_COMMENT, and journalled as such.
  expect(plan?.contributions.map((c) => [c.domain, callOutcomeLabel(c.outcome)])).toEqual([
    ['security', 'answered:no-comment'],
  ]);
  const delivered = text(silent.inputs[0]!);
  expect(delivered).toContain(message);
  // The reception charter (a standing layer) describes chimes; no Warden chimed in.
  expect(delivered).not.toContain('The security Warden chimed in');
  expect(delivered).not.toContain('Domain decisions');
  expect(delivered).not.toContain('no-comment');
  const user = silent.inputs[0]!.filter((m) => m.role === 'user').at(-1)!;
  // Only Foundry's plan ask (a fresh thread with no plan) rides with it.
  expect(user.content).toBe(`${message}\n\n---\n\n${PLAN_ASK_NOTE}`);

  // The same turn with something to say does reach the session, so the silence above is the protocol's.
  const vocal = runtimeFixture(['Route the URL through the SSRF helper.']);
  await vocal.thread.dispatch('worker', message, undefined, { messageId: 'm1' });
  expect(text(vocal.inputs[0]!)).toContain(
    'The security Warden chimed in:\n- Route the URL through the SSRF helper.',
  );
});

const DOMAINS = ['schema', 'frontend', 'ship', 'prose'];

function flowFixture() {
  const signals = new SignalBus();
  const stack = new ContextStack(DOMAINS.map((id) => new ContextLayer({ id })));
  const librarian = new Librarian({ stack, signals });
  const chorus = fakeChorus([...DOMAINS]);
  const flow = new FlowOrchestrator({ stack, signals, librarian, chorus: () => chorus.remote });
  cleanups.push(() => {
    flow.dispose();
    librarian.dispose();
  });
  return { flow, chorus };
}

test('user-message: the whole chorus is asked on every message, whatever it says', async () => {
  const { flow, chorus } = flowFixture();
  for (const message of [
    'Add a soft delete to the Prisma schema for segments',
    'thanks',
    'merci, et maintenant le déploiement',
  ]) {
    chorus.sent.length = 0;
    const plan = await flow.preMessage(message);
    expect(chorus.sent.map((c) => [c.operation, c.input.domains])).toEqual([
      ['chorus.advise', undefined],
    ]);
    expect(
      plan.contributions.map((c) => [c.domain, callOutcomeLabel(c.outcome), c.trigger]),
    ).toEqual(DOMAINS.map((domain) => [domain, 'answered:no-comment', 'user-message']));
  }
});

test("agent-action: one guard call over the turn's activity reaches every Warden", async () => {
  const { flow, chorus } = flowFixture();
  const edit: ToolObservation = {
    tool: 'Edit',
    input: { file_path: '/repo/apps/web/app/components/Button.tsx' },
  };
  const report = await flow.postAction({ turnId: 't1', observations: [edit] });
  expect(chorus.sent.map((c) => c.operation)).toEqual(['chorus.guard']);
  expect(report.outcomes.map((o) => [o.domain, o.outcome.status, o.noComment])).toEqual(
    DOMAINS.map((domain) => [domain, 'answered', true]),
  );
  expect(report.wardensChecked).toEqual(DOMAINS);
});
