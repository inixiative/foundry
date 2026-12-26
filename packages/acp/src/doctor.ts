/**
 * @atlas
 * @kind config
 * @partOf feature:acp
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  acpLaunchPath,
  FoundryClient,
  FoundryHttpError,
  type ProjectChorusHealth,
  readAcpLaunch,
} from '@inixiative/foundry/client';
import {
  checkReadiness,
  DAEMON_LOG_DIR,
  daemonLoaded,
  installedConfigDirectory,
  installedDaemon,
} from '@inixiative/foundry/daemon';
import { $ } from 'bun';
import packageJson from '../package.json' with { type: 'json' };
import { checkoutRoot, daemonAnswers, editorCommand, globalPackage, holdProblem } from './setup';
import { chorusProblem } from './setup-chorus';
import { claudeProblem } from './setup-claude';
import { info, say, warn } from './setup-console';
import { hostSettings, hostsHere, type SetupHost } from './setup-hosts';
import { withoutBunxFolders } from './setup-path';

/** The error that ended the daemon, when its log ends with one; the rest of the log is never shown. */
function endingError(): string | undefined {
  const file = join(DAEMON_LOG_DIR, 'foundry.err.log');
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  // why: Bun prints its version last when an uncaught error ends a process
  if (!lines.at(-1)?.startsWith('Bun v')) return undefined;
  return lines.findLast((line) => /^\w+: /.test(line));
}

/** Why Foundry isn't running here, when it isn't. */
async function daemonProblem(): Promise<string | undefined> {
  if (!installedDaemon()) return "Foundry isn't installed. Run the setup command Kingdom shows.";
  if (await daemonAnswers(1_000)) return undefined;
  const hold = holdProblem();
  if (hold) return hold;
  if (!(await daemonLoaded()))
    return 'Foundry is installed but not started. A new Foundry thread in your editor starts it, and so does the setup command.';
  const configDirectory = installedConfigDirectory();
  const { errors } = configDirectory ? await checkReadiness(configDirectory) : { errors: [] };
  return ["Foundry is installed but isn't answering.", endingError(), ...errors]
    .filter(Boolean)
    .join('\n  ');
}

function hostProblem(host: SetupHost, command: readonly string[]): string | undefined {
  try {
    return hostSettings(host, command).isCurrent
      ? undefined
      : `${host.name} doesn't have Foundry the way setup adds it. Run the setup command Kingdom shows.`;
  } catch (error) {
    return `${host.name}: ${(error as Error).message}`;
  }
}

/** Every linked folder's Chorus, asked now; whether all of them work. */
async function sayChoruses(): Promise<boolean> {
  info('Asking the Chorus of each linked folder. This can take a few minutes.');
  const foundry = new FoundryClient({ endpoint: readAcpLaunch(acpLaunchPath()).endpoint });
  let linked: ProjectChorusHealth[];
  try {
    linked = (await foundry.chorusHostsHealth()).projects.filter(({ enabled }) => enabled);
  } catch (error) {
    // why: the daemon refuses with 503 and the reason, in words for a person, when Kingdom is lost
    const isKingdomLost = error instanceof FoundryHttpError && error.status === 503;
    warn(isKingdomLost ? `${error.message}.` : "Foundry didn't say how its folders' Choruses are.");
    return false;
  }
  if (!linked.length) {
    warn('No folder is linked to a Chorus. Run the setup command Kingdom shows.');
    return false;
  }
  return linked
    .map((project) => {
      const problem = chorusProblem(project);
      return say(problem && `${project.label}: ${problem}`, project.host?.summary ?? project.label);
    })
    .every(Boolean);
}

/**
 * Says what of setup works on this Mac and what doesn't, for a person to read or to send to whoever
 * helps them: no keys and no messages, and of the daemon's log only the error that ended it.
 */
export async function runDoctor(): Promise<number> {
  process.env.PATH = withoutBunxFolders(process.env.PATH);
  const macOS = (await $`sw_vers -productVersion`.quiet().nothrow().text()).trim();
  const installed = globalPackage();
  info(
    `foundry-acp ${packageJson.version}, installed ${installed.version ?? 'nowhere'}, bun ${Bun.version}, macOS ${macOS}`,
  );
  const packageDir = resolve(import.meta.dir, '..');
  const command = editorCommand(checkoutRoot(packageDir) ? packageDir : installed.directory);
  const hosts = hostsHere();
  const works = [
    say(await claudeProblem(), 'Claude Code is signed in'),
    ...hosts.map((host) => say(hostProblem(host, command), `${host.name} has Foundry`)),
  ];
  if (!hosts.length && existsSync(command.at(-1)!))
    info(`Your editor starts Foundry with this command: ${command.join(' ')}`);
  works.push(say(await daemonProblem(), 'Foundry is running') && (await sayChoruses()));
  return works.every(Boolean) ? 0 : 1;
}
