import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigStore, starterConfig } from '../viewer/config';

export { installedConfigDirectory, installedDaemon } from '../client/daemon';
export { checkoutRepositories } from '../git/checkout-repositories';
export { ensureAgentClisOnPath, whichOn } from './agent-clis';
export { readHold } from './boot-record';
export { hasClaudeSubscription } from './claude-subscription';
export { daemonLoaded, installDaemon } from './install';
export { DAEMON_LOG_DIR } from './plist';
export { checkReadiness } from './ready';
export { DEFAULT_AUTO_UPDATE, readAutoUpdate } from './release-state';
export { runSupervisor } from './supervisor';

/** An installed Foundry's home gets the starter settings a first start would write. */
export async function ensureStarterSettings(home: string): Promise<boolean> {
  const directory = join(home, '.foundry');
  if (existsSync(join(directory, 'settings.json'))) return false;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  await new ConfigStore(directory).save(starterConfig('claude-code', 'fable'));
  return true;
}
