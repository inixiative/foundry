#!/usr/bin/env bun
/**
 * @atlas
 * @kind entrypoint
 * @partOf feature:acp
 */
/**
 * `foundry-acp`: Foundry as an ACP agent over stdio. A host (Paseo, T3 Code, Zed) spawns it per
 * connection; it reaches the local daemon through the ACP launch file and starts the daemon when
 * it is down. stdout carries only ACP; diagnostics go to stderr.
 *
 * `--permission-mode <mode>`: the mode every session this host opens starts in, for a host whose
 * own permission setting never reaches the agent. A mode the host sets on a session wins.
 *
 * `foundry-acp setup` installs Foundry and points hosts at it; `foundry-acp doctor` says what of that
 * works on this Mac.
 */
import { existsSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { activeAcpCliPath, installedConfigDirectory } from '@inixiative/foundry/client';
import packageJson from '../package.json' with { type: 'json' };
import { createFoundryAgent } from './agent';

const COMMANDS = new Map<string, (args: string[]) => Promise<number>>([
  ['setup', async (args) => (await import('./setup')).runSetup(args)],
  ['doctor', async () => (await import('./doctor')).runDoctor()],
]);

const [command, ...rest] = process.argv.slice(2);

/** True when this package runs inside a Foundry git checkout (dev mode). */
const isCheckout = (packageDir: string) => {
  const root = resolve(packageDir, '..', '..');
  return (
    existsSync(join(root, 'scripts', 'daemon', 'supervisor.ts')) && existsSync(join(root, '.git'))
  );
};

/**
 * External npm installs auto-update under `<config>/releases/<stable>`. Delegate ACP sessions and
 * `doctor` to the active release's CLI so editors automatically run updated versions without
 * editing their host settings (`setup` always runs from the invoked binary).
 */
async function delegateToActiveRelease(): Promise<number | undefined> {
  if (command === 'setup' || process.env.FOUNDRY_ACP_DELEGATED === '1') return undefined;
  const packageDir = resolve(import.meta.dir, '..');
  if (!process.env.FOUNDRY_ACP_CONFIG_DIR && isCheckout(packageDir)) return undefined;
  const configDir = process.env.FOUNDRY_ACP_CONFIG_DIR || installedConfigDirectory();
  const target = await activeAcpCliPath(configDir);
  if (!target) return undefined;
  try {
    if (realpathSync(target) === realpathSync(import.meta.filename)) return undefined;
  } catch {
    return undefined;
  }
  const child = Bun.spawn([process.execPath, target, ...process.argv.slice(2)], {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
    env: { ...process.env, FOUNDRY_ACP_DELEGATED: '1' },
  });
  const signals: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const forward = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch {}
  };
  for (const signal of signals) process.on(signal, forward);
  try {
    const code = await child.exited;
    return child.signalCode ? 1 : code;
  } finally {
    for (const signal of signals) process.off(signal, forward);
  }
}

const delegatedCode = await delegateToActiveRelease();
if (delegatedCode !== undefined) process.exit(delegatedCode);

const run = command ? COMMANDS.get(command) : undefined;
if (run) {
  try {
    process.exit(await run(rest));
  } catch (error) {
    process.stderr.write(`foundry-acp ${command}: ${(error as Error).message}\n`);
    process.exit(1);
  }
}

const disconnected = Promise.withResolvers<void>();
let agent: ReturnType<typeof createFoundryAgent>;
try {
  const { values } = parseArgs({
    options: { 'permission-mode': { type: 'string' } },
    strict: true,
    allowPositionals: false,
  });
  agent = createFoundryAgent({
    version: packageJson.version,
    permissionMode: values['permission-mode'],
    onDisconnected: disconnected.resolve,
  });
} catch (error) {
  process.stderr.write(`foundry-acp: ${(error as Error).message}\n`);
  process.exit(2);
}

const connection = agent.connect(
  ndJsonStream(
    Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
    Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
  ),
);
await connection.closed;
// A daemon that doesn't answer doesn't keep this process.
await Promise.race([disconnected.promise, Bun.sleep(2_000)]);
process.exit(0);
