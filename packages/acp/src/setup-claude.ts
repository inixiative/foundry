/**
 * @atlas
 * @kind config
 * @partOf feature:acp
 */
import { ensureAgentClisOnPath, hasClaudeSubscription } from '@inixiative/foundry/daemon';

/** Why Foundry can't run on this machine's Claude Code, when it can't. */
export async function claudeProblem(): Promise<string | undefined> {
  if (!(await ensureAgentClisOnPath(['claude'])).has('claude'))
    return "Claude Code isn't installed. Install it from https://claude.com/claude-code, sign in, and run this command again.";
  return (await hasClaudeSubscription())
    ? undefined
    : "Foundry runs on a Claude subscription, and Claude Code didn't say it is signed in with one; an API key won't do. Run `claude`, type /login, and run this command again.";
}
