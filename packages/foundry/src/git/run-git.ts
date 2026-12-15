/**
 * @atlas
 * @kind helper
 * @partOf infrastructure:git
 */

export interface GitRunResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Spawn one `git` command with optional `--no-optional-locks`, stdin, env overrides, and a hard
 * timeout that kills the process and waits for exit before returning.
 */
export async function runGit(
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string | undefined>;
    readonly stdin?: string;
    readonly timeoutMs?: number;
    readonly noOptionalLocks?: boolean;
  } = {},
): Promise<GitRunResult> {
  const argv = options.noOptionalLocks ? ['git', '--no-optional-locks', ...args] : ['git', ...args];
  const proc = Bun.spawn(argv, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : undefined,
    stdin: options.stdin !== undefined ? new Response(options.stdin) : 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let timedOut = false;
  const timer =
    options.timeoutMs !== undefined
      ? setTimeout(() => {
          timedOut = true;
          try {
            proc.kill('SIGKILL');
          } catch {
            /* already exited */
          }
        }, options.timeoutMs)
      : undefined;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ok: !timedOut && exitCode === 0, stdout, stderr };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
