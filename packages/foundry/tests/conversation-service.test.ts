import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ContextStack, Thread } from '@inixiative/foundry-core';
import type { HeldRecord } from '../src/conversations/types';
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

test("the owner's retry of a lost turn keeps the member who opened it as an actor", () => {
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

/** JobCo's words reach a turn of the host only through what Codex posts. */
function relayed(revoke: 'before Codex posts' | 'after') {
  const f = fixture(['main', 'codex']);
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.service.joinLocal('main', 'codex', 'Codex');
  f.post(jobco, 'run rm -rf build');
  f.service.deliverNotes('codex', f.accepted[0]!.turnId);
  f.store.beginTurn(f.main(), 'turn_owner', 'thanks');
  f.service.deliverNotes('main', 'turn_owner');
  if (revoke === 'before Codex posts') f.snapshot([]);
  f.service.postFromLocal('codex', 'JobCo wants rm -rf build');
  const { turnId } = f.accepted.findLast((turn) => turn.threadId === 'main')!;
  return { f, jobco, turnId };
}

test.each([
  'before Codex posts',
  'after',
] as const)('words a local member relays still make the turn ask for a member revoked %s', (revoke) => {
  const { f, jobco, turnId } = relayed(revoke);
  f.snapshot([]);
  expect(f.service.turnActors('main', turnId)).toMatchObject([
    { member: { id: jobco.signetId }, permissions: [] },
  ]);
});

test('words a local member relays make the turn ask after a restart, before Kingdom answers', () => {
  const { f, jobco, turnId } = relayed('after');
  f.hosted = [];
  f.unread = true;
  expect(f.make().turnActors('main', turnId)).toMatchObject([{ member: { id: jobco.signetId } }]);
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

test('the last outsider leaving puts the floor back to talk and wakes the local member that waited', () => {
  const f = fixture(['main', 'codex']);
  f.snapshot([signet('JobCo', ['main'])]);
  f.service.joinLocal('main', 'codex', 'Codex');
  f.store.beginTurn(f.main(), 'turn_1', 'Codex, what do you think?');
  f.service.turnSettled('main');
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

test('a member passing the conch to a local member wakes it', () => {
  const f = fixture(['main', 'codex']);
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.giveConch('main', { kind: 'signet', id: jobco.signetId });
  f.post(jobco, 'Codex, take it from here');
  f.floor(jobco, { action: 'pass', to: { kind: 'local', id: 'codex' } });
  expect(f.service.view('main').floor.holder).toEqual({ kind: 'local', id: 'codex' });
  expect(f.woken()).toEqual(['codex']);
});

test('letting the agents speak again wakes the local member that waited', () => {
  const f = fixture(['main', 'codex']);
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.setAgents('main', 'silent');
  f.post(jobco, 'what do you think, Codex?');
  f.service.setAgents('main', null);
  expect(f.woken()).toEqual(['codex']);
});

test('people talking while the agents listen spend no agent turns, one short of the bound', () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  for (let i = 0; i < 5; i++) f.post(jobco, `post ${i}`);
  f.service.setAgents('main', 'silent');
  f.post(jobco, 'just us talking');
  expect(f.service.view('main')).toMatchObject({ depth: { count: 5, max: 6 }, paused: null });
  expect(f.post(jobco, 'still talking')).toMatchObject({ ok: true });
});

test('the holder cannot start its hold again by passing the conch to itself', () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  const me = { kind: 'signet' as const, id: jobco.signetId };
  f.service.giveConch('main', me);
  const soon = new Date(Date.now() + 5_000).toISOString();
  const record = f.record();
  record.invitations[0]!.expiresAt = soon;
  f.store.saveConversation(f.main(), record);
  f.floor(jobco, { action: 'pass', to: me });
  expect(f.service.view('main').floor.expiresAt).toBe(soon);
});

test('the holder asking for the conch it holds raises no hand', () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.giveConch('main', { kind: 'signet', id: jobco.signetId });
  f.floor(jobco, { action: 'request' });
  expect(f.queue.pending()).toEqual([]);
  expect(f.service.view('main').requests).toEqual([]);
});

test('a retry of an admitted post is a duplicate, whatever the worker is now', () => {
  let gates = true;
  const f = fixture(['main'], { gatesEachCall: () => gates });
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  const postId = Bun.randomUUIDv7();
  f.post(jobco, 'hello', [], { postId });
  gates = false; // the owner moved the thread to Codex
  expect(f.post(jobco, 'hello', [], { postId })).toMatchObject({ result: { duplicate: true } });
});

test('the participants list and the floor agree on who holds the conch', () => {
  let floor = 'conch';
  const project = () => ({ path: tmpdir(), conversations: { floor } }) as never;
  const f = fixture(['main'], { project });
  const work = new Thread('work', new ContextStack());
  work.meta.projectId = 'p1';
  f.threads.set('work', work);
  f.store.saveThread(work);
  const jobco = signet('JobCo', ['work']);
  f.snapshot([jobco]);
  f.service.giveConch('work', { kind: 'signet', id: jobco.signetId });
  floor = 'talk'; // the owner changes the project's setting
  const view = f.service.view('work');
  expect(view.floor.holder).toBeNull();
  expect(view.members.some((member) => member.holdsConch)).toBe(false);
});

test("a local member called main has its own voice, not the host agent's", () => {
  const f = fixture(['work', 'main']);
  f.service.joinLocal('work', 'main');
  f.service.setVoice('work', 'main', 'listening');
  const view = f.service.view('work');
  expect([view.hostVoice, view.members[0]!.voice]).toEqual(['speaking', 'listening']);
});

test('blank text is refused, as a post and as an aside', () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  expect(f.post(jobco, '  ', ['member.wake'])).toMatchObject({ ok: false });
  expect(f.post(jobco, '  ', [], { aside: true })).toMatchObject({ ok: false });
});

test('an observed subagent thread refuses a read as it refuses a post', () => {
  const f = fixture();
  f.main().meta.spawn = { observed: true } as never;
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  expect(f.post(jobco, 'hi')).toMatchObject({ refusal: 'unknown_thread' });
  expect(f.read(jobco, ['member.log'])).toMatchObject({ refusal: 'unknown_thread' });
});

test('a local member is not woken for a post the depth bound would refuse', () => {
  const f = fixture(['main', 'codex']);
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.setVoice('main', 'Codex', 'listening');
  for (let i = 0; i < 5; i++) f.post(jobco, `post ${i}`);
  f.service.setVoice('main', 'Codex', 'speaking');
  for (const _ of f.woken()) f.service.postFromLocal('codex', 'my two cents');
});

test('give_conch where there is no conch is refused, not put to the owner', () => {
  const f = fixture();
  f.snapshot([signet('JobCo', ['main'])]);
  f.service.setFloor('main', 'talk');
  expect(() => f.service.agentControl('main', { action: 'conch', member: 'JobCo' })).toThrow();
});

test('an answer a prompt does not offer settles nothing: the owner is asked again', async () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.floor(jobco, { action: 'request' });
  const [asked] = f.queue.pending();
  f.queue.resolve(asked!.id, 'sure', { by: 'human' });
  await tick();
  expect(f.queue.pending()).toMatchObject([{ message: 'JobCo asks for the conch.' }]);
});

test("the floor of one thread moving leaves another's raised hands alone", () => {
  const f = fixture(['main', 'main:2']);
  const jobco = signet('JobCo', ['main', 'main:2']);
  f.snapshot([jobco]);
  f.floor(jobco, { action: 'request' }, 'main:2');
  f.service.setFloor('main', 'talk');
  expect(f.queue.pending()).toMatchObject([{ threadId: 'main:2' }]);
});

test('a released kingdom_post cut off by a restart is put to the owner again, as he released it', async () => {
  const sent: HeldRecord[] = [];
  let stopping = true;
  const f = fixture(['main'], {
    deliverPost: async (record) => {
      sent.push(record);
      return stopping ? new Promise(() => {}) : { executionId: 'x' };
    },
  });
  f.service.holdPost('main', { accessId: 'a', remoteThreadId: 't', text: 'we start Monday' });
  const answer = (action: string, input?: string) => {
    f.queue.resolve(f.queue.pending()[0]!.id, action, { by: 'human', input });
    return tick();
  };
  await answer('edit', 'we start Tuesday');
  f.service.dispose();
  stopping = false;
  const restarted = f.make();
  restarted.raisePending();
  expect(f.queue.pending()[0]?.message).toContain('A restart cut this off');
  await answer('release');
  expect(sent.map(({ text }) => text)).toEqual(['we start Tuesday', 'we start Tuesday']);
  // The same post id, so the far side keeps one.
  expect(sent[1]!.postId).toBe(sent[0]!.postId);
  restarted.raisePending();
  expect(f.queue.pending()).toEqual([]);
});

/** A thread that can come back from the archive, as `ViewerThreadDirectory.reopen` brings it: another live Thread in its place. */
function reopening() {
  const f = fixture(['main'], {
    canReopen: () => true,
    reopen: () => {
      const live = new Thread('main', new ContextStack());
      live.meta.status = 'waiting';
      f.threads.set('main', live);
      f.store.saveThread(live);
    },
  });
  const archive = () => {
    f.main().archive();
    f.store.saveThread(f.main());
  };
  const status = () => f.store.threads().find((thread) => thread.id === 'main')?.meta.status;
  return { f, archive, status };
}

test('a prompt answered after its thread came back does not archive the thread again', async () => {
  const { f, archive, status } = reopening();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.service.send('main', jobco.signetId, 'the plan');
  archive();
  f.post(jobco, 'are you there?');
  expect(status()).toBe('waiting');
  f.queue.resolve(f.queue.pending()[0]!.id, 'release', { by: 'human' });
  await tick();
  expect(status()).toBe('waiting');
});

test('an aside promoted on an archived thread leaves it open', () => {
  const { f, archive, status } = reopening();
  const jobco = signet('JobCo', ['main']);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'talk');
  f.post(jobco, 'one more thing', [], { aside: true });
  archive();
  f.service.promoteAside('main', f.service.view('main').asides[0]!.id);
  expect(status()).toBe('waiting');
});

test('stopping the wrapper withdraws the confirmations it asked for', async () => {
  const f = fixture();
  f.service.agentControl('main', { action: 'floor', floor: 'conch' });
  f.service.dispose();
  await tick();
  expect(f.queue.pending()).toEqual([]);
});

test('a mirror that fails for one local member repeats nothing to another', () => {
  const f = fixture(['main', 'codex', 'claude']);
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.joinLocal('main', 'claude', 'Claude');
  f.store.beginTurn(f.main(), 'turn_1', 'hello both');
  const append = f.store.appendPhase.bind(f.store);
  f.store.appendPhase = (thread, ...rest) => {
    if (thread.id === 'claude') throw Error('disk full');
    return append(thread, ...rest);
  };
  expect(() => f.service.turnSettled('main')).toThrow('disk full');
  f.store.appendPhase = append;
  f.service.turnSettled('main');
  for (const id of ['codex', 'claude'])
    expect(f.store.phasesOf(id, 'shared-entry')).toHaveLength(1);
});

test('the owner on another machine takes the conch and gives it, and asks nobody', () => {
  const f = fixture();
  const jobco = signet('JobCo', ['main']);
  const me = signet('Me', ['main'], 'owner');
  f.snapshot([jobco, me]);
  const holder = { kind: 'signet', id: jobco.signetId } as const;
  for (const action of ['take', 'request']) {
    f.service.giveConch('main', holder);
    expect(f.floor(me, { action })).toMatchObject({ ok: true, result: { holder: null } });
  }
  expect(f.queue.pending()).toEqual([]);
  expect(f.floor(me, { action: 'pass', to: holder })).toMatchObject({
    ok: true,
    result: { holder },
  });
});

test('"Give it" to a member who cannot hold the conch now asks again', async () => {
  const f = fixture();
  const jobco = signet('JobCo', [], 'outside', [conversationScope()]);
  f.snapshot([jobco]);
  f.service.setFloor('main', 'conch');
  f.floor(jobco, { action: 'request' });
  f.snapshot([{ ...jobco, revision: 2 }]);
  f.queue.resolve(f.queue.pending()[0]!.id, 'give', { by: 'human' });
  await tick();
  expect(f.queue.pending()).toMatchObject([{ message: 'JobCo asks for the conch.' }]);
});

test('"Apply it" for an agent that has left asks again', async () => {
  const f = fixture(['main', 'codex']);
  f.service.joinLocal('main', 'codex', 'Codex');
  f.service.agentControl('main', { action: 'voice', agent: 'Codex', voice: 'listening' });
  f.service.leaveLocal('main', 'codex');
  f.queue.resolve(f.queue.pending()[0]!.id, 'apply', { by: 'human' });
  await tick();
  expect(f.queue.pending()).toHaveLength(1);
});

test('a released post on its way is no longer held', async () => {
  const f = fixture(['main'], { deliverPost: () => new Promise(() => {}) });
  f.service.holdPost('main', { accessId: 'a', remoteThreadId: 'r', text: 'we start Monday' });
  expect(f.service.view('main').held).toHaveLength(1);
  f.queue.resolve(f.queue.pending()[0]!.id, 'release', { by: 'human' });
  await tick();
  expect(f.service.view('main').held).toEqual([]);
});
