import { describe, expect, test } from 'bun:test';
import type { ChorusHostState } from '../src/providers/chorus-remotes';
import { chorusHostActivity } from '../src/viewer/system-activity';
import {
  advised,
  elapsedLabel,
  READY_SHOWN_MS,
  shows,
  stripView,
} from '../src/viewer/ui/system-strip.js';

const host = (over: Partial<ChorusHostState>): ChorusHostState =>
  ({
    status: 'starting',
    expected: 75,
    held: 0,
    remote: 'kingdom:k.example',
    ...over,
  }) as ChorusHostState;

describe("a project's hosted Chorus host in plain words", () => {
  const said = (state: ChorusHostState) => chorusHostActivity('proj_1', 'Kingdom', state);

  test('starting is work in progress, with the count and no ids', () => {
    const a = said(host({ reason: 'start' }));
    expect(a).toMatchObject({
      key: 'chorus-host:proj_1',
      projectId: 'proj_1',
      state: 'working',
      progress: { done: 0, total: 75 },
    });
    expect(a.summary).toBe(
      "Getting Kingdom's 75 Wardens ready. Reminders may be slower until then.",
    );
    expect(a.summary).not.toContain('proj_1');
    expect(a.detail).toContain('proj_1 starting: 0/75 held (start), served by kingdom:k.example');
  });

  test('serving is ready, and the detail names the roster it serves', () => {
    expect(said(host({ status: 'serving', held: 75, rosterRevision: 'r9' }))).toMatchObject({
      state: 'ready',
      summary: "Kingdom's 75 Wardens are ready.",
    });
    expect(said(host({ status: 'serving', rosterRevision: 'r9' })).detail).toContain('roster r9');
    expect(said(host({ status: 'serving', held: 1, expected: 1 })).summary).toBe(
      "Kingdom's 1 Warden is ready.",
    );
  });

  test('serving with Wardens down is degraded and names them', () => {
    const a = said(host({ status: 'serving', held: 73, wardensDown: ['locks', 'billing'] }));
    expect(a.state).toBe('degraded');
    expect(a.summary).toBe(
      "2 of Kingdom's 75 Wardens keep failing to start (locks, billing); the rest are answering.",
    );
    expect(a.detail).toContain('73/75 held, down: locks, billing');
    expect(said(host({ status: 'serving', wardensDown: ['locks'] })).summary).toContain(
      "1 of Kingdom's 75 Wardens keeps failing",
    );
  });

  test('failed is red; closed, idle or no Wardens is for the log only', () => {
    expect(said(host({ status: 'failed', reason: 'unreachable' }))).toMatchObject({
      state: 'failed',
      summary: "Kingdom's Chorus is not answering; its Wardens are not heard until it does.",
    });
    expect(said(host({ status: 'serving', reason: 'idle' })).state).toBe('idle');
    expect(said(host({ status: 'closed' })).state).toBe('idle');
    expect(said(host({ reason: 'no Wardens' })).state).toBe('idle');
  });
});

describe('the strip', () => {
  const at = (state: string, timestamp: number, extra = {}) => ({
    key: `${state}:${timestamp}`,
    source: 's',
    state,
    summary: state,
    detail: state,
    timestamp,
    ...extra,
  });

  test('idle never shows, ready only briefly, an expired one not at all', () => {
    expect(shows(at('idle', 0), 0)).toBe(false);
    expect(shows(at('ready', 0), READY_SHOWN_MS - 1)).toBe(true);
    expect(shows(at('ready', 0), READY_SHOWN_MS)).toBe(false);
    expect(shows(at('degraded', 0, { until: 10 }), 10)).toBe(false);
    expect(shows(at('failed', 0), 1e12)).toBe(true);
  });

  test('the headline is the most pressing, the rest are counted; nothing shows when quiet', () => {
    const view = stripView([at('working', 100), at('failed', 50), at('ready', 90)], 1000);
    expect(view?.state).toBe('failed');
    expect(view?.others.map((a: { state: string }) => a.state)).toEqual(['working', 'ready']);
    expect(stripView([at('idle', 0)], 1)).toBeNull();
    expect(stripView([at('working', 0)], 12_500)?.elapsed).toBe('12s');
  });

  test('an outage is advised once per thread: quiet after the person sends a message, back when new', () => {
    const outage = { ...at('failed', 50), key: 'chorus-host:p', outageStartedAt: 40 };
    expect(stripView([outage], 1000, undefined)?.head.key).toBe('chorus-host:p');
    expect(stripView([outage], 1000, 30)?.head.key).toBe('chorus-host:p');
    expect(stripView([outage], 1000, 45)).toBeNull();
    expect(stripView([{ ...outage, outageStartedAt: 60 }], 1000, 45)?.head.key).toBe(
      'chorus-host:p',
    );
    expect(advised(at('working', 10), 45)).toBe(false);
    // A retry inside an advised outage stays quiet too.
    expect(advised({ ...at('working', 50), outageStartedAt: 40 }, 45)).toBe(true);
  });

  test('elapsed reads in seconds, then minutes', () => {
    expect(elapsedLabel(65_000)).toBe('1m 5s');
    expect(elapsedLabel(-5)).toBe('0s');
  });
});
