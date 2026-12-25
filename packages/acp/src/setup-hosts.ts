/**
 * @atlas
 * @kind config
 * @partOf feature:acp
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ask, info, ok, warn } from './setup-console';

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** An editor that keeps its agents in a JSON settings file. */
export interface SetupHost {
  readonly name: string;
  /** Its own folder: there once the editor has run on this machine. */
  readonly home: string;
  readonly file: string;
  /** The keys down to its list of agents, by id. */
  readonly agents: readonly string[];
  /** Foundry's entry in that list, for the command that starts foundry-acp. */
  readonly entry: (command: readonly string[]) => Json;
}

/** The editors setup writes to. Each starts Foundry with an absolute `bun`, since it has a bare PATH. */
export function setupHosts(home = homedir(), environment = process.env): SetupHost[] {
  const t3 = join(environment.T3CODE_HOME ?? join(home, '.t3'), 'userdata');
  const paseo = environment.PASEO_HOME ?? join(home, '.paseo');
  return [
    {
      name: 'T3 Code',
      home: t3,
      file: join(t3, 'settings.json'),
      agents: ['providerInstances'],
      entry: ([commandPath, ...commandArgs]) => ({
        driver: 'acpRegistry',
        displayName: 'Foundry',
        enabled: true,
        config: { source: 'local', commandPath, commandArgs },
      }),
    },
    {
      name: 'Paseo',
      home: paseo,
      file: join(paseo, 'config.json'),
      agents: ['agents', 'providers'],
      entry: (command) => ({ extends: 'acp', label: 'Foundry', command }),
    },
  ];
}

/** The ones that have run on this Mac. */
export const hostsHere = () => setupHosts().filter(({ home }) => existsSync(home));

/** The settings with Foundry set in the list at `keys`, everything else kept; throws on a shape it would overwrite. */
export function withFoundry(settings: unknown, keys: readonly string[], entry: Json): Json {
  if (settings !== undefined && !isRecord(settings))
    throw Error('Its settings are not in the shape this setup knows; add Foundry by hand');
  const [key, ...rest] = keys;
  if (!key) return { ...settings, foundry: entry };
  return { ...settings, [key]: withFoundry(settings?.[key], rest, entry) };
}

const read = (file: string): unknown => {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw Error(`${file} is not valid JSON; add Foundry by hand`);
  }
};

/** Whether an editor's settings list Foundry. */
export const hasFoundry = (host: SetupHost): boolean => {
  const agents = host.agents.reduce<unknown>(
    (settings, key) => (isRecord(settings) ? settings[key] : undefined),
    read(host.file),
  );
  return isRecord(agents) && 'foundry' in agents;
};

/** Adds Foundry to one editor's settings, keeping a copy of the old file; says whether it has Foundry now. */
export async function addToHost(
  host: SetupHost,
  command: readonly string[],
  yes: boolean,
): Promise<boolean> {
  const settings = read(host.file);
  const next = withFoundry(settings, host.agents, host.entry(command));
  if (Bun.deepEquals(settings, next)) {
    ok(`${host.name} already has Foundry`);
    return true;
  }
  if (!(await ask(`Add Foundry to ${host.name} (${host.file})?`, yes))) return false;
  const copy = `${host.file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  if (settings !== undefined) copyFileSync(host.file, copy);
  mkdirSync(dirname(host.file), { recursive: true });
  writeFileSync(host.file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  ok(
    `added Foundry to ${host.name}${settings === undefined ? '' : ` (previous settings: ${copy})`}`,
  );
  return true;
}

/** Adds Foundry to every editor found here, and says how to add it to another; the names it was added to. */
export async function addToHosts(command: readonly string[], yes: boolean): Promise<string[]> {
  const added: string[] = [];
  for (const host of hostsHere())
    try {
      if (await addToHost(host, command, yes)) added.push(host.name);
    } catch (error) {
      warn(`${host.name}: ${(error as Error).message}`);
    }
  const [bun, ...args] = command;
  const zed = { agent_servers: { Foundry: { type: 'custom', command: bun, args, env: {} } } };
  console.log(`\nAny other editor that runs ACP agents starts Foundry with this command:`);
  info(command.join(' '));
  info(`Zed, in its settings: ${JSON.stringify(zed)}`);
  return added;
}
