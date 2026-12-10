import { describe, expect, it } from 'vitest';
import type { KindHandler } from '../src/lanes';
import { laneKinds, Registry, registry, UnknownGroupError } from '../src/registry';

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
    expect(laneKinds(1)).toEqual(light);
    expect(laneKinds(2)).toEqual(light);
    expect(laneKinds(3)).toEqual(['phase.step', 'fec.part.load', 'fec.member.sweep', 'assert.chunk', ...light]);
    expect(laneKinds(4)).toEqual(['fec.member.fetch', 'fec.member.filter', ...laneKinds(3)]);
    // Only registered kinds are handed to the loop, in that order.
    expect(registry.handlersForLane(3).map((h) => h.kind)).toEqual(['phase.step', 'assert.chunk', 'legis.file', 'vote.house', 'vote.senate']);
    expect(registry.handlersForLane(1).map((h) => h.kind)).toEqual(['legis.file', 'vote.house', 'vote.senate']);
  });

  it('production: the members phase arms legis.file (20 attempts), checks its four manifests and indexes source legis', () => {
    expect(registry.kindsOf('congress', 'members')).toEqual(['legis.file']);
    expect(registry.handler('legis.file')).toMatchObject({ group: 'congress', phase: 'members', bucket: 'unitedstates.github.io' });
    expect(registry.phase('congress', 'members').enqueue).toBeTypeOf('function');
    for (const source of ['legis.members', 'legis.committees', 'legis.subcommittees', 'legis.assignments']) {
      expect(registry.checksFor(source).map((c) => c.name)).toEqual([source]);
    }
    expect(registry.group('congress').sources).toEqual(['legis', 'house.clerk', 'senate.lis']);
  });

  it('production: the votes phase arms vote.house and vote.senate (batch 10); link is a step; the vote-type map is prepared', () => {
    expect(registry.kindsOf('congress', 'votes')).toEqual(['vote.house', 'vote.senate']);
    expect(registry.handler('vote.house')).toMatchObject({
      group: 'congress', phase: 'votes', bucket: 'clerk.house.gov', batch: 10, leaseSeconds: 720,
    });
    expect(registry.handler('vote.senate')).toMatchObject({
      group: 'congress', phase: 'votes', bucket: 'senate.gov', batch: 10, leaseSeconds: 720,
    });
    expect(registry.phase('congress', 'votes').enqueue).toBeTypeOf('function');
    expect(registry.phase('congress', 'link').step).toBeTypeOf('function');
    expect(registry.group('congress').prepare).toBeTypeOf('function');
    // Every manifest roll stored, and every one with a vote type (the unmapped-vote-types assertion).
    expect(registry.checksFor('house.clerk.rolls').map((c) => c.name)).toEqual(['house.clerk.rolls', 'house.clerk.unmapped_vote_types']);
    expect(registry.checksFor('senate.lis.votes').map((c) => c.name)).toEqual(['senate.lis.votes', 'senate.lis.unmapped_vote_types']);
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

  it('production: every kind names a defined group (or kindGroup) and one of its phases', () => {
    expect(() => registry.validate()).not.toThrow();
  });

  it('validate() rejects a kind whose group or phase does not resolve', () => {
    const r = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
    r.defineGroup({ name: 'it.congress', phases: [{ name: 'members' }, { name: 'votes' }, { name: 'assert' }] });
    r.defineGroup({ name: 'fec-2924', kindGroup: 'it.fec', phases: [{ name: 'small' }, { name: 'assert' }] });
    r.defineGroup({ name: 'fec-2926', kindGroup: 'it.fec', phases: [{ name: 'small' }, { name: 'assert' }] });
    r.registerKind(handler('it.vote.house', 'it.congress', 'votes'));
    r.registerKind(handler('it.fec.file', 'it.fec', 'small'));
    expect(() => r.validate()).not.toThrow(); // the built-in '*' kinds and a kindGroup resolve

    const typo = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
    typo.defineGroup({ name: 'it.congress', phases: [{ name: 'members' }, { name: 'votes' }, { name: 'assert' }] });
    typo.registerKind(handler('it.vote.house', 'it.congress', 'vote'));
    expect(() => typo.validate()).toThrow('kind it.vote.house: group it.congress has no phase vote (phases: members, votes, assert)');

    const orphan = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
    orphan.defineGroup({ name: 'fec-2924', kindGroup: 'it.fec', phases: [{ name: 'small' }, { name: 'assert' }] });
    orphan.registerKind(handler('it.fec.file', 'fec-2924', 'small')); // the group's name, not its kindGroup
    expect(() => orphan.validate()).toThrow('kind it.fec.file: no group runs kinds of group fec-2924');

    // Every group sharing a kindGroup must declare the phase.
    const uneven = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
    uneven.defineGroup({ name: 'fec-2924', kindGroup: 'it.fec', phases: [{ name: 'small' }, { name: 'loads' }, { name: 'assert' }] });
    uneven.defineGroup({ name: 'fec-2926', kindGroup: 'it.fec', phases: [{ name: 'small' }, { name: 'assert' }] });
    uneven.registerKind(handler('it.fec.part.load', 'it.fec', 'loads'));
    expect(() => uneven.validate()).toThrow('kind it.fec.part.load: group fec-2926 has no phase loads (phases: small, assert)');
  });

  it('validate() requires every group to end with the assert phase, noManifests or not', () => {
    const cases: [string, Parameters<Registry['defineGroup']>[0]][] = [
      ['files', { name: 'it.geo', phases: [{ name: 'files' }] }],
      ['assert, files', { name: 'it.geo', phases: [{ name: 'assert' }, { name: 'files' }] }],
      ['files', { name: 'it.geo', noManifests: true, phases: [{ name: 'files' }] }],
    ];
    for (const [phases, group] of cases) {
      const r = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
      r.defineGroup(group);
      expect(() => r.validate()).toThrow(`group it.geo must end with the 'assert' phase (phases: ${phases})`);
    }
    const ok = new Registry({ stepKind: 'it.step', assertKind: 'it.assert' });
    ok.defineGroup({ name: 'it.geo', noManifests: true, phases: [{ name: 'files' }, { name: 'assert' }] });
    expect(() => ok.validate()).not.toThrow();
  });

  it('an unknown group names the known groups', () => {
    expect(() => registry.group('fec-2026')).toThrow(UnknownGroupError);
    expect(() => registry.group('fec-2026')).toThrow('unknown group "fec-2026"; known groups: congress');
  });
});
