import { expect, test } from 'bun:test';
import type { ArchiveEntry } from '@inixiative/archive';
import { extractCorrections } from '../src';
import { commitsIn, commitsMade, snapshotTurns } from '../src/feedback/archive-turns';

const at = (i: number) => Date.parse('2026-06-12T10:00:00Z') + i * 60_000;
const entry = (i: number, kind: ArchiveEntry['kind'], text: string): ArchiveEntry => ({
  id: `r${i}:${kind === 'tool-result' ? 'result' : 'text'}-0`,
  kind,
  text,
  timestamp: at(i),
  sourceRef: `line:${i + 1}`,
});
const entries: ArchiveEntry[] = [
  entry(0, 'user', 'add a util module'),
  entry(1, 'assistant', 'Added util.ts.'),
  entry(2, 'tool-call', '{"name":"Bash","input":{"command":"git commit"}}'),
  entry(3, 'tool-result', '[main 1a2b3c4d5] add util\n 1 file changed'),
  entry(4, 'event', '[Request interrupted by user]'),
  entry(5, 'user', 'no - use a named export'),
  { ...entry(6, 'assistant', 'Fixed.'), timestamp: null },
];

test('typed prompts keep their id and sourceRef; interruptions and prose become turns', () => {
  expect(snapshotTurns({ entries })).toEqual([
    {
      role: 'user',
      id: 'r0:text-0',
      text: 'add a util module',
      timestamp: new Date(at(0)).toISOString(),
      sourceRef: 'line:1',
    },
    { role: 'assistant', text: 'Added util.ts.', timestamp: new Date(at(1)).toISOString() },
    { role: 'user', text: '', timestamp: new Date(at(4)).toISOString(), interrupted: true },
    {
      role: 'user',
      id: 'r5:text-0',
      text: 'no - use a named export',
      timestamp: new Date(at(5)).toISOString(),
      sourceRef: 'line:6',
    },
    { role: 'assistant', text: 'Fixed.', timestamp: '' },
  ]);
});

test('the commit scan adds a turn where a tool result printed commits, and changes no correction', () => {
  const scanned = snapshotTurns({ entries }, { commits: true });
  expect(scanned.find((turn) => turn.commits)).toEqual({
    role: 'assistant',
    id: 'r3:result-0',
    text: '',
    timestamp: new Date(at(3)).toISOString(),
    sourceRef: 'line:4',
    commits: ['1a2b3c4d5'],
  });
  expect(extractCorrections('s', scanned).corrections).toEqual(
    extractCorrections('s', snapshotTurns({ entries })).corrections,
  );
  expect(extractCorrections('s', scanned).corrections[0]).toMatchObject({
    messageId: 'r5:text-0',
    sourceRef: 'line:6',
    signals: expect.arrayContaining(['interruption']),
  });
});

test("commitsMade reads only git commit's [branch sha] line; commitsIn adds git log's", () => {
  const sha = 'a'.repeat(40);
  const text = `[feat/x 1234abc] add util\n 1 file changed\ncommit ${sha}\nAuthor: t`;
  expect(commitsMade(text)).toEqual([{ branch: 'feat/x', sha: '1234abc' }]);
  expect(commitsIn(text)).toEqual(['1234abc', sha]);
});

test('commitsMade keeps the branch git printed: a root commit, a detached HEAD, several in one result', () => {
  const text = [
    '[main (root-commit) 0a1b2c3] first',
    '[detached HEAD 4d5e6f7] wip',
    '[fix/b-2 89abcde0] amend',
    'see [notes] and [x y] for more',
  ].join('\n');
  expect(commitsMade(text)).toEqual([
    { branch: 'main', sha: '0a1b2c3' },
    { branch: 'detached HEAD', sha: '4d5e6f7' },
    { branch: 'fix/b-2', sha: '89abcde0' },
  ]);
});

test('explicit /feedback and intervention feedback-capture events surface as feedback turns without polluting user turns or ask', () => {
  const feedbackEntries: ArchiveEntry[] = [
    entry(0, 'user', 'build the query helper'),
    entry(1, 'assistant', 'Wrote raw SQL in service.ts.'),
    entry(
      2,
      'event',
      JSON.stringify({
        phase: 'feedback-capture',
        record: {
          itemId: 'fb_1',
          origin: 'explicit',
          quote: 'Use the scoped DB client',
          statement: 'Use the scoped DB client',
          before: 'Wrote raw SQL in service.ts.',
          tags: [],
        },
      }),
    ),
    entry(
      3,
      'event',
      JSON.stringify({
        phase: 'feedback-capture',
        record: {
          itemId: 'fb_2',
          origin: 'intervention',
          quote: 'no, keep the helper pure',
          statement: 'Distilled classifier rewrite',
          before: 'Mutated input in place.',
          tags: [],
        },
      }),
    ),
    // Chat-detected capture must NOT be re-emitted (the user turn is already in the transcript).
    entry(
      4,
      'event',
      JSON.stringify({
        phase: 'feedback-capture',
        record: {
          itemId: 'fb_3',
          origin: 'detected',
          quote: 'already in chat',
          statement: 'already in chat',
          tags: [],
        },
      }),
    ),
    // Non-hitting user turn followed by an intervention quoting the same text must NOT be suppressed.
    entry(5, 'user', 'keep tests deterministic'),
    entry(
      6,
      'event',
      JSON.stringify({
        phase: 'feedback-capture',
        record: {
          itemId: 'fb_4',
          origin: 'intervention',
          quote: 'keep tests deterministic',
          statement: 'Distilled deterministic rule',
          before: 'Used random port.',
          tags: [],
        },
      }),
    ),
    // Weak opener after an agent question still surfaces as signal: 'explicit' with score >= 0.9.
    entry(7, 'assistant', 'Should I keep the old helper?'),
    entry(
      8,
      'event',
      JSON.stringify({
        phase: 'feedback-capture',
        record: {
          itemId: 'fb_5',
          origin: 'explicit',
          quote: 'no',
          statement: 'no',
          before: 'Should I keep the old helper?',
          tags: [],
        },
      }),
    ),
    entry(9, 'assistant', 'Switched to scoped DB client.'),
    entry(10, 'user', 'no, also remove the unused import'),
  ];

  const turns = snapshotTurns({ entries: feedbackEntries });
  // Only genuine chat messages have role === 'user'.
  expect(turns.filter((t) => t.role === 'user').map((t) => t.text)).toEqual([
    'build the query helper',
    'keep tests deterministic',
    'no, also remove the unused import',
  ]);
  const fbTurns = turns.filter((t) => t.role === 'feedback');
  expect(fbTurns).toHaveLength(4);
  // explicit uses statement; intervention uses raw quote (not classifier rewrite).
  expect(fbTurns[0]?.text).toBe('Use the scoped DB client');
  expect(fbTurns[1]?.text).toBe('no, keep the helper pure');
  expect(fbTurns[1]?.before).toBe('Mutated input in place.');

  const { corrections } = extractCorrections('sess-fb', turns, { minScore: 0.5 });
  expect(corrections).toHaveLength(5);
  expect(corrections[0]).toMatchObject({
    correction: 'Use the scoped DB client',
    signal: 'explicit',
    score: 0.9,
    before: 'Wrote raw SQL in service.ts.',
    ask: 'build the query helper',
  });
  expect(corrections[1]).toMatchObject({
    correction: 'no, keep the helper pure',
    signal: 'explicit',
    before: 'Mutated input in place.',
    ask: 'build the query helper',
  });
  expect(corrections[2]).toMatchObject({
    correction: 'keep tests deterministic',
    signal: 'explicit',
    before: 'Used random port.',
  });
  // Weak opener after '?' stays explicit with score >= 0.9 (not dropped by minScore: 0.5).
  expect(corrections[3]).toMatchObject({
    correction: 'no',
    signal: 'explicit',
    score: 0.9,
  });
  // Feedback turns did NOT overwrite `ask` for the next real chat correction.
  expect(corrections[4]).toMatchObject({
    correction: 'no, also remove the unused import',
    ask: 'keep tests deterministic',
  });
});
