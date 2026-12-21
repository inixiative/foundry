/**
 * @atlas
 * @kind helper
 * @partOf primitive:nativeSessions
 */
import { type LimitSnapshot, probeClaudeLimits } from '@inixiative/agent-session';

/**
 * The Claude login's usage reading (each window's percent used and reset time, the plan), as the CLI
 * reports it over its control channel: no model call. Undefined when the CLI does not answer.
 */
export async function claudeLimits(cwd: string): Promise<LimitSnapshot | undefined> {
  try {
    return (await probeClaudeLimits({ cwd, timeoutMs: 30_000 })) ?? undefined;
  } catch {
    return undefined;
  }
}
