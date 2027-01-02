#!/usr/bin/env bun
/**
 * @atlas
 * @kind entrypoint
 * @partOf feature:daemon
 */
import { runSupervisor } from '../../packages/foundry/src/daemon/supervisor';

const repoRoot = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
await runSupervisor({ workingDirectory: repoRoot });
