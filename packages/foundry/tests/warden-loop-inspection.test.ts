import { expect, test } from 'bun:test';
import { deliverySummary, wardenParticipants } from '../src/viewer/ui/inspector-data.js';

// CORE-006 M1/M2: the inspector reads recorded fields only and labels absence as absence.

const advice = (text: string) => ({
  status: 'supplied',
  phase: 'advice',
  providerId: 'chorus',
  capturedAt: 4,
  messages: [{ role: 'user', content: text }],
});

const participantsFixture = {
  decoration: {
    input: { hash: 'in-1', capturedAt: 5 },
    blocks: [],
    omissions: [{ id: 'security', reason: 'budget' }],
    conflicts: [],
    participants: [
      {
        id: 'architecture',
        outcome: { status: 'answered', result: 'spoke' },
        provenance: { snippets: ['architecture guidance: x'], confidence: 1 },
        request: advice('CALL'),
      },
      {
        id: 'testing',
        outcome: { status: 'answered', result: 'no-comment' },
        provenance: { snippets: [] },
        request: advice('CALL'),
      },
    ],
  },
};

test('participants: the recorded decision, guidance and the call each answer came from', () => {
  const record = wardenParticipants(participantsFixture)!;
  expect(record.participants.map((p: { id: string }) => p.id)).toEqual(['architecture', 'testing']);
  const [a, t] = record.participants;
  expect(a!).toMatchObject({
    outcome: { status: 'answered', result: 'spoke' },
    confidence: 1,
    snippets: ['architecture guidance: x'],
    request: { state: 'recorded', phase: 'advice', messages: [{ role: 'user', content: 'CALL' }] },
  });
  expect(t!).toMatchObject({
    outcome: { status: 'answered', result: 'no-comment' },
    reason: null,
    snippets: [],
  });
  expect(record.omissions).toEqual([{ id: 'security', reason: 'budget' }]);
  expect(record).toMatchObject({ capturedAt: 5, inputHash: 'in-1' });
});

test('participants: no decoration means not recorded (null), never an empty participant list', () => {
  expect(wardenParticipants({ userMessage: 'old record', blocks: [] })).toBeNull();
  expect(wardenParticipants(undefined)).toBeNull();
  const partial = wardenParticipants({
    decoration: { participants: [{ id: 'x', outcome: { status: 'answered', result: 'spoke' } }] },
  })!;
  expect(partial.participants[0]).toMatchObject({
    confidence: null,
    snippets: [],
    request: { state: 'not-recorded' },
  });
});

test('historical delivery is read from the owned detail row when the index row carries no delivery record', () => {
  const detailRow = {
    actor: 'agent',
    meta: {
      delivery: {
        layers: [{ id: 'architecture', deliveredHash: 'h1', deliveredRevision: 2, drift: false }],
        committed: ['architecture'],
      },
    },
  };
  const indexRow = { actor: 'agent', meta: { turnStatus: 'completed' } };
  expect(deliverySummary({}, indexRow)).toBeNull();
  expect(deliverySummary({}, detailRow)).toEqual({
    source: 'message',
    layers: [{ id: 'architecture', deliveredHash: 'h1', deliveredRevision: 2 }],
    committed: ['architecture'],
    provenance: 'recorded',
  });
});
