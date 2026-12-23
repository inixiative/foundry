/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { ActionOption, ActionResolution, Thread } from '@inixiative/foundry-core';
import type { ConversationServiceDeps } from './service-deps';

/** One prompt the owner has open; `surface` is set by the surface that answers it. */
export interface OpenPrompt {
  readonly promptId: string;
  readonly controller: AbortController;
  surface?: string;
}

/** The owner prompts one part keeps open, one per key, each forgotten once answered or withdrawn. */
export class OwnerPrompts {
  private readonly open = new Map<string, OpenPrompt>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly failed: string,
  ) {}

  get(key: string): OpenPrompt | undefined {
    return this.open.get(key);
  }

  /** Ask the owner to choose. Only his own answer reaches `answer`: a withdrawn prompt or a timeout is none. */
  ask(
    key: string,
    thread: Thread,
    prompt: { message: string; options: readonly ActionOption[]; meta: Record<string, unknown> },
    answer: (resolution: ActionResolution, open: OpenPrompt) => unknown,
  ): void {
    const queue = this.deps.queue;
    if (!queue || this.open.has(key)) return;
    const controller = new AbortController();
    // Structural: the owner's own decision, never answered by an "always" policy.
    const meta = { structural: true, ...prompt.meta };
    const asked = queue.prompt({
      kind: 'choice',
      threadId: thread.id,
      agentId: 'conversation',
      capability: 'conversation',
      message: prompt.message,
      options: prompt.options.map((option) => ({ ...option })),
      signal: controller.signal,
      meta,
    });
    // The queue registers a prompt before its first await, so it is findable now.
    const promptId = queue.pending().find((pending) => pending.meta === meta)?.id;
    if (!promptId) return;
    const open: OpenPrompt = { promptId, controller };
    this.open.set(key, open);
    void asked
      .then((resolution) => (resolution.by === 'human' ? answer(resolution, open) : undefined))
      .catch((error: unknown) =>
        this.deps.log?.(`[Conversations] ${this.failed}: ${(error as Error).message}`),
      )
      .finally(() => {
        if (this.open.get(key) === open) this.open.delete(key);
      });
  }

  /** Let go of an answered prompt, so its key can be asked again. */
  forget(key: string): void {
    this.open.delete(key);
  }

  /** Withdraw the open prompts whose key matches (every one, by default). */
  withdraw(matches: (key: string) => boolean = () => true): void {
    for (const [key, open] of this.open)
      if (matches(key)) {
        this.open.delete(key);
        open.controller.abort();
      }
  }
}
