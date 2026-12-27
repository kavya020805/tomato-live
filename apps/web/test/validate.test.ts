import { describe, expect, it } from 'vitest';
import { parseReplay, ReplayError } from '../src/replay/validate.ts';
import { readDemo, smallRecording } from './fixture.ts';

const codeOf = (input: unknown) => {
  try {
    parseReplay(input);
  } catch (error) {
    if (error instanceof ReplayError) return error.code;
    throw error;
  }
  return 'accepted';
};

// The cases break the document in ways its type does not allow.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;
const changed = (change: (copy: Loose) => void) => {
  const copy = smallRecording() as Loose;
  change(copy);
  return copy;
};

describe('recording validation', () => {
  it('accepts the checked-in recording in full', () => {
    const demo = readDemo();
    const { document, ignoredEvents } = parseReplay(demo);
    expect(document.events).toHaveLength(demo.events.length);
    expect(ignoredEvents).toBe(0);
  });

  it('refuses other files and unknown versions with separate codes', () => {
    expect(codeOf('text')).toBe('unreadable');
    expect(codeOf(null)).toBe('unreadable');
    expect(codeOf({})).toBe('wrong_schema');
    expect(codeOf({ ...smallRecording(), kind: 'live' })).toBe('wrong_schema');
    expect(codeOf({ ...smallRecording(), schema_version: 2 })).toBe(
      'wrong_version',
    );
  });

  it('names the field that is missing or malformed', () => {
    const cases: [string, (copy: Loose) => void][] = [
      ['metrics.delivered', (c) => delete c['metrics']['delivered']],
      ['clock.duration_ms', (c) => delete c['clock']['duration_ms']],
      ['orders[0].destination', (c) => (c['orders'][0]['destination'] = {})],
      [
        'actors.riders[1].start',
        (c) => (c['actors']['riders'][1]['start'] = { lat: 91, lng: 0 }),
      ],
      [
        'events[1].point',
        (c) => (c['events'][1]['point'] = { lat: '23', lng: 72 }),
      ],
      ['events[0].order', (c) => (c['events'][0]['order'] = 'O999')],
      ['events[3].t_ms', (c) => (c['events'][3]['t_ms'] = 1)],
      [
        'events[13].detail.remaining_seconds',
        (c) => delete c['events'][13]['detail']['remaining_seconds'],
      ],
    ];
    for (const [path, change] of cases)
      expect(() => parseReplay(changed(change))).toThrow(path);
  });

  it('reports an empty recording', () => {
    expect(codeOf({ ...smallRecording(), events: [] })).toBe('empty');
    expect(codeOf({ ...smallRecording(), orders: [] })).toBe('empty');
  });

  it('leaves out events of an unknown type and counts them', () => {
    const copy = smallRecording();
    copy.events.splice(3, 0, {
      evidence: 'observed',
      t_ms: 1200,
      type: 'drone_launched',
    } as never);
    const { document, ignoredEvents } = parseReplay(copy);
    expect(ignoredEvents).toBe(1);
    expect(document.events.map(({ type }) => type)).not.toContain(
      'drone_launched',
    );
  });
});
