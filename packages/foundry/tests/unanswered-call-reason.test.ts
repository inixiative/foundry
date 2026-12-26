// Why the Wardens were not heard, as the person in the editor reads it.

import { expect, test } from 'bun:test';
import { unansweredCallReason } from '../src/providers/unanswered-call-reason';

test('a lost connection, a stopped or broken Chorus and one this Foundry may not use are said in plain words, with what came with them', () => {
  expect(
    unansweredCallReason({
      ok: false,
      failure: 'unreachable',
      message:
        'Kingdom at kingdom:kingdom.example unreachable: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()',
    }),
  ).toBe(
    "Kingdom couldn't be reached, so check your internet connection if this goes on (Kingdom at kingdom:kingdom.example unreachable: ECONNRESET: The socket connection was closed unexpectedly)",
  );
  expect(
    unansweredCallReason({ ok: false, refusal: 'chorus_unavailable', message: 'host_offline' }),
  ).toStartWith("the project's Chorus isn't running, so check it on the project in Kingdom");
  expect(
    unansweredCallReason({
      ok: false,
      refusal: 'failed',
      message: 'failed; execution 019b5a7e-0000-7000-8000-000000000000',
    }),
  ).toStartWith("the project's Chorus ran into an error, so try again");
  expect(
    unansweredCallReason({
      ok: false,
      failure: 'no_grant',
      message: 'No Kingdom Chorus grant for chorus.advise on project p',
    }),
  ).toStartWith("Kingdom doesn't let this Foundry use the project's Chorus");
});
