/**
 * @atlas
 * @kind config
 * @partOf feature:acp
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { acpLaunchPath, readAcpLaunch, startDaemon } from '@inixiative/foundry/client';
import {
  DAEMON_LOG_DIR,
  daemonLoaded,
  ensureAgentClisOnPath,
  ensureStarterSettings,
  installDaemon,
  installedConfigDirectory,
  installedDaemon,
  readHold,
} from '@inixiative/foundry/daemon';
import { $ } from 'bun';
import packageJson from '../package.json' with { type: 'json' };
import { linkChorus, projectFolder } from './setup-chorus';
import { ask, info, ok, warn } from './setup-console';
import { addToHosts } from './setup-hosts';

export const SETUP_USAGE = `foundry-acp setup [--chorus <id> --owner <owner> [--repository <owner/name>]] [--yes]

Sets up Foundry on this Mac, for your editor:
  1. installs @inixiative/foundry-acp globally (bun), so editors and launchd have a stable path;
  2. installs and starts the Foundry daemon (a launchd agent; macOS only);
  3. adds Foundry to T3 Code and Paseo when they are here, and shows the command for other editors;
  4. with --chorus, links this folder to that Chorus once it is approved in Kingdom.

Kingdom shows the whole command on each project's page.

  --chorus <id>             the Chorus whose Wardens answer in this folder
  --owner <owner>           who this Foundry belongs to in Kingdom
  --repository <owner/name> the project's repository, to check this is its folder; repeat for several
  --kingdom <url>           Kingdom's API, when it is not the default
  --yes                     answer yes to every question except whether this is the right folder
  --reinstall               replace an installed daemon, or restart it on this version`;

const PORT = 4500;

/** The Foundry checkout this package runs from, when it is one (development), else undefined. */
function checkoutRoot(packageDir: string): string | undefined {
  const root = resolve(packageDir, '..', '..');
  return existsSync(join(root, 'scripts', 'daemon', 'supervisor.ts')) &&
    existsSync(join(root, '.git'))
    ? root
    : undefined;
}

/** The global bun install of this version, and whether it was installed just now (this run came from a bunx cache). */
async function stablePackage(
  packageDir: string,
  yes: boolean,
): Promise<{ directory: string; isNew: boolean }> {
  const globalDir = join(
    process.env.BUN_INSTALL ?? join(homedir(), '.bun'),
    'install',
    'global',
    'node_modules',
    '@inixiative',
    'foundry-acp',
  );
  const installed = existsSync(join(globalDir, 'package.json'))
    ? (JSON.parse(readFileSync(join(globalDir, 'package.json'), 'utf8')) as { version?: string })
        .version
    : undefined;
  if (realpathSync(packageDir) === (existsSync(globalDir) ? realpathSync(globalDir) : ''))
    return { directory: globalDir, isNew: false };
  if (installed === packageJson.version) return { directory: globalDir, isNew: false };
  const spec = `@inixiative/foundry-acp@${packageJson.version}`;
  if (
    !(await ask(
      `Install ${spec} globally with bun (gives you \`foundry\` and \`foundry-acp\`)?`,
      yes,
    ))
  )
    throw Error(`Setup needs a stable install for hosts and launchd: run \`bun add -g ${spec}\``);
  const added = await $`bun add -g ${spec}`.nothrow();
  if (added.exitCode !== 0) throw Error(`bun add -g ${spec} failed`);
  ok(`installed ${spec} (${globalDir})`);
  return { directory: globalDir, isNew: true };
}

/** A bun path that survives upgrades (Homebrew's Cellar path does not): bun's own, else the one on PATH. */
function stableBun(): string {
  const own = join(process.env.BUN_INSTALL ?? join(homedir(), '.bun'), 'bin', 'bun');
  return existsSync(own) ? own : (Bun.which('bun') ?? process.execPath);
}

/** Where `@inixiative/foundry` resolves from the given foundry-acp install. */
function foundryDir(acpDir: string): string {
  return dirname(dirname(Bun.resolveSync('@inixiative/foundry', acpDir)));
}

async function daemonAnswers(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const launch = readAcpLaunch(acpLaunchPath());
      const response = await fetch(`${launch.endpoint}/api/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (response.status < 500) return true;
    } catch {}
    await Bun.sleep(1_000);
  }
  return false;
}

/** Whether this machine's Claude Code is there and signed in: Foundry runs on it. */
async function claudeProblem(): Promise<string | undefined> {
  const claude = (await ensureAgentClisOnPath(['claude'])).get('claude');
  if (!claude)
    return "Claude Code isn't installed. Install it from https://claude.com/claude-code, sign in, and run this command again.";
  const status = await $`${claude.binary} auth status --json`.quiet().nothrow();
  return status.exitCode === 0
    ? undefined
    : "Claude Code isn't signed in. Run `claude`, sign in, and run this command again.";
}

/** Installs and starts the daemon unless one runs already; `restart` moves a running one to this version. */
async function setUpDaemon(options: {
  readonly checkout: string | undefined;
  readonly program: string[] | undefined;
  readonly reinstall: boolean;
  readonly restart: boolean;
}): Promise<void> {
  const { checkout, program } = options;
  const workingDirectory = checkout ?? join(homedir(), '.foundry', 'home');
  const installed = installedDaemon();
  const elsewhere =
    installed &&
    (!installed.readable || resolve(installed.workingDirectory) !== resolve(workingDirectory));
  if (elsewhere && !options.reinstall) {
    ok(
      `a Foundry daemon is already installed${installed.readable ? `, running from ${installed.workingDirectory}` : ` (${installed.plistPath})`}`,
    );
    info('foundry-acp connects to whichever daemon is running; pass --reinstall to replace it');
    if (!(await daemonLoaded())) await startDaemon();
    return;
  }
  const isCurrent =
    installed?.readable &&
    (!program ||
      (installed.program.length === program.length &&
        installed.program.every((arg, i) => arg === program[i]))) &&
    (await daemonLoaded());
  // Reinstalling restarts the daemon and ends its live sessions: only on request, or for a new version.
  if (isCurrent && !options.reinstall && !options.restart) {
    const configDirectory = installedConfigDirectory();
    const held = configDirectory ? readHold(configDirectory) : undefined;
    if (held)
      throw Error(
        held.reason === 'stopped'
          ? 'Foundry is installed but stopped. Add --reinstall to the command to start it.'
          : `Foundry is installed but can't start (${held.error}). Add --reinstall to the command to try again.`,
      );
    ok('Foundry is installed and running');
    return;
  }
  if (!checkout) await ensureStarterSettings(workingDirectory);
  await installDaemon({
    workingDirectory,
    ...(program ? { program } : {}),
    port: PORT,
    log: info,
  });
  ok(`Foundry is installed (logs: ${DAEMON_LOG_DIR}/foundry.out.log)`);
}

export async function runSetup(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    strict: true,
    options: {
      chorus: { type: 'string' },
      owner: { type: 'string' },
      repository: { type: 'string', multiple: true },
      kingdom: { type: 'string' },
      yes: { type: 'boolean' },
      reinstall: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(SETUP_USAGE);
    return 0;
  }
  if (process.platform !== 'darwin') throw Error('Foundry runs on macOS only for now.');
  const { chorus, owner } = values;
  if (!chorus !== !owner)
    throw Error('--chorus and --owner go together. Copy the whole command from Kingdom.');
  const yes = Boolean(values.yes);
  // Asked first, so a wrong folder or a missing login is known before anything is installed.
  const link =
    chorus && owner
      ? {
          path: await projectFolder(values.repository ?? []),
          chorusId: chorus,
          owner,
          ...(values.kingdom ? { url: values.kingdom } : {}),
        }
      : undefined;
  const problem = await claudeProblem();
  if (problem && link) throw Error(problem);
  if (problem) warn(problem);

  const packageDir = resolve(import.meta.dir, '..');
  const checkout = checkoutRoot(packageDir);
  const { directory, isNew } = checkout
    ? { directory: packageDir, isNew: false }
    : await stablePackage(packageDir, yes);
  if (checkout) ok(`using the Foundry checkout at ${checkout}`);
  const bun = stableBun();
  await setUpDaemon({
    checkout,
    program: checkout ? undefined : [bun, 'run', join(foundryDir(directory), 'src', 'start.ts')],
    reinstall: Boolean(values.reinstall),
    restart: isNew,
  });
  if (!(await daemonAnswers(60_000)))
    throw Error(`Foundry did not start within a minute; see ${DAEMON_LOG_DIR}/foundry.err.log`);
  const editors = await addToHosts([bun, join(directory, 'src', 'cli.ts')], yes);

  if (link) await linkChorus(readAcpLaunch(acpLaunchPath()).endpoint, link);
  const editor = editors.length ? editors.join(' or ') : 'your editor';
  console.log(
    `\nDone. In ${editor}, choose Foundry as the agent and start a new thread${link ? ` in ${link.path}` : ''}.`,
  );
  return 0;
}
