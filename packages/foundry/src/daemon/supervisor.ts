#!/usr/bin/env bun
/**
 * @atlas
 * @kind entrypoint
 * @partOf feature:daemon
 */
/**
 * Unified daemon supervisor for both git checkouts and global `foundry-acp setup` npm installs.
 *
 * Stages an update before launching, boots a release (candidate on trial, else stable), serves the
 * status page on the viewer's port until the viewer binds it, holds repeated identical failures
 * instead of crash-looping, and watches for future updates while running.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  BOOTED_AFTER_MS,
  bootErrorLine,
  clearHold,
  holdAfterBoots,
  readBoots,
  readHold,
  recordBootOutcome,
  settingsHash,
  writeHold,
} from './boot-record';
import { waitWhileHeld } from './hold';
import { recordBooted, restoreAfterFailedBoot } from './last-good';
import { DAEMON_LOG_DIR } from './plist';
import { publishPortHolder } from './port-handoff';
import { gitReleaseSource, npmReleaseSource, type ReleaseSource } from './release-source';
import { ensureServices } from './services';
import type { DaemonLiveStatus, DaemonPhase } from './status';
import { type StatusServer, startStatusServer } from './status-server';
import {
  MAX_INTERRUPTED_BOOTS,
  RESTART_EXIT_CODE,
  type Release,
  recordBoot,
  rejectCandidate,
  selectRelease,
  stageUpdate,
} from './update';
import { startUpdateWatcher as fallbackWatcher } from './watch';

export interface SupervisorOptions {
  /** Working directory whose `.foundry/` holds settings and releases (default: `process.cwd()`). */
  workingDirectory?: string;
  /** Override release source (default: git when `workingDirectory` is a Foundry checkout, else npm). */
  source?: ReleaseSource;
  port?: number;
}

const short = (id?: string) => (id && id.length > 12 ? id.slice(0, 8) : id);

/** Detects whether `workingDirectory` is a Foundry git checkout vs an installed Foundry home. */
export const detectReleaseSource = (workingDirectory: string): ReleaseSource =>
  existsSync(join(workingDirectory, '.git')) &&
  existsSync(join(workingDirectory, 'packages', 'foundry', 'src', 'start.ts'))
    ? gitReleaseSource(workingDirectory)
    : npmReleaseSource();

export async function runSupervisor(options: SupervisorOptions = {}): Promise<void> {
  const workingDirectory = resolve(options.workingDirectory ?? process.cwd());
  const configDir = join(workingDirectory, '.foundry');
  const port = options.port ?? Number.parseInt(process.env.VIEWER_PORT ?? '4500', 10);
  const source = options.source ?? detectReleaseSource(workingDirectory);

  const log = (message: string) => console.log(`[${new Date().toISOString()}] daemon: ${message}`);

  const readSettings = async () => {
    try {
      return await Bun.file(join(configDir, 'settings.json')).json();
    } catch {
      return undefined;
    }
  };

  // -- The status page, on the viewer's port until the viewer binds it --
  const logDir = process.env.FOUNDRY_DAEMON === '1' ? DAEMON_LOG_DIR : undefined;
  let live: DaemonLiveStatus = {
    servedBy: 'supervisor',
    bootId: randomUUID(),
    phase: 'checking-for-update',
    phaseSince: Date.now(),
    ...(logDir ? { logDir } : {}),
  };
  const enter = (phase: DaemonPhase, release?: Release) => {
    live = {
      ...live,
      phase,
      phaseSince: Date.now(),
      ...(release ? { release: { sha: release.sha, trial: release.trial } } : {}),
    };
  };
  let pressStart: () => void = () => {};
  const started = new Promise<void>((resolveStart) => {
    pressStart = resolveStart;
  });
  const serveStatusPage = (): StatusServer | undefined => {
    try {
      return startStatusServer({ port, configDir, live: () => live, requestStart: pressStart });
    } catch (error) {
      log(`status page not served on port ${port} — ${String(error)}`);
      return undefined;
    }
  };
  let statusServer = serveStatusPage();

  const settings = await readSettings();
  const checkSeconds = Number(settings?.daemon?.updateCheckSeconds ?? 300);
  const spinDownSeconds = Number(settings?.daemon?.drainTimeoutSeconds);
  // Generous: a boot took 19 minutes at load 90–200 (2026-11-04).
  const bootTimeoutSeconds = Number(settings?.daemon?.bootTimeoutSeconds ?? 3600);
  const updateChecks = Number.isSafeInteger(checkSeconds) && checkSeconds >= 30;

  // -- A hold: boot nothing until there is a reason to --
  const hold = readHold(configDir);
  if (hold) {
    enter('held');
    while (!statusServer) {
      await Bun.sleep(10_000);
      statusServer = serveStatusPage();
    }
    log(
      hold.reason === 'stopped'
        ? `stopped by the owner; the status page on port ${port} starts it`
        : `held: ${short(hold.sha)} failed to boot ${hold.failures} times with the same error (${hold.error}); waiting for Start, changed settings, a new release or the retry`,
    );
    const released = await waitWhileHeld({
      configDir,
      hold,
      started,
      ...(updateChecks ? { stageUpdate: () => stageUpdate(source, configDir) } : {}),
      updateCheckMs: checkSeconds * 1000,
    });
    clearHold(configDir);
    log(`hold released (${released}); booting`);
  }

  enter('checking-for-update');
  const update = await stageUpdate(source, configDir);
  if (update.action === 'staged')
    log(`staged ${source.label} ${short(update.target)} as the candidate`);
  if (update.action === 'reported')
    log(`${source.label} is at ${short(update.target)} (autoUpdate is not "apply")`);
  if (update.action === 'skipped') log(`not staging ${short(update.target)}: ${update.detail}`);
  if (update.action === 'failed') log(`update skipped — ${update.detail}`);

  enter('starting-services');
  const services = await ensureServices(workingDirectory);
  if (services.started.length) log(`services up: ${services.started.join(', ')}`);
  if (services.detail) log(`services not started — ${services.detail}`);

  const release = await selectRelease(source, configDir);
  if (release.interruptedBoots)
    log(
      `candidate ${short(release.sha)}'s last boot was cut off before it finished; trying again (${release.interruptedBoots + 1} of ${MAX_INTERRUPTED_BOOTS})`,
    );
  enter('booting', release);

  const startPath = source.entryPath(release.dir, 'start');
  const releaseWatcher = source.entryPath(release.dir, 'watch');
  const loadReleaseWatcher = async (): Promise<typeof fallbackWatcher> => {
    if (!(await Bun.file(releaseWatcher).exists())) return fallbackWatcher;
    try {
      const loaded = (await import(releaseWatcher)) as {
        startUpdateWatcher?: typeof fallbackWatcher;
      };
      return loaded.startUpdateWatcher ?? fallbackWatcher;
    } catch (error) {
      log(`release watcher did not load, using the supervisor's — ${String(error)}`);
      return fallbackWatcher;
    }
  };
  const startUpdateWatcher = await loadReleaseWatcher();
  if (updateChecks)
    startUpdateWatcher({
      source,
      ...(source.kind === 'git' ? { repoRoot: workingDirectory } : {}),
      configDir,
      intervalMs: checkSeconds * 1000,
      ...(Number.isSafeInteger(spinDownSeconds) && spinDownSeconds >= 0
        ? { drainTimeoutMs: spinDownSeconds * 1000 }
        : {}),
      log,
    });
  log(`starting ${release.trial ? 'candidate' : 'stable'} ${short(release.sha)} on port ${port}`);

  if (statusServer) {
    const stopStatusServer = statusServer.stop;
    const viewerServer = Bun.file(join(dirname(startPath), 'viewer', 'server.ts'));
    if ((await viewerServer.exists()) && (await viewerServer.text()).includes('releaseHeldPort('))
      publishPortHolder(stopStatusServer);
    else await stopStatusServer();
  }
  process.env.FOUNDRY_RELEASE = release.sha;
  process.env.FOUNDRY_RELEASE_TRIAL = release.trial ? '1' : '0';
  if (logDir) process.env.FOUNDRY_LOG_DIR = logDir;

  const bootStartedAt = Date.now();
  let recorded = false;
  let lastErrorLine: string | undefined;
  const consoleError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    if (!recorded) {
      const line = args
        .map(String)
        .join(' ')
        .split('\n')
        .map((l) => l.trim())
        .find(Boolean);
      if (line) lastErrorLine = line;
    }
    consoleError(...args);
  };
  const recordFailedBoot = (outcome: 'failed' | 'timed-out', error?: string) => {
    if (recorded) return;
    recorded = true;
    recordBootOutcome(configDir, {
      sha: release.sha,
      trial: release.trial,
      startedAt: bootStartedAt,
      endedAt: Date.now(),
      outcome,
      ...(error !== undefined ? { error } : {}),
    });
    const next = holdAfterBoots(readBoots(configDir), settingsHash(configDir));
    if (!next) return;
    writeHold(configDir, next);
    log(`${short(release.sha)} failed to boot again the same way; the next launch holds`);
  };
  process.on('exit', (code) => {
    if (code === 0 || code === RESTART_EXIT_CODE) return;
    const ranFor = Math.round((Date.now() - bootStartedAt) / 1000);
    recordFailedBoot(
      'failed',
      lastErrorLine ?? `exited with code ${code} ${ranFor}s after the boot started; see the logs`,
    );
  });

  let bootSettled = false;
  const bootDeadline =
    Number.isSafeInteger(bootTimeoutSeconds) && bootTimeoutSeconds > 0
      ? setTimeout(async () => {
          if (bootSettled) return;
          bootSettled = true;
          if (release.trial) await rejectCandidate(configDir, release.sha);
          recordFailedBoot('timed-out');
          log(
            `${release.trial ? 'candidate' : 'stable'} ${short(release.sha)} was still booting after ${bootTimeoutSeconds}s; ${release.trial ? 'marked failed, relaunching on stable' : 'relaunching'}`,
          );
          process.exit(1);
        }, bootTimeoutSeconds * 1000)
      : undefined;
  try {
    await import(startPath);
  } catch (error) {
    clearTimeout(bootDeadline);
    if (release.trial) {
      await rejectCandidate(configDir, release.sha);
      log(`candidate ${short(release.sha)} failed to boot; relaunching on stable`);
    } else {
      const rejected = await restoreAfterFailedBoot(configDir);
      if (rejected)
        log(
          `boot failed on changed settings; set them aside at ${rejected} and restored the last settings that booted`,
        );
    }
    if (!bootSettled) recordFailedBoot('failed', bootErrorLine(error));
    throw error;
  }
  clearTimeout(bootDeadline);
  if (bootSettled) await new Promise(() => {});
  bootSettled = true;
  await recordBoot(configDir, release);
  if (release.trial) log(`candidate ${short(release.sha)} booted; it is now stable`);
  await recordBooted(configDir);
  setTimeout(() => {
    if (recorded) return;
    recorded = true;
    recordBootOutcome(configDir, {
      sha: release.sha,
      trial: release.trial,
      startedAt: bootStartedAt,
      endedAt: Date.now(),
      outcome: 'booted',
    });
  }, BOOTED_AFTER_MS).unref();
}

if (import.meta.main || process.env.INIXIATIVE_DAEMON_SERVICE === 'foundry') {
  await runSupervisor();
}
