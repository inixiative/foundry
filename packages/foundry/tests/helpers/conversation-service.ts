import { afterEach } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActionQueue, ContextStack, Thread } from '@inixiative/foundry-core';
import type { ConversationPermission } from '@inixiative/integrations/contracts';
import type { HostedSignet } from '@inixiative/signet';
import { ConversationService } from '../../src/conversations/service';
import type { ConversationServiceDeps } from '../../src/conversations/service-deps';
import type { ConversationRecord } from '../../src/conversations/types';
import { LocalSessionStore } from '../../src/persistence/local-session-store';
import { conversationGrant } from './kingdom-installation';

type Permissions = ConversationPermission[];
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

/** A Signet as Kingdom lists it, with a conversation row for each thread in `on`. */
export const signet = (
  name: string,
  on: string[],
  audience: 'owner' | 'outside' = 'outside',
  resources = on.map((threadId) => conversationGrant({ threadId })),
) =>
  ({
    signetId: Bun.randomUUIDv7(),
    name,
    revision: 1,
    lifecycle: 'ongoing',
    expiresAt: null,
    maxRequests: null,
    recipient: { recipientModel: 'User', id: Bun.randomUUIDv7(), displayName: name, audience },
    resources,
  }) as HostedSignet;

/** A conversation service over a real journal, with the turns, prompts and snapshots in hand. */
export function conversationFixture(ids = ['main'], over: Partial<ConversationServiceDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'conversation-service-'));
  const store = new LocalSessionStore(join(dir, 'sessions.sqlite'));
  const threads = new Map(ids.map((id) => [id, new Thread(id, new ContextStack())]));
  for (const thread of threads.values()) store.saveThread(thread);
  const queue = new ActionQueue();
  const f = {
    store,
    threads,
    queue,
    hosted: [] as HostedSignet[],
    /** A paired Kingdom hasn't sent its list yet. */
    unread: false,
    running: null as string | null,
    accepted: [] as Array<{ threadId: string; turnId: string; origin?: any }>,
    /** A wrapper over this journal; a second one is the daemon after a restart. */
    make: (): ConversationService =>
      new ConversationService({
        store,
        thread: (id) => threads.get(id),
        threads: () => [...threads.values()],
        turns: () => ({
          accept: ({ threadId, turnId = `turn_${Bun.randomUUIDv7()}`, payload, origin }) => {
            store.beginTurn(threads.get(threadId)!, turnId, payload, origin && { origin });
            f.accepted.push({ threadId, turnId, origin });
            return { ok: true, turnId, status: 202, body: {} } as never;
          },
          interrupt: async () => undefined,
          runningTurn: () => f.running,
        }),
        queue,
        project: () => undefined,
        hosted: () => f.hosted,
        hostedUnread: () => f.unread,
        subscriptions: () => [],
        log: () => {},
        ...over,
      }),
    frame: (
      from: HostedSignet,
      operation: string,
      input: unknown,
      permissions: Permissions,
      threadId = 'main',
    ) =>
      ({
        type: 'operation.request',
        requestId: Bun.randomUUIDv7(),
        signetId: from.signetId,
        acceptedRevision: from.revision,
        member: { signetId: from.signetId, displayName: from.name },
        threadId,
        permissions,
        operation,
        input,
      }) as never,
    post: (
      from: HostedSignet,
      text: string,
      permissions: Permissions = [],
      extra: object = {},
      threadId = 'main',
    ): any =>
      service.admit(
        f.frame(
          from,
          'thread.prompt',
          { postId: Bun.randomUUIDv7(), text, ...extra },
          permissions,
          threadId,
        ),
      ),
    floor: (from: HostedSignet, floor: object, threadId = 'main'): unknown =>
      service.host().handlers['thread.floor']!(
        f.frame(from, 'thread.floor', { floor }, [], threadId),
      ),
    read: (from: HostedSignet, permissions: Permissions, by = service): any =>
      by.host().handlers['thread.read']!(f.frame(from, 'thread.read', {}, permissions)),
    texts: (from: HostedSignet, by = service): string[] =>
      f.read(from, ['member.log'], by).result.entries.map((entry: any) => entry.text),
    snapshot: (hosted: HostedSignet[]) => {
      f.hosted = hosted;
      service.hostedChanged(hosted, new Set());
    },
    main: () => threads.get('main')!,
    record: () => store.conversation<ConversationRecord>('main')!,
    woken: (): string[] => f.accepted.map((turn) => turn.threadId),
    service: null as unknown as ConversationService,
  };
  const service: ConversationService = f.make();
  f.service = service;
  cleanup.push(() => {
    service.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return f;
}
