/**
 * @atlas
 * @kind service
 * @partOf feature:daemon
 */
/**
 * Periodic update check for a running daemon (git checkout or global npm install).
 *
 * Stages a candidate while running and offers it to the daemon, which spins down (pause + resume)
 * and exits with `RESTART_EXIT_CODE` so launchd relaunches onto the candidate.
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { restartRequestPath, updateRequestPath } from '@inixiative/daemon';
import { gitReleaseSource, type ReleaseSource } from './release-source';
import { readState } from './release-state';
import { type DaemonRuntimeHook, daemonRuntime } from './runtime-hook';
import { RESTART_EXIT_CODE, stageUpdate, type UpdateResult } from './update';

export interface WatchOptions {
  /** Release source to check; if omitted, `repoRoot` selects a git source. */
  source?: ReleaseSource;
  /** Checkout path when called by an older supervisor without `source`. */
  repoRoot?: string;
  configDir: string;
  intervalMs: number;
  /** Custom update stager (defaults to `stageUpdate(source, configDir)`). */
  stageUpdate?: () => Promise<UpdateResult>;
  /** The booted daemon's hook (default: the one it published in this process). */
  runtime?: () => DaemonRuntimeHook | undefined;
  /** Backstop: restart anyway after running turns have had this long (default 60 minutes). */
  drainTimeoutMs?: number;
  /** How often to look again while draining a daemon that can't spin down. */
  drainPollMs?: number;
  /** How often to look for the booted daemon to hand it the restart (default a second). */
  attachPollMs?: number;
  /** Told how long the runtime expects to be gone, so presence reads "restarting" rather than "offline". */
  closeForUpdate?: (expectedBackWithinMs: number) => Promise<void> | void;
  exit?: (code: number) => void;
  log?: (message: string) => void;
}

/** The candidate is built before the restart, so this covers launchd's ThrottleInterval and the boot. */
const EXPECTED_BACK_WITHIN_MS = 60_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 60 * 60_000;

const labelId = (id: string) => (id.length > 12 ? id.slice(0, 8) : id);

/** Resolves when no turn is live, or `false` once the timeout passes first. */
export const drain = async (
  liveTurns: (() => number | undefined) | undefined,
  timeoutMs: number,
  pollMs: number,
  log: (message: string) => void,
): Promise<boolean> => {
  const started = Date.now();
  let said = -1;
  for (;;) {
    const live = liveTurns?.() ?? 0;
    if (live === 0) return true;
    if (Date.now() - started >= timeoutMs) return false;
    if (live !== said) log(`waiting for ${live} running turn(s) to finish before restarting`);
    said = live;
    await Bun.sleep(pollMs);
  }
};

export const startUpdateWatcher = (options: WatchOptions): (() => void) => {
  const log = options.log ?? (() => {});
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const runtime = options.runtime ?? daemonRuntime;
  const timeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const source =
    options.source ?? (options.repoRoot ? gitReleaseSource(options.repoRoot) : undefined);
  const runStage =
    options.stageUpdate ??
    (source
      ? () => stageUpdate(source, options.configDir)
      : async (): Promise<UpdateResult> => ({ action: 'none' }));
  const upstreamLabel = source?.label ?? 'upstream';

  let checking = false;
  let offered: string | undefined;
  let restarting = false;
  let toldBooting = false;

  const restart = async (candidate?: string) => {
    if (restarting) return;
    restarting = true;
    log(candidate ? `restarting onto candidate ${labelId(candidate)}` : 'restarting');
    try {
      await options.closeForUpdate?.(EXPECTED_BACK_WITHIN_MS);
    } catch (error) {
      log(`close-for-update failed, restarting anyway — ${String(error)}`);
    }
    exit(RESTART_EXIT_CODE);
  };

  const tick = async () => {
    if (checking || restarting) return;
    const hook = runtime();
    if (!hook) {
      if (!toldBooting) log('the daemon is still booting; update checks wait until it is up');
      toldBooting = true;
      return;
    }
    checking = true;
    try {
      const result = await runStage();
      if (result.action === 'failed') log(`update skipped — ${result.detail}`);
      if (result.action === 'staged')
        log(
          `staged ${upstreamLabel} ${result.target ? labelId(result.target) : ''} as the candidate`,
        );
      const { candidate, booting } = await readState(options.configDir);
      // The candidate this process is booting (its boot not yet recorded) is not one to restart onto.
      if (!candidate || candidate === booting) return;

      if (hook.offerUpdate) {
        // Offered once per candidate: the daemon spins down, or keeps it postponed ("Not now").
        if (offered === candidate) return;
        log(`offering ${labelId(candidate)} to the daemon: it pauses running turns and restarts`);
        hook.offerUpdate({ candidate, timeoutMs, restart: () => void restart(candidate) });
        offered = candidate;
        return;
      }
      const drained = await drain(
        () => hook.liveTurns(),
        timeoutMs,
        options.drainPollMs ?? 5_000,
        log,
      );
      if (!drained)
        log(
          'turns still running after the drain timeout; restarting anyway (each is settled from its native record on boot)',
        );
      await restart(candidate);
    } catch (error) {
      log(`update check failed — ${String(error)}`);
    } finally {
      checking = false;
    }
  };

  // The restart is handed over as soon as the daemon is up, not on the next update check.
  const attach = () => {
    const hook = runtime();
    if (!hook) return false;
    hook.acceptSupervisorRestart?.(() => void restart());
    return true;
  };
  const attachTimer = attach()
    ? undefined
    : setInterval(() => {
        if (attach()) clearInterval(attachTimer);
      }, options.attachPollMs ?? 1_000);
  attachTimer?.unref?.();

  const timer = setInterval(tick, options.intervalMs);
  timer.unref?.();

  // Also honor on-demand `daemon update foundry` / `daemon restart foundry` and KCP `daemon.update`.
  // Wait until the daemon runtime hook is attached so trigger files never interrupt a trial boot.
  const triggerTimer = setInterval(() => {
    if (restarting) return;
    const hook = runtime();
    if (!hook) return;
    const restartFile = restartRequestPath('foundry', 'main');
    if (existsSync(restartFile)) {
      void rm(restartFile, { force: true }).catch(() => {});
      if (hook.offerUpdate) {
        hook.offerUpdate({ candidate: 'requested', timeoutMs, restart: () => void restart() });
      } else {
        void restart();
      }
      return;
    }
    const updateFile = updateRequestPath('foundry', 'main');
    if (existsSync(updateFile)) {
      void rm(updateFile, { force: true }).catch(() => {});
      void tick();
    }
  }, 2_000);
  triggerTimer.unref?.();

  return () => {
    clearInterval(timer);
    clearInterval(triggerTimer);
    if (attachTimer) clearInterval(attachTimer);
  };
};
