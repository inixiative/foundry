/**
 * @atlas
 * @kind config
 * @partOf feature:acp
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  acpLaunchPath,
  FoundryClient,
  type ProjectChorusHealth,
  readAcpLaunch,
} from '@inixiative/foundry/client';
import {
  checkReadiness,
  DAEMON_LOG_DIR,
  installedConfigDirectory,
  installedDaemon,
} from '@inixiative/foundry/daemon';
import { $ } from 'bun';
import packageJson from '../package.json' with { type: 'json' };
import { daemonAnswers, globalPackage, heldReason } from './setup';
import { claudeProblem } from './setup-claude';
import { info, ok, warn } from './setup-console';
import { hasFoundry, hostsHere, type SetupHost } from './setup-hosts';
import { withoutBunxFolders } from './setup-path';

/** The last line of the daemon's error log that names an error; the rest of the log is never shown. */
function lastError(): string | undefined {
  const file = join(DAEMON_LOG_DIR, 'foundry.err.log');
  if (!existsSync(file)) return undefined;
  return readFileSync(file, 'utf8')
    .split('\n')
    .findLast((line) => /^\w*error: /i.test(line));
}

/** Why Foundry isn't running here, when it isn't. */
async function daemonProblem(): Promise<string | undefined> {
  if (!installedDaemon()) return "Foundry isn't installed. Run the command Kingdom shows.";
  if (await daemonAnswers(3_000)) return undefined;
  const held = heldReason();
  if (held) return held;
  const configDirectory = installedConfigDirectory();
  const { errors } = configDirectory ? await checkReadiness(configDirectory) : { errors: [] };
  return ["Foundry is installed but isn't answering.", lastError(), ...errors]
    .filter(Boolean)
    .join('\n  ');
}

function editorProblem(host: SetupHost): string | undefined {
  try {
    return hasFoundry(host) ? undefined : `${host.name} doesn't have Foundry.`;
  } catch (error) {
    return `${host.name}: ${(error as Error).message}`;
  }
}

/** Why a linked folder's Wardens don't answer, when they don't. */
function chorusProblem({ label, on, ok, reason, fix, host }: ProjectChorusHealth) {
  if (!on) return `${label}: ${reason}.${fix ? ` ${fix}` : ''}`;
  return ok ? undefined : `${label}: ${host?.reason ?? host?.summary}`;
}

/** Says what works, or its problem; whether it works. */
const say = (problem: string | undefined, working: string): boolean => {
  if (problem) warn(problem);
  else ok(working);
  return !problem;
};

/**
 * Says what of setup works on this Mac and what doesn't, for a person to read or to send to whoever
 * helps them: no keys, owners or messages, and of the log only the last error.
 */
export async function runDoctor(): Promise<number> {
  process.env.PATH = withoutBunxFolders(process.env.PATH);
  const macOS = (await $`sw_vers -productVersion`.quiet().nothrow().text()).trim();
  info(
    `foundry-acp ${packageJson.version}, installed ${globalPackage().version ?? 'nowhere'}, bun ${Bun.version}, macOS ${macOS}`,
  );
  const found = [
    say(await claudeProblem(), 'Claude Code is signed in'),
    ...hostsHere().map((host) => say(editorProblem(host), `${host.name} has Foundry`)),
  ];
  if (!say(await daemonProblem(), 'Foundry is running')) return 1;
  const { endpoint } = readAcpLaunch(acpLaunchPath());
  const { projects } = await new FoundryClient({ endpoint }).chorusHostsHealth();
  if (!projects.length) {
    warn('No folder is linked to a Chorus. Run the command Kingdom shows.');
    return 1;
  }
  for (const project of projects)
    found.push(say(chorusProblem(project), project.host?.summary ?? project.label));
  return found.every(Boolean) ? 0 : 1;
}
