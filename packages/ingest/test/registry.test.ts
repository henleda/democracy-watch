import { describe, expect, it } from 'vitest';
import type { KindHandler } from '../src/lanes';
import { LANE_KINDS, Registry, registry, UnknownGroupError } from '../src/registry';

const handler = (kind: string, group: string, phase: string): KindHandler => ({
  kind, group, phase, bucket: null, batch: 1, leaseSeconds: 60, process: async () => {},
});

describe('the kind registry', () => {
  it('production: the congress group runs members, votes, link, assert, then done', () => {
    expect(registry.groupNames()).toEqual(['congress']);
    const congress = registry.group('congress');
    expect(congress.phases.map((p) => p.name)).toEqual(['members', 'votes', 'link', 'assert']);
    expect(registry.nextPhase('congress', 'link')).toBe('assert');
    expect(registry.nextPhase('congress', 'assert')).toBe('done');
    expect(congress.config?.(new Date('2027-01-03T12:00:00Z'))).toEqual({ congresses: [118, 119, 120] });
    expect(congress.config?.(new Date('2027-01-02T12:00:00Z'))).toEqual({ congresses: [118, 119] });
  });

  it('production: every registered kind is served by some lane', () => {
    const served = new Set([1, 2, 3, 4].flatMap((lane) => registry.handlersForLane(lane).map((h) => h.kind)));
    expect(registry.kinds().filter((k) => !served.has(k))).toEqual([]);
    expect(registry.kinds()).toEqual(expect.arrayContaining(['phase.step', 'assert.chunk']));
  });

  it('lanes take kinds in the architecture order: 1 and 2 light, 3 adds phase.step and assert.chunk, 4 adds FEC fetch', () => {
    const light = ['legis.file', 'vote.house', 'vote.senate', 'bill.status', 'geo.zcta', 'fec.file', 'fec.lpac.page'];
    expect(LANE_KINDS(1)).toEqual(light);
    expect(LANE_KINDS(2)).toEqual(light);
    expect(LANE_KINDS(3)).toEqual(['phase.step', 'fec.part.load', 'fec.member.sweep', 'assert.chunk', ...light]);
    expect(LANE_KINDS(4)).toEqual(['fec.member.fetch', 'fec.member.filter', ...LANE_KINDS(3)]);
    // Only registered kinds are handed to the loop, in that order.
    expect(registry.handlersForLane(3).map((h) => h.kind)).toEqual(['phase.step', 'assert.chunk']);
    expect(registry.handlersForLane(1)).toEqual([]);
  });

  it('maps a phase to the kinds of its group, an fec-YYYY group to the fec kinds, and assert to the chunk kind', () => {
    const r = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
    r.defineGroup({ name: 'fec-2924', kindGroup: 'it.fec', phases: [{ name: 'small' }, { name: 'assert' }] });
    r.registerKind(handler('it.fec.file', 'it.fec', 'small'));
    r.registerKind(handler('it.other', 'it.other', 'small'));
    expect(r.kindsOf('fec-2924', 'small')).toEqual(['it.fec.file']);
    expect(r.kindsOf('fec-2924', 'assert')).toEqual(['it.assert']);
    expect(() => r.registerKind(handler('it.fec.file', 'it.fec', 'small'))).toThrow(/already registered/);
    expect(() => r.defineGroup({ name: 'fec-2924', phases: [{ name: 'x' }] })).toThrow(/already defined/);
    expect(() => r.defineGroup({ name: 'bad', phases: [{ name: 'a' }, { name: 'a' }] })).toThrow(/twice/);
    expect(() => r.defineGroup({ name: 'bad', phases: [{ name: 'done' }] })).toThrow(/reserved/);
    expect(() => r.defineGroup({ name: 'bad', phases: [] })).toThrow(/at least one phase/);
  });

  it('an unknown group names the known groups', () => {
    expect(() => registry.group('fec-2026')).toThrow(UnknownGroupError);
    expect(() => registry.group('fec-2026')).toThrow('unknown group "fec-2026"; known groups: congress');
  });
});
