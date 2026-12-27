/**
 * @atlas
 * @kind service
 * @partOf primitive:nativeSessions
 */
/** What a launch sets to sign its CLI in and to say whom it calls. Every launch drops an inherited one first. */
const LAUNCH_SIGN_IN = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  // why: without Kingdom's address Claude Code sends the run's token to Anthropic
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'FOUNDRY_GATEWAY_TOKEN',
  'AGENT_GATEWAY_TOKEN',
];

/** The environment after a launch bound it: the allowlist plus what the binding itself set to sign in. */
export function boundLaunchEnvironment(input: Record<string, string | undefined>) {
  return { ...nativeTextEnvironment(input), ...pick(input, LAUNCH_SIGN_IN) };
}

const pick = (input: Record<string, string | undefined>, keys: string[]) =>
  Object.fromEntries(
    keys.filter((key) => input[key] !== undefined).map((key) => [key, input[key]!]),
  );

export function nativeTextEnvironment(input: Record<string, string | undefined>) {
  const keys = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'TMPDIR',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TERM',
    'CI',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'GROK_HOME',
    // Where Muse Code reads its login (`$XDG_CONFIG_HOME/muse`) and keeps sessions (`$XDG_DATA_HOME/muse`);
    // not credentials. Kept so a launch finds the same login and sessions the user's own `muse` does.
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    // Set by Muse, Antigravity and Grok launches: the CLI stays on its installed version during runs.
    'MUSE_NO_AUTO_UPDATE',
    'AGY_CLI_DISABLE_AUTO_UPDATE',
    'GROK_DISABLE_AUTOUPDATER',
    // Native compaction policy set by claude-context-budget; not credentials.
    'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
    'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
    // Foundry composes instruction files itself (prompts/instruction-stack.ts); not credentials.
    'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
  ];
  return pick(input, keys);
}
