import { afterEach, describe, expect, test } from 'bun:test';
import type { ClaudeCodeSessionConfig } from '@inixiative/agent-session';
import { type Signal, SignalBus } from '@inixiative/foundry-core';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ClaudeCodeSessionAdapter,
  CodexSessionAdapter,
  type ExternalSessionStore,
  FileExternalSessionStore,
  InMemoryExternalSessionStore,
} from '../src/providers/session-adapter';
import { appServerTransport } from './helpers/subscription-transport';

// The structural subprocess type the `spawn` override returns — derived from the
// package's config rather than importing an internal symbol (mirrors bench).
type PipedSubprocess = ReturnType<NonNullable<ClaudeCodeSessionConfig['spawn']>>;

// ---------------------------------------------------------------------------
// Shared fake subprocess — same wire format as claude-code-session tests
// ---------------------------------------------------------------------------

function makeFakeProc(opts?: { sessionId?: string; compact?: boolean; fails?: boolean }): {
  proc: PipedSubprocess;
  stdinLines: string[];
} {
  const sessionId = opts?.sessionId ?? 'native-session-1';
  const stdinLines: string[] = [];
  let initialized = false;

  let stdoutCtrl: ReadableStreamDefaultController<Uint8Array>;
  const stdout = new ReadableStream<Uint8Array>({
    start(c) {
      stdoutCtrl = c;
    },
  });
  const stderr = new ReadableStream<Uint8Array>({ start() {} });

  let exitResolve: (code: number) => void;
  const exited = new Promise<number>((r) => {
    exitResolve = r;
  });

  const emit = (j: Record<string, unknown>) =>
    stdoutCtrl.enqueue(new TextEncoder().encode(JSON.stringify(j) + '\n'));

  const proc: PipedSubprocess = {
    stdin: {
      write(data: string) {
        for (const line of data.split('\n')) {
          if (!line.trim()) continue;
          stdinLines.push(line);
          const message = JSON.parse(line) as { type?: string; request_id?: string };
          if (message.type === 'control_request') {
            queueMicrotask(() =>
              emit({
                type: 'control_response',
                response: { subtype: 'success', request_id: message.request_id, response: {} },
              }),
            );
            continue;
          }
          queueMicrotask(() => {
            if (!opts?.compact || !initialized) {
              emit({ type: 'system', subtype: 'init', session_id: sessionId });
              initialized = true;
            }
            if (opts?.compact)
              emit({ type: 'system', subtype: 'compact_boundary', session_id: sessionId });
            emit({
              type: 'assistant',
              message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
              session_id: sessionId,
            });
            emit({
              type: 'result',
              subtype: 'success',
              is_error: opts?.fails ?? false,
              result: 'ok',
              session_id: sessionId,
              usage: { input_tokens: 1, output_tokens: 1 },
            });
          });
        }
      },
      flush() {},
      end() {},
    },
    stdout,
    stderr,
    exited,
    kill: () => {
      try {
        stdoutCtrl.close();
      } catch {}
      exitResolve(143);
    },
  };

  return { proc, stdinLines };
}

// ---------------------------------------------------------------------------
// Spawn capture — lets us assert on the CLI args the adapter produces
// ---------------------------------------------------------------------------

function makeSpawnCapture(sessionId: string = 'native-session-1') {
  const spawnCalls: Array<{
    cmd: string[];
    stdin: string[];
    env: Record<string, string | undefined>;
  }> = [];
  const spawn: NonNullable<ClaudeCodeSessionConfig['spawn']> = (cmd, opts) => {
    const fake = makeFakeProc({ sessionId });
    spawnCalls.push({ cmd, stdin: fake.stdinLines, env: opts.env });
    return fake.proc;
  };
  return { spawnCalls, spawn };
}

test('text-only Claude sessions disable tools and customizations without stripping worker tools', async () => {
  const { spawn, spawnCalls } = makeSpawnCapture();
  const adapter = new ClaudeCodeSessionAdapter({
    store: new InMemoryExternalSessionStore(),
    defaults: { spawn },
  });
  const decision = await adapter.createSession({
    threadId: 'decision',
    cwd: '/tmp',
    tools: false,
    maxTurns: 1,
  });
  const worker = await adapter.createSession({ threadId: 'worker', cwd: '/tmp' });
  try {
    await decision.start();
    await worker.start();
    const restricted = spawnCalls[0].cmd;
    expect(restricted).toContain('--safe-mode');
    expect(restricted[restricted.indexOf('--tools') + 1]).toBe('');
    expect(restricted).toContain('--strict-mcp-config');
    expect(restricted[restricted.indexOf('--max-turns') + 1]).toBe('1');
    expect(restricted).not.toContain('--bare');
    expect(spawnCalls[1].cmd).not.toContain('--safe-mode');
    expect(spawnCalls[1].cmd).not.toContain('--tools');
  } finally {
    decision.kill();
    worker.kill();
  }
});

test('Codex refuses to start a thread whose structural tool rules it cannot hold', async () => {
  const adapter = new CodexSessionAdapter({
    store: new InMemoryExternalSessionStore(),
  });
  await expect(
    adapter.createSession({
      threadId: 't',
      cwd: '/tmp',
      permissionMode: 'default',
      toolGate: () => ({ behavior: 'allow' }),
      structuralRules: true,
    }),
  ).rejects.toThrow('no pre-use stage');
});

test('Codex adapter refuses a text-only profile it cannot enforce', async () => {
  const adapter = new CodexSessionAdapter({ store: new InMemoryExternalSessionStore() });
  await expect(
    adapter.createSession({ threadId: 'decision', cwd: '/tmp', tools: false }),
  ).rejects.toThrow('text-only');
});

test('restricted auxiliary policy preserves but does not resume contaminated legacy history', async () => {
  const store = new InMemoryExternalSessionStore();
  const id = 'work:aux:agent:classifier';
  await store.save(id, 'claude-code', 'legacy-coding-session');
  const { spawn, spawnCalls } = makeSpawnCapture('restricted-decision-session');
  const adapter = new ClaudeCodeSessionAdapter({ store, defaults: { spawn } });
  const session = await adapter.createSession({
    threadId: id,
    cwd: '/tmp',
    tools: false,
    maxTurns: 1,
  });
  try {
    await session.start();
    expect(spawnCalls[0].cmd).not.toContain('--resume');
    await session.send('Classify this');
    await Bun.sleep(5);
    expect(await store.load(id, 'claude-code')).toBe('legacy-coding-session');
    expect(await adapter.getExternalSessionId(id)).toBe('restricted-decision-session');
  } finally {
    session.kill();
  }
  const resumed = await adapter.createSession({
    threadId: id,
    cwd: '/tmp',
    tools: false,
    maxTurns: 1,
  });
  try {
    await resumed.start();
    expect(spawnCalls[1].cmd[spawnCalls[1].cmd.indexOf('--resume') + 1]).toBe(
      'restricted-decision-session',
    );
  } finally {
    resumed.kill();
  }
});

// ---------------------------------------------------------------------------
// InMemoryExternalSessionStore
// ---------------------------------------------------------------------------

test('native compaction follows the current owning thread binding and detaches cleanly', async () => {
  const fallback = new SignalBus();
  const a = new SignalBus();
  const b = new SignalBus();
  const replacement = new SignalBus();
  const adapter = new ClaudeCodeSessionAdapter({
    store: new InMemoryExternalSessionStore(),
    signals: fallback,
    defaults: { spawn: () => makeFakeProc({ compact: true }).proc },
  });
  // Sessions may already exist when a recovered thread binds its subscribers.
  const sessionA = await adapter.createSession({ threadId: 'a', cwd: '/tmp' });
  const sessionB = await adapter.createSession({ threadId: 'b', cwd: '/tmp' });
  try {
    const unbindA = adapter.bindSignals('a', a);
    const unbindB = adapter.bindSignals('b', b);
    await sessionA.start();
    await sessionB.start();
    await sessionA.send('A compact');
    expect(a.recent('session_compacted')).toHaveLength(1);
    expect(b.recent('session_compacted')).toHaveLength(0);
    expect(fallback.recent()).toHaveLength(0);
    expect(a.recent()[0].content).toMatchObject({ threadId: 'a' });

    const unbindReplacement = adapter.bindSignals('a', replacement);
    unbindA(); // An old disposer must not remove a newer binding.
    await sessionA.send('A replacement compact');
    expect(a.recent()).toHaveLength(1);
    expect(replacement.recent()).toHaveLength(1);
    unbindReplacement();
    await sessionA.send('A disposed compact');
    expect(replacement.recent()).toHaveLength(1);
    expect(fallback.recent()).toHaveLength(0);

    await sessionB.send('B compact');
    expect(b.recent()).toHaveLength(1);
    expect(b.recent()[0].content).toMatchObject({ threadId: 'b' });
    unbindB();
  } finally {
    sessionA.kill();
    sessionB.kill();
  }
});

describe('InMemoryExternalSessionStore', () => {
  test('save + load roundtrip', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'abc-123');
    expect(await store.load('t1', 'claude-code')).toBe('abc-123');
  });

  test('load returns null for unknown thread', async () => {
    const store = new InMemoryExternalSessionStore();
    expect(await store.load('nope', 'claude-code')).toBeNull();
  });

  test('isolates by runtime — same thread, different runtimes = different IDs', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'claude-id');
    await store.save('t1', 'codex', 'codex-id');
    expect(await store.load('t1', 'claude-code')).toBe('claude-id');
    expect(await store.load('t1', 'codex')).toBe('codex-id');
  });

  test('save overwrites existing mapping', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'old');
    await store.save('t1', 'claude-code', 'new');
    expect(await store.load('t1', 'claude-code')).toBe('new');
  });

  test('clear removes the mapping', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'abc');
    await store.clear('t1', 'claude-code');
    expect(await store.load('t1', 'claude-code')).toBeNull();
  });

  test('all() lists every mapping', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'a');
    await store.save('t2', 'claude-code', 'b');
    await store.save('t1', 'codex', 'c');
    const rows = await store.all();
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual({ threadId: 't1', runtime: 'claude-code', externalSessionId: 'a' });
    expect(rows).toContainEqual({ threadId: 't2', runtime: 'claude-code', externalSessionId: 'b' });
    expect(rows).toContainEqual({ threadId: 't1', runtime: 'codex', externalSessionId: 'c' });
  });
});

// ---------------------------------------------------------------------------
// FileExternalSessionStore — the crash-recovery backing store
// ---------------------------------------------------------------------------

describe('FileExternalSessionStore', () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    while (tmpDirs.length) {
      const d = tmpDirs.pop()!;
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  function newStorePath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-sessions-'));
    tmpDirs.push(dir);
    return join(dir, '.foundry', 'sessions.json');
  }

  test('save + load roundtrip persists to disk', async () => {
    const path = newStorePath();
    const store = new FileExternalSessionStore(path);
    await store.save('t1', 'claude-code', 'abc');
    expect(existsSync(path)).toBe(true);
    expect(await store.load('t1', 'claude-code')).toBe('abc');
  });

  test('load returns null for missing file (fresh install)', async () => {
    const path = newStorePath();
    const store = new FileExternalSessionStore(path);
    expect(await store.load('t1', 'claude-code')).toBeNull();
  });

  test('reload from disk in a new instance preserves data (simulates restart)', async () => {
    const path = newStorePath();
    const first = new FileExternalSessionStore(path);
    await first.save('t1', 'claude-code', 'abc');
    await first.save('t2', 'codex', 'xyz');

    // New instance, same file — simulating a Foundry process restart
    const second = new FileExternalSessionStore(path);
    expect(await second.load('t1', 'claude-code')).toBe('abc');
    expect(await second.load('t2', 'codex')).toBe('xyz');
  });

  test('a lookup waits for a save under way, so a thread reopened at that moment keeps its conversation', async () => {
    const store = new FileExternalSessionStore(newStorePath());
    const saving = store.save('t1', 'claude-code', 'abc');
    const lookups = Promise.all([store.load('t1', 'claude-code'), store.bindings(), store.all()]);
    expect(await lookups).toEqual([
      'abc',
      { 'claude-code': { t1: 'abc' } },
      [{ threadId: 't1', runtime: 'claude-code', externalSessionId: 'abc' }],
    ]);
    await saving;
  });

  test('writes are atomic (valid JSON after concurrent saves)', async () => {
    const path = newStorePath();
    const store = new FileExternalSessionStore(path);

    // Fire 20 concurrent saves; the write lock serializes them.
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.save(`t${i}`, 'claude-code', `id-${i}`)),
    );

    // File must be parseable and reflect all writes
    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw) as Record<string, Record<string, string>>;
    expect(Object.keys(parsed['claude-code'])).toHaveLength(20);

    // Fresh instance sees everything
    const reopened = new FileExternalSessionStore(path);
    for (let i = 0; i < 20; i++) {
      expect(await reopened.load(`t${i}`, 'claude-code')).toBe(`id-${i}`);
    }
  });

  test('clear removes the mapping and persists', async () => {
    const path = newStorePath();
    const store = new FileExternalSessionStore(path);
    await store.save('t1', 'claude-code', 'abc');
    await store.clear('t1', 'claude-code');

    const reopened = new FileExternalSessionStore(path);
    expect(await reopened.load('t1', 'claude-code')).toBeNull();
  });

  test('forProject() writes to <root>/.foundry/sessions.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-project-'));
    tmpDirs.push(dir);
    const store = FileExternalSessionStore.forProject(dir);
    await store.save('t1', 'claude-code', 'abc');
    expect(existsSync(join(dir, '.foundry', 'sessions.json'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ClaudeCodeSessionAdapter — the mapping orchestrator
// ---------------------------------------------------------------------------

describe('ClaudeCodeSessionAdapter', () => {
  test('sets FOUNDRY_ACP_ACTIVE=1 on spawned Claude Code processes so push hooks self-opt-out', async () => {
    const store = new InMemoryExternalSessionStore();
    let seenEnv: Record<string, string | undefined> | undefined;
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: {
        spawn: (_cmd, opts) => {
          seenEnv = opts.env;
          return makeFakeProc().proc;
        },
      },
    });
    const session = await adapter.createSession({ threadId: 't-acp-marker', cwd: tmpdir() });
    try {
      await session.start();
      expect(seenEnv?.FOUNDRY_ACP_ACTIVE).toBe('1');
    } finally {
      session.kill();
    }
  });
  test("a host's mode, effort, MCP servers and tool gate reach the executor launch; secrets stay out of argv", async () => {
    const { spawnCalls, spawn } = makeSpawnCapture();
    const adapter = new ClaudeCodeSessionAdapter({
      store: new InMemoryExternalSessionStore(),
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });
    const session = await adapter.createSession({
      threadId: 'acp-thread',
      cwd: '/tmp',
      permissionMode: 'acceptEdits',
      effort: 'high',
      toolGate: () => ({ behavior: 'allow' }),
      mcpServers: [
        {
          name: 'paseo',
          command: 'paseo',
          args: ['mcp'],
          env: [{ name: 'PASEO_TOKEN', value: 'secret-token' }],
        },
        {
          type: 'http',
          name: 'docs',
          url: 'https://mcp.example.com',
          headers: [{ name: 'Authorization', value: 'Bearer secret-header' }],
        },
      ],
    });
    try {
      await session.start();
      const { cmd, env, stdin } = spawnCalls[0];
      expect(cmd[cmd.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
      expect(cmd[cmd.indexOf('--effort') + 1]).toBe('high');
      expect(cmd).toContain('--permission-prompt-tool');
      // The servers go in a private file: never argv, never the inherited environment.
      const file = cmd[cmd.indexOf('--mcp-config') + 1]!;
      expect((statSync(file).mode & 0o777).toString(8)).toBe('600');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
        mcpServers: {
          paseo: { command: 'paseo', args: ['mcp'], env: { PASEO_TOKEN: 'secret-token' } },
          docs: {
            type: 'http',
            url: 'https://mcp.example.com',
            headers: { Authorization: 'Bearer secret-header' },
          },
        },
      });
      // The two secret values, not the word: the inherited environment may name anything (CI's
      // GITHUB_HEAD_REF carries the branch name).
      for (const secret of ['secret-token', 'Bearer secret-header']) {
        expect(cmd.join(' ')).not.toContain(secret);
        expect(JSON.stringify(env)).not.toContain(secret);
      }
      session.kill();
      for (let i = 0; i < 100 && existsSync(file); i++) await Bun.sleep(10);
      expect(existsSync(file)).toBe(false);
      // The PreToolUse callback is registered over the control channel before any turn.
      expect(JSON.parse(stdin[0]!)).toMatchObject({
        type: 'control_request',
        request: { subtype: 'initialize' },
      });
    } finally {
      session.kill();
    }
  });

  test('an ungated session launches as before', async () => {
    const { spawnCalls, spawn } = makeSpawnCapture();
    const adapter = new ClaudeCodeSessionAdapter({
      store: new InMemoryExternalSessionStore(),
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });
    const session = await adapter.createSession({ threadId: 'viewer-thread', cwd: '/tmp' });
    try {
      await session.start();
      expect(spawnCalls[0].cmd).not.toContain('--permission-prompt-tool');
      expect(spawnCalls[0].cmd[spawnCalls[0].cmd.indexOf('--permission-mode') + 1]).toBe(
        'bypassPermissions',
      );
      expect(spawnCalls[0].stdin).toEqual([]);
    } finally {
      session.kill();
    }
  });

  test('createSession for a fresh thread: no --resume in spawn args', async () => {
    const store = new InMemoryExternalSessionStore();
    const { spawnCalls, spawn } = makeSpawnCapture();
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    const session = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await session.start();

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0].cmd).not.toContain('--resume');
  });

  test('session captures external ID and adapter persists it via the store', async () => {
    const store = new InMemoryExternalSessionStore();
    const { spawn } = makeSpawnCapture('native-xyz');
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    const session = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await session.start();
    await session.send('hello');

    // Let the async store.save() from the event handler settle
    await new Promise((r) => setTimeout(r, 5));

    expect(session.externalSessionId).toBe('native-xyz');
    expect(await store.load('t1', 'claude-code')).toBe('native-xyz');
  });

  test('crash recovery: second createSession for same thread spawns with --resume', async () => {
    const store = new InMemoryExternalSessionStore();
    const { spawnCalls, spawn } = makeSpawnCapture('native-persist');
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    // Session 1 — thread runs, native ID gets captured + persisted
    const s1 = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await s1.start();
    await s1.send('first');
    await new Promise((r) => setTimeout(r, 5));
    s1.kill();

    // Simulate Foundry restart — same thread, new session
    const s2 = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    expect(s2.externalSessionId).toBe('native-persist'); // pre-set from store
    await s2.start();

    // Second spawn must include --resume <id>
    expect(spawnCalls).toHaveLength(2);
    const args2 = spawnCalls[1].cmd;
    const resumeIdx = args2.indexOf('--resume');
    expect(resumeIdx).toBeGreaterThanOrEqual(0);
    expect(args2[resumeIdx + 1]).toBe('native-persist');
    // And NOT --fork-session — this is resume, not fork
    expect(args2).not.toContain('--fork-session');
  });

  test('crash recovery end-to-end with FileExternalSessionStore (survives restart)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'foundry-crash-'));
    try {
      const storePath = join(dir, 'sessions.json');
      const { spawnCalls, spawn } = makeSpawnCapture('native-filebacked');

      // --- Foundry process #1 ---
      {
        const store = new FileExternalSessionStore(storePath);
        const adapter = new ClaudeCodeSessionAdapter({
          store,
          defaults: { bin: 'claude', maxTurns: 1, spawn },
        });
        const s = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
        await s.start();
        await s.send('before crash');
        // The file store persists asynchronously: wait until a fresh reader sees the mapping on disk.
        const persisted = () =>
          new ClaudeCodeSessionAdapter({
            store: new FileExternalSessionStore(storePath),
            defaults: { bin: 'claude', maxTurns: 1, spawn },
          }).getExternalSessionId('t1');
        const deadline = Date.now() + 2_000;
        while ((await persisted()) !== 'native-filebacked' && Date.now() < deadline)
          await new Promise((r) => setTimeout(r, 5));
        // "Crash" — do NOT call s.kill() explicitly; simulate process death
        //  by simply dropping the references. The file store has persisted.
      }

      // --- Foundry process #2 (fresh instance, fresh in-memory state) ---
      {
        const store = new FileExternalSessionStore(storePath);
        const adapter = new ClaudeCodeSessionAdapter({
          store,
          defaults: { bin: 'claude', maxTurns: 1, spawn },
        });

        // The mapping persisted across the "restart"
        expect(await adapter.getExternalSessionId('t1')).toBe('native-filebacked');

        const s = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
        await s.start();

        // Second spawn includes --resume — thread recovered
        const args = spawnCalls[spawnCalls.length - 1].cmd;
        const idx = args.indexOf('--resume');
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(args[idx + 1]).toBe('native-filebacked');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('getExternalSessionId returns persisted value without creating a session', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'preset');
    const { spawn } = makeSpawnCapture();
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', spawn },
    });

    expect(await adapter.getExternalSessionId('t1')).toBe('preset');
    expect(await adapter.getExternalSessionId('unknown')).toBeNull();
  });

  test('clearSession removes the mapping so next createSession is fresh', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'claude-code', 'will-be-cleared');
    const { spawnCalls, spawn } = makeSpawnCapture('new-native-id');
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    await adapter.clearSession('t1');
    expect(await store.load('t1', 'claude-code')).toBeNull();

    const s = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await s.start();

    // Fresh session — no --resume
    expect(spawnCalls[0].cmd).not.toContain('--resume');
  });

  test('adapter isolates threads — different threads get different external IDs', async () => {
    const store = new InMemoryExternalSessionStore();

    // We need per-call session IDs so we can verify isolation.
    const sessionIds = ['native-for-t1', 'native-for-t2'];
    let callIdx = 0;
    const spawn = (_cmd: string[]) => {
      const id = sessionIds[callIdx++] ?? 'unused';
      return makeFakeProc({ sessionId: id }).proc;
    };

    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    const s1 = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await s1.start();
    await s1.send('hi from t1');

    const s2 = await adapter.createSession({ threadId: 't2', cwd: '/tmp' });
    await s2.start();
    await s2.send('hi from t2');

    await new Promise((r) => setTimeout(r, 5));

    expect(await store.load('t1', 'claude-code')).toBe('native-for-t1');
    expect(await store.load('t2', 'claude-code')).toBe('native-for-t2');
  });

  test('broken store write does not crash the session (failure is observable via console)', async () => {
    // Custom store that rejects save
    const failing: ExternalSessionStore = {
      async load() {
        return null;
      },
      async save() {
        throw new Error('disk full');
      },
      async clear() {},
      async all() {
        return [];
      },
    };
    const { spawn } = makeSpawnCapture();
    const adapter = new ClaudeCodeSessionAdapter({
      store: failing,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    const s = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await s.start();
    // send must still resolve even though the background store.save() fails
    const r = await s.send('hi');
    expect(r.content).toBe('ok');
  });

  test('bridges session_compact events to the signal bus as session_compacted', async () => {
    const store = new InMemoryExternalSessionStore();
    const signals = new SignalBus();
    const received: Signal[] = [];
    signals.on('session_compacted', (s) => {
      received.push(s);
    });

    // Custom fake: emits init on first send (normal startup), then emits a
    // compact_boundary on the second send to simulate mid-session compaction.
    const spawnCalls: Array<{ cmd: string[] }> = [];
    let sendCount = 0;
    const spawn = (cmd: string[]): PipedSubprocess => {
      spawnCalls.push({ cmd });
      let stdoutCtrl: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({
        start(c) {
          stdoutCtrl = c;
        },
      });
      const stderr = new ReadableStream<Uint8Array>({ start() {} });
      let exitResolve: (code: number) => void;
      const exited = new Promise<number>((r) => {
        exitResolve = r;
      });
      const emit = (j: Record<string, unknown>) =>
        stdoutCtrl.enqueue(new TextEncoder().encode(JSON.stringify(j) + '\n'));

      return {
        stdin: {
          write(data: string) {
            for (const line of data.split('\n')) {
              if (!line.trim()) continue;
              sendCount++;
              const turn = sendCount;
              queueMicrotask(() => {
                if (turn === 1) {
                  emit({ type: 'system', subtype: 'init', session_id: 'compact-sid' });
                } else {
                  // Claude Code auto-compact surfaces as a compact_boundary
                  // system event mid-stream.
                  emit({ type: 'system', subtype: 'compact_boundary', session_id: 'compact-sid' });
                }
                emit({
                  type: 'assistant',
                  message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
                  session_id: 'compact-sid',
                });
                emit({
                  type: 'result',
                  subtype: 'success',
                  is_error: false,
                  result: 'ok',
                  session_id: 'compact-sid',
                  usage: { input_tokens: 1, output_tokens: 1 },
                });
              });
            }
          },
          flush() {},
          end() {},
        },
        stdout,
        stderr,
        exited,
        kill: () => {
          try {
            stdoutCtrl.close();
          } catch {}
          exitResolve(143);
        },
      };
    };

    const adapter = new ClaudeCodeSessionAdapter({
      store,
      signals,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });

    const session = await adapter.createSession({ threadId: 't-compact', cwd: '/tmp' });
    await session.start();
    await session.send('first');
    await session.send('second');
    // Let the async signal emission settle
    await new Promise((r) => setTimeout(r, 5));

    expect(received.length).toBeGreaterThanOrEqual(1);
    const sig = received[0];
    expect(sig.kind).toBe('session_compacted');
    expect(sig.source).toBe('session-adapter:claude-code');
    const content = sig.content as {
      source?: string;
      threadId?: string;
      externalSessionId?: string;
    };
    expect(content.source).toBe('claude-code');
    expect(content.threadId).toBe('t-compact');
    expect(content.externalSessionId).toBe('compact-sid');
  });

  test('no signals config → no bridge (session_compact events do not reach the bus)', async () => {
    const store = new InMemoryExternalSessionStore();
    const { spawn } = makeSpawnCapture('native-nosignals');
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      defaults: { bin: 'claude', maxTurns: 1, spawn },
    });
    // No signals passed — adapter should not fail or emit anywhere. Just
    // verify createSession + send work normally.
    const s = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    await s.start();
    const r = await s.send('hi');
    expect(r.content).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// CodexSessionAdapter — same mapping contract for native Codex/Astra sessions
// ---------------------------------------------------------------------------

describe('CodexSessionAdapter', () => {
  test('createSession for a fresh thread starts codex app-server without resume state', async () => {
    const store = new InMemoryExternalSessionStore();
    const server = appServerTransport();
    const adapter = new CodexSessionAdapter({
      store,
      defaults: { bin: 'codex', model: 'gpt-6-astra', spawn: server.spawn },
    });

    const session = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    try {
      await session.start();

      expect(adapter.runtime).toBe('codex-app-server');
      expect(server.launches).toHaveLength(1);
      expect(server.launches[0].argv).toEqual(['codex', 'app-server', '--listen', 'stdio://']);
      expect(session.externalSessionId).toBeUndefined();
    } finally {
      await adapter.releaseIdleSession(session);
    }
  });

  test('persists the Codex native thread ID before the first turn', async () => {
    const store = new InMemoryExternalSessionStore();
    const server = appServerTransport({ threadId: 'codex-native-xyz' });
    const adapter = new CodexSessionAdapter({
      store,
      defaults: { bin: 'codex', model: 'gpt-6-astra', spawn: server.spawn },
    });

    const session = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    try {
      await session.start();
      const result = await session.send('hello');

      expect(result.externalSessionId).toBe('codex-native-xyz');
      expect(await store.load('t1', 'codex-app-server')).toBe('codex-native-xyz');
      const start = server.requests.find((request) => request.method === 'thread/start');
      expect(start?.params.model).toBe('gpt-6-astra');
      expect(server.requests.map((request) => request.method)).not.toContain('thread/resume');
    } finally {
      await adapter.releaseIdleSession(session);
    }
  });

  test('resumes a persisted Codex native thread with thread/resume', async () => {
    const store = new InMemoryExternalSessionStore();
    await store.save('t1', 'codex-app-server', 'codex-persisted');
    const server = appServerTransport();
    const adapter = new CodexSessionAdapter({
      store,
      defaults: { bin: 'codex', model: 'gpt-6-astra', spawn: server.spawn },
    });

    const session = await adapter.createSession({ threadId: 't1', cwd: '/tmp' });
    try {
      expect(session.externalSessionId).toBe('codex-persisted');
      await session.start();
      await session.send('continue');

      const resume = server.requests.find((request) => request.method === 'thread/resume');
      expect(resume?.params.threadId).toBe('codex-persisted');
      expect(server.requests.map((request) => request.method)).not.toContain('thread/start');
    } finally {
      await adapter.releaseIdleSession(session);
    }
  });
});

describe('Native authentication adapter integration', () => {
  test('Claude receives a per-child gateway token after substrate scrubbing and preserves source-scoped resume', async () => {
    const { NativeAuthentication } = await import('../src/providers/native-authentication');
    const directory = mkdtempSync(join(tmpdir(), 'foundry-auth-adapter-'));
    const variable = 'FOUNDRY_TEST_ADAPTER_TOKEN',
      previous = process.env[variable];
    process.env[variable] = 'synthetic-adapter-token';
    const source = {
      id: Bun.randomUUIDv7(),
      integrationId: Bun.randomUUIDv7(),
      runtime: 'claude' as const,
      mode: 'gateway' as const,
      baseUrl: 'http://127.0.0.1:34567',
      credential: { type: 'environment' as const, variable },
    };
    const auth = new NativeAuthentication({
      directory,
      sources: [source],
      defaultSourceId: source.id,
    });
    const store = new InMemoryExternalSessionStore();
    await store.save('thread', 'claude-code', 'ambient-native-history');
    let childEnv: Record<string, string | undefined> = {};
    const adapter = new ClaudeCodeSessionAdapter({
      store,
      authentication: auth,
      defaults: {
        spawn: (_cmd, options) => {
          childEnv = options.env;
          return makeFakeProc({ sessionId: 'source-native-history' }).proc;
        },
      },
    });
    const session = await adapter.createSession({ threadId: 'thread', cwd: directory });
    try {
      expect(adapter.describeConstruction(session)?.resumedBinding).toBeNull();
      await session.start();
      await session.send('hello');
      expect(childEnv.ANTHROPIC_AUTH_TOKEN).toBe('synthetic-adapter-token');
      expect(adapter.describeConstruction(session)?.authentication?.sourceId).toBe(source.id);
      expect(await adapter.getExternalSessionId('thread')).toBe('source-native-history');
      expect(await store.load('thread', 'claude-code')).toBe('ambient-native-history');
      auth.revoke(source.id);
      expect(() => session.send('denied')).toThrow('unavailable');
    } finally {
      await adapter.releaseIdleSession(session);
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('Codex native adapter uses the selected home and refuses account changes on warm sessions', async () => {
    const { NativeAuthentication } = await import('../src/providers/native-authentication');
    const directory = mkdtempSync(join(tmpdir(), 'foundry-auth-codex-'));
    const source = {
      id: Bun.randomUUIDv7(),
      integrationId: Bun.randomUUIDv7(),
      runtime: 'codex' as const,
      mode: 'gateway' as const,
      baseUrl: 'http://127.0.0.1:34567',
      credential: { type: 'command' as const, command: '/usr/bin/false' },
    };
    const next = { ...source, id: Bun.randomUUIDv7() };
    const auth = new NativeAuthentication({
      directory,
      sources: [source, next],
      defaultSourceId: source.id,
    });
    const server = appServerTransport();
    let selectedHome = '';
    const adapter = new CodexSessionAdapter({
      store: new InMemoryExternalSessionStore(),
      authentication: auth,
      defaults: {
        spawn: (cmd, options) => {
          selectedHome = options.env.CODEX_HOME!;
          return server.spawn(cmd, options);
        },
      },
    });
    const session = await adapter.createSession({ threadId: 'thread', cwd: directory });
    try {
      await session.start();
      expect(selectedHome.startsWith(directory)).toBe(true);
      expect(readFileSync(join(selectedHome, 'config.toml'), 'utf8')).toContain(
        'model_provider = "foundry_gateway"',
      );
      auth.select('thread', next.id);
      expect(() => adapter.checkAuthentication(session)).toThrow('binding changed');
      expect(() => session.send('denied')).toThrow('binding changed');
    } finally {
      await adapter.releaseIdleSession(session);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test('a failed Claude turn ends the session only when its login is refused', async () => {
  for (const refused of [true, false]) {
    let killed = false;
    const { proc } = makeFakeProc({ fails: true });
    const adapter = new ClaudeCodeSessionAdapter({
      store: new InMemoryExternalSessionStore(),
      authentication: {
        bindingId: (threadId) => threadId,
        prepare: async (threadId) => ({
          bindingId: threadId,
          sourceId: 'login',
          integrationId: 'login',
          mode: 'kingdom-subscription',
          check() {},
          launch: (argv, env) => ({ argv, env }),
          release() {},
          loginFailed: async () => refused,
        }),
      },
      defaults: {
        spawn: () => ({
          ...proc,
          kill: () => {
            killed = true;
            proc.kill();
          },
        }),
      },
    });
    const session = await adapter.createSession({ threadId: 'thread', cwd: tmpdir() });
    await session.start();
    await session.send('hello').catch(() => undefined);
    await Bun.sleep(0);
    expect(killed).toBe(refused);
    await adapter.releaseIdleSession(session);
  }
});

test('revocation during admission prevents current and queued native writes', async () => {
  const { NativeAuthentication } = await import('../src/providers/native-authentication');
  const directory = mkdtempSync(join(tmpdir(), 'foundry-auth-queue-'));
  const source = {
    id: Bun.randomUUIDv7(),
    integrationId: Bun.randomUUIDv7(),
    runtime: 'claude' as const,
    mode: 'gateway' as const,
    baseUrl: 'http://127.0.0.1:34567',
    credential: { type: 'command' as const, command: '/usr/bin/false' },
  };
  const auth = new NativeAuthentication({
    directory,
    sources: [source],
    defaultSourceId: source.id,
  });
  const fake = makeFakeProc();
  const adapter = new ClaudeCodeSessionAdapter({
    store: new InMemoryExternalSessionStore(),
    authentication: auth,
    defaults: { spawn: () => fake.proc },
  });
  const session = await adapter.createSession({ threadId: 'thread', cwd: directory });
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  try {
    await session.start();
    const first = session.send('first', {
      onAdmission: async () => {
        started.resolve();
        await release.promise;
      },
    });
    await started.promise;
    const second = session.send('second');
    const outcomes = Promise.allSettled([first, second]);
    auth.revoke(source.id);
    release.resolve();
    expect((await outcomes).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(fake.stdinLines).toHaveLength(0);
  } finally {
    release.resolve();
    await adapter.releaseIdleSession(session);
    rmSync(directory, { recursive: true, force: true });
  }
});

test('authentication cleanup failure prevents reporting a fully released process', async () => {
  const { NativeAuthentication } = await import('../src/providers/native-authentication');
  const { writeFileSync } = await import('node:fs');
  const directory = mkdtempSync(join(tmpdir(), 'foundry-auth-cleanup-'));
  const source = {
    id: Bun.randomUUIDv7(),
    integrationId: Bun.randomUUIDv7(),
    runtime: 'claude' as const,
    mode: 'gateway' as const,
    baseUrl: 'http://127.0.0.1:34567',
    credential: { type: 'command' as const, command: '/usr/bin/false' },
  };
  const auth = new NativeAuthentication({
    directory,
    sources: [source],
    defaultSourceId: source.id,
  });
  let profile = '';
  const adapter = new ClaudeCodeSessionAdapter({
    store: new InMemoryExternalSessionStore(),
    authentication: auth,
    defaults: {
      spawn: (_cmd, options) => {
        profile = options.env.CLAUDE_CONFIG_DIR!;
        return makeFakeProc().proc;
      },
    },
  });
  const session = await adapter.createSession({ threadId: 'thread', cwd: directory });
  try {
    await session.start();
    writeFileSync(join(profile, '.foundry-auth-lock', 'unexpected'), 'test');
    expect(await adapter.releaseIdleSession(session)).toBe('unknown');
  } finally {
    session.kill();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('context policy survives fresh sessions, resume and native forks without extra sends', async () => {
  const { spawn, spawnCalls } = makeSpawnCapture('policy-session');
  const store = new InMemoryExternalSessionStore();
  const adapter = new ClaudeCodeSessionAdapter({
    store,
    defaults: { spawn },
    contextBudget: { maxTokens: 200000, compactAt: 0.8 },
  });
  const session = await adapter.createSession({ cwd: '/tmp', threadId: 'policy' });
  await session.start();
  await session.send('hello');
  const fork = session.fork();
  await fork.start();
  const resumed = await adapter.createSession({ cwd: '/tmp', threadId: 'policy' });
  await resumed.start();
  try {
    expect(spawnCalls).toHaveLength(3);
    expect(spawnCalls[1].cmd).toContain('--fork-session');
    expect(spawnCalls[2].cmd).toContain('--resume');
    expect(spawnCalls.flatMap((c) => c.stdin)).toHaveLength(1);
    for (const call of spawnCalls) {
      expect(call.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000');
      expect(call.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE).toBe('80');
      expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
    }
  } finally {
    session.kill();
    fork.kill();
    resumed.kill();
  }
});

test('only a main thread asks its launch for the user’s harness settings (CORE-003)', async () => {
  const seen: Array<{ threadId: string; harness: unknown }> = [];
  const auth = {
    bindingId: (threadId: string) => threadId,
    prepare: async (threadId: string) => ({
      bindingId: threadId,
      sourceId: 'source',
      integrationId: 'integration',
      mode: 'native-profile' as const,
      check: () => {},
      launch: (argv: string[], env: Record<string, string | undefined>, harness?: unknown) => {
        seen.push({ threadId, harness });
        return { argv, env };
      },
      release: () => {},
    }),
  };
  const asked: string[] = [];
  const adapter = new ClaudeCodeSessionAdapter({
    store: new InMemoryExternalSessionStore(),
    authentication: auth,
    harnessSettings: (cwd) => {
      asked.push(cwd);
      return 'user,project,local';
    },
    defaults: { spawn: () => makeFakeProc().proc },
  });
  const main = await adapter.createSession({ threadId: 'main', cwd: '/repo' });
  const aux = await adapter.createSession({ threadId: 'main:aux:domain:x', cwd: '/repo' });
  const text = await adapter.createSession({ threadId: 'text', cwd: '/repo', tools: false });
  try {
    await Promise.all([main.start(), aux.start(), text.start()]);
    expect(seen).toEqual([
      { threadId: 'main', harness: { sources: 'user,project,local', cwd: '/repo' } },
      { threadId: 'main:aux:domain:x', harness: undefined },
      { threadId: 'text', harness: undefined },
    ]);
    expect(asked).toEqual(['/repo']);
  } finally {
    for (const session of [main, aux, text]) session.kill();
  }
});

test('only a Codex main thread asks its launch for the user’s harness settings (CORE-003)', async () => {
  const { appServerTransport } = await import('./helpers/subscription-transport');
  const seen: Array<{ threadId: string; harness: unknown }> = [];
  const appServer = appServerTransport();
  const adapter = new CodexSessionAdapter({
    store: new InMemoryExternalSessionStore(),
    authentication: {
      bindingId: (threadId: string) => threadId,
      prepare: async (threadId: string) => ({
        bindingId: threadId,
        sourceId: 'source',
        integrationId: 'integration',
        mode: 'native-profile' as const,
        check: () => {},
        launch: (argv: string[], env: Record<string, string | undefined>, harness?: unknown) => {
          seen.push({ threadId, harness });
          return { argv, env };
        },
        release: () => {},
      }),
    },
    harnessSettings: () => 'user',
    defaults: { spawn: appServer.spawn },
  });
  const main = await adapter.createSession({ threadId: 'main', cwd: '/repo' });
  try {
    await main.start();
    expect(seen).toEqual([{ threadId: 'main', harness: { sources: 'user', cwd: '/repo' } }]);
  } finally {
    main.kill();
  }
});
