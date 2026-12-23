/**
 * @atlas
 * @kind service
 * @partOf feature:conversations
 */
import type { ActionOption, ActionResolution, Thread } from '@inixiative/foundry-core';
import type { ConversationServiceDeps } from './service-deps';

type Answer = Pick<ActionResolution, 'action' | 'input'>;

interface OwnerPrompt {
  message: string;
  options: readonly ActionOption[];
  meta: Record<string, unknown>;
  /** Throws when an answer it offers can't be carried out as given. */
  check?: (answer: Answer) => void;
}

/** One prompt the owner has open; `surface` is set by the surface that answers it. */
interface OpenPrompt {
  readonly promptId: string;
  readonly threadId: string;
  readonly prompt: OwnerPrompt;
  readonly controller: AbortController;
  surface?: string;
}

/** Throws unless the prompt offers the answer and it can be carried out. */
function checkAnswer({ options, check }: OwnerPrompt, answer: Answer): void {
  if (!options.some((option) => option.id === answer.action))
    throw Error(`${answer.action} is not an answer this prompt offers`);
  check?.(answer);
}

/** The owner prompts one part keeps open, one per key, each forgotten once answered or withdrawn. */
export class OwnerPrompts {
  private readonly open = new Map<string, OpenPrompt>();

  constructor(
    private readonly deps: ConversationServiceDeps,
    private readonly failed: string,
  ) {}

  /** The id of the prompt open under a key. */
  promptId(key: string): string | undefined {
    return this.open.get(key)?.promptId;
  }

  /**
   * Ask the owner to choose, once per key while it is open. Only his own answer reaches `answer`: a
   * withdrawn prompt or a timeout is none, and one that can't be carried out asks him again.
   */
  ask(
    key: string,
    thread: Thread,
    prompt: OwnerPrompt,
    answer: (resolution: ActionResolution, surface: string | undefined) => unknown,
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
    const open: OpenPrompt = { promptId, threadId: thread.id, prompt, controller };
    this.open.set(key, open);
    void asked
      .then((resolution) => {
        if (resolution.by !== 'human') return undefined;
        try {
          checkAnswer(prompt, resolution);
        } catch {
          this.open.delete(key);
          this.ask(key, thread, prompt, answer);
          return undefined;
        }
        return answer(resolution, open.surface);
      })
      .catch((error: unknown) =>
        this.deps.log?.(`[Conversations] ${this.failed}: ${(error as Error).message}`),
      )
      .finally(() => {
        if (this.open.get(key) === open) this.open.delete(key);
      });
  }

  /** Answer an open prompt from a surface, checked first: only a good answer settles it. */
  submit(key: string, answer: Answer, surface?: string): void {
    const open = this.open.get(key);
    if (!open) throw Error('No open prompt for this item');
    checkAnswer(open.prompt, answer);
    if (surface) open.surface = surface;
    const { action, input } = answer;
    if (!this.deps.queue?.resolve(open.promptId, action, { by: 'human', input }))
      throw Error('The prompt was already answered');
  }

  /** Withdraw a thread's open prompts but the ones under `kept`. */
  withdrawExcept(threadId: string, kept: ReadonlySet<string>): void {
    for (const [key, open] of this.open)
      if (open.threadId === threadId && !kept.has(key)) this.withdraw(key, open);
  }

  withdrawAll(): void {
    for (const [key, open] of this.open) this.withdraw(key, open);
  }

  private withdraw(key: string, open: OpenPrompt): void {
    this.open.delete(key);
    open.controller.abort();
  }
}
