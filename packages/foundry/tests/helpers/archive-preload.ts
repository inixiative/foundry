import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import './isolate-archive';

// Isolate every Foundry test from the developer's live `~/.inixiative/daemon` config and triggers.
if (!process.env.INIXIATIVE_DAEMON_HOME) {
  process.env.INIXIATIVE_DAEMON_HOME = mkdtempSync(join(tmpdir(), 'foundry-test-daemon-'));
}

// Scenario tests make their scratch directories under `.foundry/qa` (gitignored); it exists before
// any of them runs, so a single test file passes alone as it does in the full suite.
mkdirSync(resolve('.foundry/qa'), { recursive: true });
