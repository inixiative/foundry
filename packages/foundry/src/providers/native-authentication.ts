/**
 * @atlas
 * @kind service
 * @partOf feature:nativeAuth
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { MUSE_COMPETING_ENV } from '@inixiative/agent-session/muse-env';
import { sha256Hex } from '@inixiative/foundry-core';
import { z } from 'zod';
import { readPrivateJson } from '../client/private-file';
import {
  defaultProfileDirectory,
  isDefaultProfile,
  isFoundryLogin,
  OWN_LOGIN_LABELS,
  profileEnvironment,
} from './default-profiles';
import {
  codexUserConfig,
  extractClaudeFastMode,
  type HarnessSettingsLaunch,
  shareCodexUserSetup,
} from './harness-settings';
import {
  assertPrivateProfile,
  assertProfile,
  assertUserProfile,
  writeCredentialHome,
  writeProfileConfiguration,
} from './private-profile';

/** The native CLIs a login belongs to: Claude Code, Codex, Muse Code, Antigravity, Gemini CLI and Grok. */
export const NATIVE_RUNTIMES = ['claude', 'codex', 'muse', 'agy', 'gemini', 'grok'] as const;
export type NativeRuntime = (typeof NATIVE_RUNTIMES)[number];

/** Inherited env vars that override Antigravity / Gemini CLI subscription logins with metered keys or Vertex AI.
 * Kept import-free here (mirrors `AGY_COMPETING_ENV` / `GEMINI_CLI_COMPETING_ENV` in `@inixiative/agent-session`)
 * so Kingdom client seams never pull in the session runtime graph (`kingdom-seam.test.ts`). */
const GOOGLE_COMPETING_ENV = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GEMINI_CLI_AUTH_OVERRIDE',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_ADC_AUTH',
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'CLOUD_CODE_URL',
  'USER_INFO_OVERRIDE_URL',
]);

export type NativeAuthenticationSource = {
  /** Local identities, never provider account names or secrets. */
  id: string;
  integrationId: string;
  runtime: NativeRuntime;
  /** The person's own label for this login ("inixiative", "work"): never the provider account's name. */
  name?: string;
  /** Whose subscription it is, in the person's words (personal, inixiative, work). */
  owner?: string;
} & (
  | {
      mode: 'native-profile';
      profileDirectory: string;
      /**
       * A Claude login made with `claude setup-token` (Anthropic's own sign-in, inference only, one
       * year): the private file under `profileDirectory` that holds the token. The launch hands it to
       * the child as `CLAUDE_CODE_OAUTH_TOKEN`; it is never logged, copied or sent anywhere else.
       */
      tokenFile?: string;
    }
  | {
      mode: 'gateway';
      baseUrl: string;
      credential:
        | { type: 'environment'; variable: string }
        | {
            type: 'command';
            command: string;
            args?: string[];
            refreshIntervalMs?: number;
          };
    }
);

const identity = {
  id: z.string(),
  integrationId: z.string(),
  runtime: z.enum(NATIVE_RUNTIMES),
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[^\r\n\0]+$/)
    .optional(),
  owner: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(/^[^\r\n\0]+$/)
    .optional(),
};
const sourceSchema = z.discriminatedUnion('mode', [
  z
    .object({
      ...identity,
      mode: z.literal('native-profile'),
      profileDirectory: z.string(),
      tokenFile: z.string().optional(),
    })
    .strict(),
  z
    .object({
      ...identity,
      mode: z.literal('gateway'),
      baseUrl: z.string(),
      credential: z.discriminatedUnion('type', [
        z.object({ type: z.literal('environment'), variable: z.string() }).strict(),
        z
          .object({
            type: z.literal('command'),
            command: z.string(),
            args: z.array(z.string()).optional(),
            refreshIntervalMs: z.number().optional(),
          })
          .strict(),
      ]),
    })
    .strict(),
]);

/** The account limits a native session reports (agent-session's LimitSnapshot), declared here so a
 * consumer of this module never compiles agent-session's sources. */
export interface NativeLimitSnapshot {
  readonly runtime: NativeRuntime;
  readonly source: 'poll' | 'stream';
  readonly observedAt: number;
  readonly windows: readonly {
    readonly id: string;
    readonly usedPercent: number;
    readonly resetsAt?: number;
    readonly windowMinutes?: number;
  }[];
  readonly blocked?: boolean;
}

export interface NativeAuthenticationLaunch {
  readonly bindingId: string;
  readonly sourceId: string;
  readonly integrationId: string;
  readonly model?: string;
  readonly effort?: string;
  readonly capacityId?: string;
  readonly mode: NativeAuthenticationSource['mode'] | 'kingdom-subscription' | 'local';
  check(): void;
  /** `harness`: a main thread's Claude loads the user's own settings (CORE-003); absent, none.
   * `session`: its own model and effort, for a CLI that takes them only from its config (Grok). */
  launch(
    argv: string[],
    env: Record<string, string | undefined>,
    harness?: HarnessSettingsLaunch,
    session?: { model?: string; effort?: string },
  ): { argv: string[]; env: Record<string, string | undefined> };
  /** Records the launched native child, so a lock left by a crashed owner can be reclaimed once both are dead. */
  adopt?(pid: number): void;
  release(): void;
  /** Account limits the native session observed for this launch's login. */
  observeLimits?(limits: NativeLimitSnapshot): void;
  /** A turn on this launch was admitted (about to be written to the native session): a run on its login. */
  admitted?(): void;
  /**
   * The native session failed (a failed turn, a host that would not start) and the login may be why.
   * The provider confirms with a read-only check before acting on it: a rejected Kingdom-released
   * login is reported back so Kingdom marks it as needing a new sign-in; a run Kingdom signs for is
   * asked for again. True when the login is confirmed rejected or the run refused: the session should
   * end, so its next launch takes another login.
   */
  loginFailed?(): Promise<boolean>;
}

export interface NativeAuthenticationProvider {
  bindingId(threadId: string, runtime: NativeRuntime): string;
  resolveBindingId?(threadId: string, runtime: NativeRuntime): Promise<string>;
  prepare(threadId: string, runtime: NativeRuntime): Promise<NativeAuthenticationLaunch>;
}

/** The child's environment without inherited credentials, endpoints or profile overrides: only the
 * binding's own source may set them, after this. Foundry's instruction-file switch is policy, not a credential.
 * A Muse launch also loses agent-session's Muse strip list (`MUSE_COMPETING_ENV`, from its import-free `muse-env`
 * subpath, so Kingdom never compiles the transports), and never self-updates (the CLI must stay on the version
 * agent-session's SDK is pinned to). Grok likewise loses its own strip list and never self-updates. */
export function withoutCompetingCredentials(
  inherited: Record<string, string | undefined>,
  runtime?: NativeRuntime,
) {
  const env = { ...inherited };
  for (const key of Object.keys(env))
    if (
      /^(ANTHROPIC_|OPENAI_|CODEX_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|FOUNDRY_GATEWAY_TOKEN$|AGENT_GATEWAY_TOKEN$)/.test(
        key,
      ) ||
      (runtime === 'muse' && MUSE_COMPETING_ENV.test(key)) ||
      (runtime === 'grok' && /^(XAI_|GROK_)/.test(key)) ||
      ((runtime === 'agy' || runtime === 'gemini') && GOOGLE_COMPETING_ENV.has(key))
    )
      delete env[key];
  if (inherited.CLAUDE_CODE_DISABLE_CLAUDE_MDS === '1') env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  if (runtime === 'muse') env.MUSE_NO_AUTO_UPDATE = '1';
  if (runtime === 'grok') env.GROK_DISABLE_AUTOUPDATER = '1';
  return env;
}

/** Codex launch overrides limited to launch controls. A denylist of provider keys can be bypassed by
 * TOML quoting, dotted keys or new auth settings. */
export function assertCodexLaunchArguments(argv: readonly string[]) {
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (/^(?:--profile(?:=|$)|--oss(?:=|$)|--local-provider(?:=|$)|-p)/.test(arg))
      throw Error('Conflicting native authentication settings');
    const override =
      arg === '-c' || arg === '--config'
        ? argv[++index]
        : arg.startsWith('--config=')
          ? arg.slice(9)
          : arg.startsWith('-c')
            ? arg.slice(2).replace(/^=/, '')
            : undefined;
    if (
      override !== undefined &&
      !/^(sandbox_mode|approval_policy|model_reasoning_effort)\s*=/.test(override) &&
      !/^web_search\s*=\s*"disabled"$/.test(override)
    )
      throw Error('Conflicting native authentication settings');
    if ((arg === '-c' || arg === '--config') && override === undefined)
      throw Error('Missing native configuration override');
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = sha256Hex;
const quote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
/** A private home reads credentials from its linked auth.json; Codex's keyring entry is keyed by the home's path. */
const PRIVATE_HOME_CONFIG = 'cli_auth_credentials_store = "file"\n';

/** Foundry-owned launch configuration. No model calls, credential export or
 * background daemon. Native runtimes own native refresh; gateway helpers own
 * gateway-token renewal. Sources and selections contain references only. */
export class NativeAuthentication {
  private sources = new Map<string, Readonly<NativeAuthenticationSource>>();
  private selections = new Map<string, string>();
  private revoked = new Set<string>();
  /** `shared`: concurrent holders of a native profile (every main thread on one login). They
   * exclude, and are excluded by, the exclusive lock that a warm worker holds.
   * `privateHome`: Codex native profiles run on a Foundry-owned CODEX_HOME under `directory` that holds only the
   * profile's login, so the user's instructions, memories, skills, config and history never reach the child. The
   * profile keeps the lock and stays the one refresh target. */
  constructor(
    private options: {
      directory: string;
      sources: NativeAuthenticationSource[];
      defaultSourceId?: string;
      shared?: boolean;
      privateHome?: boolean;
    },
  ) {
    this.options = { ...options };
    if (!isAbsolute(options.directory)) throw Error('Authentication directory must be absolute');
    const parsed = z.array(sourceSchema).safeParse(options.sources);
    if (!parsed.success)
      throw Error(
        'Invalid native authentication configuration; only credential references are allowed',
      );
    for (const source of parsed.data) {
      if (
        !uuid.test(source.id) ||
        !uuid.test(source.integrationId) ||
        !NATIVE_RUNTIMES.includes(source.runtime)
      )
        throw Error('Invalid native authentication identity');
      // Muse Code, Antigravity, Gemini CLI and Grok bill only their own saved login; no gateway mode.
      if (source.runtime === 'muse' && source.mode !== 'native-profile')
        throw Error('A Muse Code login is a native profile; Muse has no gateway mode');
      const label = OWN_LOGIN_LABELS[source.runtime];
      if (label && source.mode !== 'native-profile')
        throw Error(`${label} runs on a native profile; it has no gateway mode`);
      if (this.sources.has(source.id)) throw Error('Duplicate authentication source');
      if (source.mode === 'native-profile') {
        if (!isAbsolute(source.profileDirectory))
          throw Error('Native profile directory must be absolute');
        if (
          source.tokenFile !== undefined &&
          (source.runtime !== 'claude' ||
            !isAbsolute(source.tokenFile) ||
            dirname(source.tokenFile) !== source.profileDirectory)
        )
          throw Error('A setup-token file belongs to a Claude login, inside its own profile');
      } else if (source.mode === 'gateway') {
        let url: URL;
        try {
          url = new URL(source.baseUrl);
        } catch {
          throw Error('Invalid gateway endpoint');
        }
        if (
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          (url.protocol !== 'https:' &&
            !(
              url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
            ))
        )
          throw Error('Gateway requires HTTPS or loopback HTTP without URL credentials');
        if (source.credential.type === 'environment') {
          if (!/^[A-Z_][A-Z0-9_]*$/.test(source.credential.variable))
            throw Error('Invalid credential environment reference');
        } else if (source.credential.type === 'command') {
          if (
            !isAbsolute(source.credential.command) ||
            [source.credential.command, ...(source.credential.args ?? [])].some(
              (v) => typeof v !== 'string' || /[\r\n\0]/.test(v),
            )
          )
            throw Error('Invalid credential helper');
          const interval = source.credential.refreshIntervalMs ?? 300000;
          if (!Number.isSafeInteger(interval) || interval < 0)
            throw Error('Invalid credential refresh interval');
        } else throw Error('Unsupported credential delivery');
      } else throw Error('Unsupported native authentication mode');
      this.sources.set(source.id, Object.freeze(source));
    }
    if (options.defaultSourceId && !this.sources.has(options.defaultSourceId))
      throw Error('Unknown default authentication source');
    if (
      options.privateHome &&
      [...this.sources.values()].some(
        (source) => source.runtime !== 'codex' || source.mode !== 'native-profile',
      )
    )
      throw Error('A private home requires Codex native profiles');
  }
  select(threadId: string, sourceId: string): void {
    if (!this.sources.has(sourceId)) throw Error('Unknown authentication source');
    this.selections.set(threadId, sourceId);
  }
  /** Stops new launches and sends; upstream revocation remains provider-specific. */
  revoke(sourceId: string): void {
    this.revoked.add(sourceId);
  }
  private source(threadId: string, runtime: NativeRuntime) {
    const id = this.selections.get(threadId) ?? this.options.defaultSourceId;
    const source = id && this.sources.get(id);
    if (!source || source.runtime !== runtime || this.revoked.has(source.id))
      throw Error('Native authentication source unavailable');
    return source;
  }
  bindingId(threadId: string, runtime: NativeRuntime): string {
    const { name: _label, owner: _owner, ...source } = this.source(threadId, runtime);
    // The label is the person's own and may change; the native binding (and its history) does not.
    return `${threadId}:auth:${source.id}:${hash(JSON.stringify(source))}`;
  }
  private privateHomePath(sourceId: string): string {
    return join(this.options.directory, sourceId, 'codex-home');
  }
  /** The CODEX_HOME a Codex native profile launches on: the private home when configured, prepared as launch prepares it. */
  protected async codexHome(
    source: Extract<NativeAuthenticationSource, { mode: 'native-profile' }>,
  ): Promise<string> {
    if (!this.options.privateHome) return source.profileDirectory;
    assertProfile(source.profileDirectory, 'codex');
    const home = this.privateHomePath(source.id);
    writeCredentialHome(home, await realpath(source.profileDirectory), PRIVATE_HOME_CONFIG);
    return home;
  }
  async prepare(threadId: string, runtime: NativeRuntime): Promise<NativeAuthenticationLaunch> {
    const source = this.source(threadId, runtime);
    if (source.mode === 'native-profile' && threadId.includes(':aux:'))
      throw Error(
        'Auxiliary sessions require a gateway source or a separate decision provider; native profiles have one refresh owner',
      );
    const bindingId = this.bindingId(threadId, runtime);
    if (source.mode === 'native-profile') {
      assertProfile(source.profileDirectory, runtime);
      if (
        runtime === 'agy' &&
        isDefaultProfile(source.profileDirectory, 'agy') &&
        !existsSync(source.profileDirectory)
      ) {
        mkdirSync(source.profileDirectory, { recursive: true, mode: 0o700 });
        assertUserProfile(source.profileDirectory);
      }
    }
    const directory =
      source.mode === 'native-profile'
        ? await realpath(source.profileDirectory)
        : join(this.options.directory, source.id, hash(bindingId));
    const ownerId = Bun.randomUUIDv7();
    const shared = source.mode === 'native-profile' && this.options.shared === true;
    const sharedLocks = join(directory, '.foundry-auth-shared');
    const privateHome = this.options.privateHome ? this.privateHomePath(source.id) : undefined;
    let active = false;
    let released = false;
    const check = () => {
      if (released || this.bindingId(threadId, runtime) !== bindingId)
        throw Error('Native authentication binding changed or was released');
    };
    const files: Array<[string, string]> = [];
    if (source.mode === 'gateway') {
      // Isolated user-level configuration; no upstream secrets are written.
      if (runtime === 'codex') {
        let config = `web_search = "disabled"\ncli_auth_credentials_store = "ephemeral"\nmodel_provider = "foundry_gateway"\n[model_providers.foundry_gateway]\nname = "Foundry gateway"\nbase_url = ${JSON.stringify(source.baseUrl)}\nwire_api = "responses"\n`;
        if (source.credential.type === 'environment')
          config += 'env_key = "FOUNDRY_GATEWAY_TOKEN"\n';
        else
          config += `[model_providers.foundry_gateway.auth]\ncommand = ${JSON.stringify(source.credential.command)}\nargs = ${JSON.stringify(source.credential.args ?? [])}\nrefresh_interval_ms = ${source.credential.refreshIntervalMs ?? 300000}\n`;
        files.push([join(directory, 'config.toml'), config]);
      } else {
        const helper =
          source.credential.type === 'command'
            ? [source.credential.command, ...(source.credential.args ?? [])].map(quote).join(' ')
            : undefined;
        files.push([
          join(directory, 'settings.json'),
          JSON.stringify({ ...(helper ? { apiKeyHelper: helper } : {}) }),
        ]);
      }
    }
    return Object.freeze({
      bindingId,
      sourceId: source.id,
      integrationId: source.integrationId,
      mode: source.mode,
      check,
      launch: (
        argv: string[],
        inherited: Record<string, string | undefined>,
        harness?: HarnessSettingsLaunch,
      ) => {
        check();
        // A main thread loading the user's own Codex setup runs on its own home beside the plain
        // one, so decision sessions on the same login never read the user's config.
        const home = privateHome && harness ? `${privateHome}-user` : privateHome;
        // The user's own Codex setup is in their own home, also when this login is another one.
        const userCodex =
          runtime === 'codex' && isFoundryLogin(directory)
            ? defaultProfileDirectory('codex')
            : directory;
        const homeConfig =
          home && harness ? PRIVATE_HOME_CONFIG + codexUserConfig(userCodex) : PRIVATE_HOME_CONFIG;
        const writeHome = (target: string) => {
          writeCredentialHome(target, directory, homeConfig);
          if (harness) shareCodexUserSetup(target, userCodex);
        };
        if (active) throw Error('Authentication launch already owns a process');
        const lock = join(directory, '.foundry-auth-lock');
        const env = withoutCompetingCredentials(inherited, runtime);
        for (const configured of this.sources.values())
          if (configured.mode === 'gateway' && configured.credential.type === 'environment')
            delete env[configured.credential.variable];
        // A default login location is selected by leaving the override unset.
        Object.assign(
          env,
          home
            ? { CODEX_HOME: home }
            : source.mode === 'native-profile'
              ? profileEnvironment(runtime, directory)
              : { [runtime === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR']: directory },
        );
        if (source.mode === 'native-profile' && source.tokenFile)
          env.CLAUDE_CODE_OAUTH_TOKEN = readSetupToken(source);
        if (source.mode === 'gateway') {
          if (source.credential.type === 'environment') {
            const token = process.env[source.credential.variable];
            if (!token || /[\r\n\0]/.test(token)) throw Error('Gateway credential unavailable');
            delete env[source.credential.variable];
            env[runtime === 'codex' ? 'FOUNDRY_GATEWAY_TOKEN' : 'ANTHROPIC_AUTH_TOKEN'] = token;
          }
          if (runtime === 'claude') {
            env.ANTHROPIC_BASE_URL = source.baseUrl;
            env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
            if (source.credential.type === 'command')
              env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS = String(
                source.credential.refreshIntervalMs ?? 300000,
              );
          }
        }
        let launchArgs = [...argv];
        if (source.mode === 'gateway' && runtime === 'claude') {
          const { argv: stripped, fastMode } = extractClaudeFastMode(
            argv,
            'Conflicting gateway authentication settings',
          );
          if (
            stripped.some(
              (arg) =>
                arg === '--setting-sources' ||
                arg === '--bare' ||
                arg.startsWith('--setting-sources='),
            )
          )
            throw Error('Conflicting gateway authentication settings');
          launchArgs = [
            ...stripped,
            '--setting-sources',
            'user',
            ...(fastMode !== undefined ? ['--settings', JSON.stringify({ fastMode })] : []),
          ];
        }
        if (runtime === 'codex') assertCodexLaunchArguments(argv);
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        if (source.mode === 'native-profile') assertProfile(directory, runtime);
        else assertPrivateProfile(directory);
        reclaimDeadOwners(lock, sharedLocks);
        const owner = JSON.stringify({
          id: ownerId,
          pid: process.pid,
          sourceId: source.id,
          threadId,
        });
        if (shared) {
          // Register first, then check the exclusive lock: either side always observes the other.
          for (let attempt = 0; ; attempt++) {
            mkdirSync(sharedLocks, { recursive: true, mode: 0o700 });
            // A last holder may remove an empty registry between these two steps.
            try {
              writeFileSync(join(sharedLocks, `${ownerId}.json`), owner, {
                flag: 'wx',
                mode: 0o600,
              });
              break;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || attempt >= 2) throw error;
            }
          }
          if (existsSync(lock)) {
            unlinkSync(join(sharedLocks, `${ownerId}.json`));
            throw Error('Native profile is in use or unavailable; release its owner before reuse');
          }
          if (home)
            try {
              writeHome(home);
            } catch {
              unlinkSync(join(sharedLocks, `${ownerId}.json`));
              try {
                rmdirSync(sharedLocks);
              } catch {
                /* Another holder remains. */
              }
              throw Error('Could not prepare the private native home');
            }
        } else {
          try {
            mkdirSync(lock, { mode: 0o700 });
          } catch {
            throw Error('Native profile is in use or unavailable; release its owner before reuse');
          }
          if (readdirSafe(sharedLocks).length) {
            rmdirSync(lock);
            throw Error('Native profile is in use or unavailable; release its owner before reuse');
          }
          try {
            for (const [path, contents] of files)
              writeProfileConfiguration(directory, path, contents);
            if (home) writeHome(home);
            writeFileSync(join(lock, 'owner.json'), owner, { mode: 0o600 });
          } catch {
            try {
              unlinkSync(join(lock, 'owner.json'));
            } catch {}
            rmdirSync(lock);
            throw Error('Could not write native authentication configuration');
          }
        }
        active = true;
        return { argv: launchArgs, env };
      },
      adopt: (pid: number) => {
        if (!active) return;
        const file = shared
          ? join(sharedLocks, `${ownerId}.json`)
          : join(directory, '.foundry-auth-lock', 'owner.json');
        const owner = JSON.parse(readFileSync(file, 'utf8'));
        if (owner.id !== ownerId)
          throw Error('Authentication lock ownership changed; adoption refused');
        writeFileSync(file, JSON.stringify({ ...owner, childPid: pid }), { mode: 0o600 });
      },
      release: () => {
        released = true;
        if (active) {
          const lock = shared
            ? join(sharedLocks, `${ownerId}.json`)
            : join(directory, '.foundry-auth-lock', 'owner.json');
          const owner = JSON.parse(readFileSync(lock, 'utf8'));
          if (owner.id !== ownerId)
            throw Error('Authentication lock ownership changed; cleanup refused');
          unlinkSync(lock);
          if (!shared) rmdirSync(join(directory, '.foundry-auth-lock'));
          // Remove the shared registry when this was the last holder; a concurrent registration keeps it.
          else
            try {
              rmdirSync(sharedLocks);
            } catch {
              /* Not empty or already removed. */
            }
          active = false;
        }
      },
    });
  }
}

/** A setup-token login's token, read from its private file at launch; refused when the file is not private. */
export function readSetupToken(
  source: Extract<NativeAuthenticationSource, { mode: 'native-profile' }>,
): string {
  if (!source.tokenFile) throw Error('This login has no setup token');
  assertPrivateProfile(source.profileDirectory);
  const token = readPrivateJson(source.tokenFile, 'Claude setup token') as { token?: unknown };
  if (typeof token?.token !== 'string' || !/^sk-ant-oat\d+-[A-Za-z0-9_-]{20,}$/.test(token.token))
    throw Error('This Claude login has no usable setup token; sign in again');
  return token.token;
}

/** The environment a login's own read-only checks (status, limits) run in: its home, and its token. */
export function loginEnvironment(
  source: Extract<NativeAuthenticationSource, { mode: 'native-profile' }>,
): Record<string, string> {
  return {
    ...profileEnvironment(source.runtime, source.profileDirectory),
    ...(source.tokenFile ? { CLAUDE_CODE_OAUTH_TOKEN: readSetupToken(source) } : {}),
  };
}

function dead(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid)
    return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Only an owner that recorded its native child, with both gone, is reclaimed; anything else still needs a person. */
function deadOwner(file: string): boolean {
  try {
    const owner = JSON.parse(readFileSync(file, 'utf8'));
    return dead(owner.pid) && dead(owner.childPid);
  } catch {
    return false;
  }
}

function reclaimDeadOwners(lock: string, sharedLocks: string) {
  const owner = join(lock, 'owner.json');
  if (deadOwner(owner))
    try {
      unlinkSync(owner);
      rmdirSync(lock);
    } catch {
      /* Another launch reclaimed it first. */
    }
  for (const entry of readdirSafe(sharedLocks))
    if (entry.endsWith('.json') && deadOwner(join(sharedLocks, entry)))
      try {
        unlinkSync(join(sharedLocks, entry));
      } catch {
        /* Already reclaimed. */
      }
}

function readdirSafe(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
