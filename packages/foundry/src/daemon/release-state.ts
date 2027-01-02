/**
 * @atlas
 * @kind service
 * @partOf feature:daemon
 */
/**
 * The daemon's release state as files under `<config>/releases`: which release is stable, which is a
 * candidate on trial, which failed. Written by the supervisor's update machinery
 * (`scripts/daemon/update.ts`); read there, by the update watcher and by the status page.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { daemonConfigPath, effectiveServiceSettings, fetchDaemonConfig } from '@inixiative/daemon';

export type AutoUpdate = 'off' | 'check' | 'apply';

/** High-trust default (R-2027-01-01-02): Foundry auto-updates unless a user explicitly opts out. */
export const DEFAULT_AUTO_UPDATE: AutoUpdate = 'apply';

export interface ReleaseState {
  stable?: string;
  previous?: string;
  candidate?: string;
  /** Set while a candidate boots; still set on the next launch means that boot was cut off. */
  booting?: string;
  /** Boots of `booting` cut off before a verdict, so far. */
  interruptedBoots?: number;
  failed: string[];
}

export const releasesRoot = (configDir: string) => join(configDir, 'releases');
export const statePath = (configDir: string) => join(releasesRoot(configDir), 'state.json');

export const readAutoUpdate = async (configDir: string): Promise<AutoUpdate> => {
  // Unified `~/.inixiative/daemon/config.json` is authoritative whenever present (governed by
  // `npx @inixiative/daemon` CLI and KCP `daemon.configure`); malformed config fails closed.
  if (existsSync(daemonConfigPath())) {
    try {
      const daemonConfig = await fetchDaemonConfig();
      return effectiveServiceSettings(daemonConfig, 'foundry').autoUpdate;
    } catch (error) {
      console.error(
        `[foundry-daemon] malformed daemon config.json, failing closed to autoUpdate=off: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 'off';
    }
  }
  try {
    const value = (await Bun.file(join(configDir, 'settings.json')).json())?.daemon?.autoUpdate;
    if (value === 'off' || value === 'check' || value === 'apply') return value;
  } catch {
    // Missing or unreadable local settings falls through to default.
  }
  return DEFAULT_AUTO_UPDATE;
};

export const readState = async (configDir: string): Promise<ReleaseState> => {
  try {
    return { failed: [], ...(await Bun.file(statePath(configDir)).json()) };
  } catch {
    return { failed: [] };
  }
};
