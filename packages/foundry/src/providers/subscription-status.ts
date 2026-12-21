/**
 * @atlas
 * @kind helper
 * @partOf primitive:nativeSessions
 */
import type { ClaudeCodeSessionAdapterConfig } from './session-adapter';

type Spawn = NonNullable<NonNullable<ClaudeCodeSessionAdapterConfig['defaults']>['spawn']>;
type Child = ReturnType<Spawn>;
/** A native CLI's read-only status command, as launched: its output and exit. */
export type StatusProcess = Pick<Child, 'stdout' | 'stderr' | 'exited' | 'kill'>;

/** `codex login status`: a ChatGPT (subscription) login, never an API key. It reports on stderr. */
export async function codexSubscriptionStatus(proc: StatusProcess): Promise<boolean> {
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return code === 0 && /^Logged in using ChatGPT$/m.test(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

/**
 * `muse usage --json` (no model turn): signed in when it exits 0 with a subscription allowance tier
 * (`allowance.tier`, e.g. "Muse Code Everyday Usage"), or with no allowance yet because the server
 * answered for the subscription with no usage in a new window (`reason: "server_sent_no_usage"`,
 * measured on 1.4.14, 2026-11-02). Status shows no other login signal, and a logged-out CLI still
 * serves cached models, so Meta's answer about the subscription is the proof. Nothing about the
 * account is kept.
 */
export async function museSubscriptionStatus(proc: StatusProcess): Promise<boolean> {
  try {
    const [code, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (code !== 0) return false;
    const usage = JSON.parse(stdout);
    if (usage?.allowance === null && usage?.reason === 'server_sent_no_usage') return true;
    const tier = usage?.allowance?.tier;
    return typeof tier === 'string' && tier.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * `muse usage --json` on a login a session just failed with: true only when Meta rejected the login
 * itself (the CLI exits non-zero naming `credential_rejected`; measured on 1.4.14 with a token Meta
 * does not accept). Anything else (a network failure, a timeout, a missing CLI) is not a rejection, so a
 * one-off failure never sends a working login back for a new sign-in.
 */
export async function museLoginRejected(proc: StatusProcess): Promise<boolean> {
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return code !== 0 && /\bcredential_rejected\b/.test(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

/** Supported read-only status command: a claude.ai login, or a subscription `setup-token` (`oauth_token`).
 * Never an API key. Never persist raw output or account identity. */
export async function subscriptionStatus(proc: StatusProcess): Promise<boolean> {
  try {
    const [code, stdout] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (code !== 0) return false;
    const status = JSON.parse(stdout);
    return status.loggedIn === true && ['claude.ai', 'oauth_token'].includes(status.authMethod);
  } catch {
    return false;
  }
}
