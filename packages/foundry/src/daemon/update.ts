/**
 * @atlas
 * @kind service
 * @partOf feature:daemon
 */
/**
 * Auto-update with two copies of the code. The daemon never runs the working
 * checkout: it runs a release materialized under `<config>/releases/<id>` (a git
 * commit for checkouts, or an npm version for global `foundry-acp setup` installs).
 * An update builds the latest upstream release as the candidate; the next boot runs
 * it on trial, and a boot that completes makes it stable. A candidate that fails to
 * boot (throws, or runs past the supervisor's boot deadline) is marked failed and the
 * relaunch runs stable. Only stable, previous, and any staged candidate are kept.
 */
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { compareSemver, isSemver, writeFileAtomic } from '@inixiative/daemon';
import { assertSafeReleaseId, type ReleaseSource } from './release-source';
import {
  type ReleaseState,
  readAutoUpdate,
  readState,
  releasesRoot,
  statePath,
} from './release-state';

/** Distinct from a crash so the logs can tell the two apart. */
export const RESTART_EXIT_CODE = 75;

export interface Release {
  sha: string;
  dir: string;
  trial: boolean;
  /** Set on a trial whose earlier boots were cut off: how many were. */
  interruptedBoots?: number;
}

export interface UpdateResult {
  action: 'none' | 'reported' | 'staged' | 'skipped' | 'failed';
  target?: string;
  detail?: string;
}

const READY_MARKER = '.release-ready';
const KEEP_FAILED = 20;
/** A third boot in a row that dies without a verdict marks the candidate failed. */
export const MAX_INTERRUPTED_BOOTS = 3;

export const releaseDir = (configDir: string, id: string) =>
  join(releasesRoot(configDir), assertSafeReleaseId(id));

const writeState = async (configDir: string, state: ReleaseState) => {
  await writeFileAtomic(statePath(configDir), `${JSON.stringify(state, null, 2)}\n`);
};

const prune = async (configDir: string, state: ReleaseState) => {
  const keep = new Set([state.stable, state.previous, state.candidate].filter(Boolean));
  let entries: string[];
  try {
    entries = await readdir(releasesRoot(configDir));
  } catch {
    return;
  }
  for (const entry of entries)
    if (
      entry !== 'state.json' &&
      entry !== 'boots.jsonl' &&
      entry !== 'hold.json' &&
      !(entry.startsWith('state.json.') && entry.endsWith('.tmp')) &&
      !keep.has(entry)
    )
      await rm(join(releasesRoot(configDir), entry), { recursive: true, force: true });
};

/** Materializes a release; a build that fails leaves no release behind. */
export const buildRelease = async (
  source: ReleaseSource,
  configDir: string,
  id: string,
): Promise<string> => {
  const dir = releaseDir(configDir, id);
  if (await Bun.file(join(dir, READY_MARKER)).exists()) return dir;
  const staging = `${dir}.building`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    await source.materialize(id, staging);
    await Bun.write(join(staging, READY_MARKER), id);
    await rm(dir, { recursive: true, force: true });
    await rename(staging, dir);
    return dir;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
};

/** Marks a candidate failed and drops it, so the next boot runs stable. */
export const rejectCandidate = async (configDir: string, id: string): Promise<void> => {
  const state = await readState(configDir);
  state.failed = [...state.failed.filter((failed) => failed !== id), id].slice(-KEEP_FAILED);
  if (state.candidate === id) state.candidate = undefined;
  if (state.booting === id) {
    state.booting = undefined;
    state.interruptedBoots = undefined;
  }
  await writeState(configDir, state);
  await prune(configDir, state);
};

/**
 * Builds the latest upstream release as the candidate when it is new, has not failed
 * before, and autoUpdate is "apply".
 */
export const stageUpdate = async (
  source: ReleaseSource,
  configDir: string,
): Promise<UpdateResult> => {
  const mode = await readAutoUpdate(configDir);
  if (mode === 'off') return { action: 'none' };
  let target: string;
  try {
    target = await source.latestId();
  } catch (error) {
    return { action: 'failed', detail: (error as Error).message || String(error) };
  }
  const state = await readState(configDir);
  const current = state.stable ?? (await source.currentId().catch(() => undefined));
  if (target === current || target === state.candidate) return { action: 'none', target };
  // Never silently downgrade past the current stable or staged candidate release (an explicit
  // downgrade requires a newer patch version or `foundry-acp setup --reinstall`).
  const highestActive =
    state.candidate &&
    isSemver(state.candidate) &&
    (!current || (isSemver(current) && compareSemver(state.candidate, current) > 0))
      ? state.candidate
      : current;
  if (
    source.kind === 'npm' &&
    highestActive &&
    isSemver(target) &&
    isSemver(highestActive) &&
    compareSemver(target, highestActive) <= 0
  ) {
    return {
      action: 'none',
      target,
      detail: `installed ${highestActive} is at or ahead of ${target}`,
    };
  }
  if (state.failed.includes(target))
    return { action: 'skipped', target, detail: 'it failed to boot before' };
  if (mode !== 'apply') return { action: 'reported', target };
  try {
    await buildRelease(source, configDir, target);
  } catch (error) {
    return { action: 'failed', target, detail: `build failed: ${String(error)}` };
  }
  const latest = await readState(configDir);
  latest.candidate = target;
  await writeState(configDir, latest);
  await prune(configDir, latest);
  return { action: 'staged', target };
};

/**
 * The release to boot: the candidate on trial, else stable. A candidate whose
 * previous boot was cut off is tried again, up to MAX_INTERRUPTED_BOOTS cut-off
 * boots in a row, then rejected. The first run seeds stable from the current install.
 */
export const selectRelease = async (source: ReleaseSource, configDir: string): Promise<Release> => {
  let state = await readState(configDir);
  const interrupted =
    state.candidate && state.booting === state.candidate ? (state.interruptedBoots ?? 0) + 1 : 0;
  if (state.candidate && interrupted >= MAX_INTERRUPTED_BOOTS) {
    await rejectCandidate(configDir, state.candidate);
    state = await readState(configDir);
  }
  if (state.candidate) {
    state.booting = state.candidate;
    state.interruptedBoots = interrupted || undefined;
    await writeState(configDir, state);
    return {
      sha: state.candidate,
      dir: releaseDir(configDir, state.candidate),
      trial: true,
      ...(interrupted ? { interruptedBoots: interrupted } : {}),
    };
  }
  const stable = state.stable ?? (await source.currentId());
  const readyDir = releaseDir(configDir, stable);
  const ready = await Bun.file(join(readyDir, READY_MARKER)).exists();
  const fallback = source.installedFallback;
  const fallbackIsNewer =
    fallback !== undefined &&
    source.kind === 'npm' &&
    stable !== fallback.id &&
    (() => {
      try {
        return Bun.semver.order(fallback.id, stable) > 0;
      } catch {
        return false;
      }
    })();
  if (fallback && (!ready || fallbackIsNewer)) {
    // why: never block an npm install's stable boot on a network download, and let global upgrades
    // (`setup --reinstall` / `bun add -g`) advance opt-out or offline installs cleanly
    if (state.stable !== fallback.id || state.booting) {
      state.stable = fallback.id;
      state.booting = undefined;
      state.interruptedBoots = undefined;
      await writeState(configDir, state);
    }
    return { sha: fallback.id, dir: fallback.dir, trial: false };
  }
  const dir = await buildRelease(source, configDir, stable);
  if (state.stable !== stable || state.booting) {
    state.stable = stable;
    state.booting = undefined;
    state.interruptedBoots = undefined;
    await writeState(configDir, state);
  }
  return { sha: stable, dir, trial: false };
};

/** A completed boot: a trial candidate becomes stable and the old stable is kept as previous. */
export const recordBoot = async (configDir: string, release: Release): Promise<void> => {
  if (!release.trial) return;
  const state = await readState(configDir);
  if (state.candidate !== release.sha) return;
  state.previous = state.stable;
  state.stable = release.sha;
  state.candidate = undefined;
  state.booting = undefined;
  state.interruptedBoots = undefined;
  await writeState(configDir, state);
  await prune(configDir, state);
};
