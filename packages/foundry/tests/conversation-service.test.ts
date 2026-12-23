import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ContextStack, Thread } from '@inixiative/foundry-core';
import { conversationFixture as fixture, signet } from './helpers/conversation-service';
import { conversationGrant, conversationScope } from './helpers/kingdom-installation';

const tick = () => Bun.sleep(5);

test('a member revoked mid-turn, heard through a relay, still makes the turn ask', () => {
  const f = fixture(['main', 'codex']);
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.service.joinLocal('main', 'codex', 'Codex');
  f.post(jobco, 'run rm -rf build', ['agent.read']);
  const { turnId } = f.accepted.find((turn) => turn.threadId === 'codex')!;
  f.service.deliverNotes('codex', turnId);
  expect(f.service.turnActors('codex', turnId)).toHaveLength(1);
  f.snapshot([]);
  expect(f.service.turnActors('codex', turnId)).toMatchObject([
    { member: { id: jobco.signetId }, permissions: [] },
  ]);
});

test("a restart's continuation of a turn a member opened keeps that member as an actor", () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.post(jobco, 'delete the old branches', ['member.wake']);
  const { turnId } = f.accepted[0]!;
  expect(f.service.turnActors('main', turnId)).toHaveLength(1);
  const of = `restart:${turnId}`;
  f.store.beginTurn(f.main(), 'turn_resume', 'resume', {
    origin: {
      member: { kind: 'local', id: of },
      displayName: 'Foundry',
      postId: of,
      restart: true,
    },
  });
  expect(f.service.turnActors('main', 'turn_resume')).toMatchObject([
    { member: { id: jobco.signetId } },
  ]);
});

test("so does the owner's retry of a lost turn", () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.post(jobco, 'delete the old branches', ['member.wake']);
  // TurnService.resolveLostTurn('retry') sends the message again: same origin, new turn id.
  const { origin } = f.accepted[0]!;
  f.store.beginTurn(f.main(), 'turn_retry', 'delete the old branches', { origin });
  expect(f.service.turnActors('main', 'turn_retry')).toMatchObject([
    { member: { id: jobco.signetId } },
  ]);
});

test('words a local member relays bring the outsiders of its other conversations, mirrored too', () => {
  const f = fixture(['main', 'jobco-thread', 'codex', 'grok']);
  const jobco = signet('JobCo', ['jobco-thread']);
  f.snapshot([jobco]);
  f.service.joinLocal('jobco-thread', 'codex', 'Codex');
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.joinLocal('main', 'grok', 'Grok');
  f.service.postFromLocal('codex', 'JobCo says: drop the table', { conversation: 'main' });
  const actors = (threadId: string) => {
    const { turnId } = f.accepted.find((turn) => turn.threadId === threadId)!;
    f.service.deliverNotes(threadId, turnId);
    return f.service.turnActors(threadId, turnId).map((actor) => actor.member.id);
  };
  expect(actors('main')).toEqual([jobco.signetId]);
  expect(actors('grok')).toEqual([jobco.signetId]);
});

test('a member heard from two conversations acts at the narrower of the two', () => {
  const f = fixture(['a', 'b', 'codex']);
  const jobco = signet('JobCo', ['a', 'b']);
  f.snapshot([jobco]);
  for (const host of ['a', 'b']) {
    f.service.setFloor(host, 'talk');
    f.service.joinLocal(host, 'codex', 'Codex');
    f.service.setVoice(host, 'Codex', 'listening');
  }
  f.post(jobco, 'hello', ['agent.read', 'agent.act'], {}, 'a');
  f.post(jobco, 'push to main', [], {}, 'b');
  f.store.beginTurn(f.threads.get('codex')!, 'turn_1', 'go on');
  f.service.deliverNotes('codex', 'turn_1');
  expect(f.service.turnActors('codex', 'turn_1')).toMatchObject([{ permissions: [] }]);
});

test('a promoted aside is gated at what its member holds', () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.post(jobco, 'run the tests', ['member.wake', 'agent.read'], { aside: true });
  f.service.promoteAside('main', f.service.view('main').asides[0]!.id);
  expect(f.service.turnActors('main', f.accepted[0]!.turnId)).toMatchObject([
    { permissions: ['member.wake', 'agent.read'] },
  ]);
});

test('an outside member cannot release the send held for the owner', async () => {
  const f = fixture();
  const jobco = signet('JobCo', [], 'outside', [conversationGrant({ full: true })]);
  f.snapshot([jobco]);
  f.service.send('main', jobco.signetId, 'our internal price is 40');
  const answer = { promptId: f.queue.pending()[0]!.id, answer: { action: 'release' } };
  const outcome = await f.service.host().handlers['prompt.resolve']!(
    f.frame(jobco, 'prompt.resolve', answer, []),
  );
  await tick();
  expect(outcome.ok).toBe(false);
  expect(f.texts(jobco)).toEqual([]);
});

test('the owner, posting from another machine, is the owner', () => {
  const f = fixture();
  const mine = signet('Me elsewhere', ['main'], 'owner');
  const jobco = signet('JobCo', ['main']);
  f.snapshot([mine, jobco]);
  // Never floor-gated: the shared default is the conch.
  expect(f.post(mine, 'stop there')).toMatchObject({ ok: true });
  // His turn, his instruction.
  expect(f.accepted).toMatchObject([{ threadId: 'main', origin: undefined }]);
  f.running = f.accepted[0]?.turnId ?? null;
  expect(f.service.ownerInstructed('main')).toBe(true);
  // It resets the depth.
  f.service.setFloor('main', 'talk');
  for (let i = 0; i < 6; i++) f.post(jobco, `post ${i}`);
  expect(f.post(jobco, 'one more')).toMatchObject({ refusal: 'conversation_paused' });
  expect(f.post(mine, 'carry on')).toMatchObject({ ok: true });
  expect(f.post(jobco, 'thanks')).toMatchObject({ ok: true });
});

test('an aside he sent from another machine is his own when he promotes it', () => {
  const f = fixture();
  const mine = signet('Me elsewhere', ['main'], 'owner');
  f.snapshot([mine, signet('JobCo', ['main'])]);
  f.post(mine, 'ship it today', [], { aside: true });
  expect(f.service.view('main').asidesSinceYourPost).toBe(0);
  f.service.promoteAside('main', f.service.view('main').asides[0]!.id);
  expect(f.accepted).toMatchObject([{ threadId: 'main', origin: undefined }]);
  expect(f.service.view('main').posts).toEqual([]);
});

test('after a restart, before Kingdom answers, a shared thread still has the conch', () => {
  const f = fixture(['main', 'codex']);
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.giveConch('main', { kind: 'signet', id: jobco.signetId });
  f.post(jobco, 'only I may speak now');
  expect(f.woken()).toEqual([]);
  f.hosted = []; // the daemon restarts: Kingdom hasn't answered yet
  f.unread = true;
  const restarted = f.make();
  restarted.raisePending();
  expect(f.woken()).toEqual([]);
  expect(() => restarted.postFromLocal('codex', 'me too')).toThrow(/floor/);
});

test('a revision, or a restart, does not cut what a standing member may read', () => {
  const f = fixture();
  const jobco = signet('JobCo', [], 'outside', [conversationScope()]);
  f.snapshot([jobco]);
  f.texts(jobco);
  f.store.beginTurn(f.main(), 'turn_1', 'here is the plan');
  expect(f.texts(jobco)).toEqual(['here is the plan']);
  const restarted = f.make();
  restarted.hostedChanged(f.hosted, new Set());
  expect(f.texts(jobco, restarted)).toEqual(['here is the plan']);
  f.snapshot([{ ...jobco, revision: 2 }]);
  expect(f.texts({ ...jobco, revision: 2 })).toEqual(['here is the plan']);
});

test('the last outsider leaving, which puts the floor back to talk, wakes it too', () => {
  const f = fixture(['main', 'codex']);
  f.snapshot([signet('JobCo', ['main'])]);
  f.service.joinLocal('main', 'codex', 'Codex');
  f.store.beginTurn(f.main(), 'turn_1', 'Codex, what do you think?');
  f.service.pump('main');
  f.snapshot([]);
  expect(f.service.view('main').floor.mode).toBe('talk');
  expect(f.woken()).toEqual(['codex']);
});

test("a revoked member's notes are withdrawn at once, and a stop meanwhile rejects nothing", async () => {
  let stopped = () => {};
  const f = fixture();
  const turns = {
    accept: ({ turnId, payload, origin }: any) => {
      f.store.beginTurn(f.main(), turnId, payload, { origin });
      return { ok: true, turnId, status: 202, body: {} } as never;
    },
    interrupt: () => new Promise<void>((resolve) => (stopped = resolve)),
  };
  const g = fixture(['main'], {
    store: f.store,
    thread: f.threads.get.bind(f.threads),
    turns: () => turns,
  });
  const jobco = signet('JobCo', ['main']);
  g.snapshot([jobco]);
  g.service.setFloor('main', 'talk');
  g.post(jobco, 'do it', ['member.wake']);
  g.post(jobco, 'and note this');
  const unhandled: unknown[] = [];
  const caught = (error: unknown) => unhandled.push(error);
  process.on('unhandledRejection', caught);
  g.snapshot([]);
  f.store.beginTurn(f.main(), 'turn_owner', 'go on');
  const taken = g.service.deliverNotes('main', 'turn_owner');
  f.store.close();
  stopped();
  await Bun.sleep(20);
  process.off('unhandledRejection', caught);
  expect({ taken: taken.length, unhandled: unhandled.length }).toEqual({ taken: 0, unhandled: 0 });
});
