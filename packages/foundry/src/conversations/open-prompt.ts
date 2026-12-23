/**
 * @atlas
 * @kind type
 * @partOf feature:conversations
 */

export interface OpenHeld {
  readonly promptId: string;
  readonly controller: AbortController;
  surface?: string;
}
