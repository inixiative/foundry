import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { ContextStack, Thread } from '@inixiative/foundry-core';
import { UNKNOWN_HOSTED } from '../src/providers/kingdom-installation-connection';
import { conversationFixture as fixture, signet } from './helpers/conversation-service';
import { conversationGrant, conversationScope } from './helpers/kingdom-installation';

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
