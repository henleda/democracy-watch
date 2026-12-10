import { describe, expect, it } from 'vitest';
import { HouseParseError, parseHouseRoll, parseLegisNum } from '../src/parse/house-clerk';
import { VOTE_TYPE_MAP } from '../src/vote-types';
import quorumText from './fixtures/clerk.house.gov/evs/2025/roll001.xml?raw';
import speakerText from './fixtures/clerk.house.gov/evs/2025/roll002.xml?raw';
import suspensionText from './fixtures/clerk.house.gov/evs/2025/roll010.xml?raw';
import fullText from './fixtures/clerk.house.gov/evs/2025/roll018.xml?raw';
import ayeNoText from './fixtures/clerk.house.gov/evs/2025/roll021.xml?raw';
import amendmentText from './fixtures/clerk.house.gov/evs/2025/roll079.xml?raw';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('House Clerk roll XML (real files)', () => {
  it('2025 roll 2, the Speaker election: candidates are Other with the name kept; totals by candidate', () => {
    const roll = parseHouseRoll(bytes(speakerText));
    const { votes, ...meta } = roll;
    expect(meta).toEqual({
      congress: 119,
      session: 1,
      rollCallNumber: 2,
      voteDate: '2025-01-03',
      voteTime: '14:33',
      voteQuestion: 'Election of the Speaker',
      voteDesc: null, // <vote-desc></vote-desc>
      voteType: 'YEA-AND-NAY',
      voteResult: 'Johnson (LA)',
      documentRef: null, // no legis-num
      totals: { yea: null, nay: null, present: 0, notVoting: 0, sum: 434 },
      recordedVotes: 434,
    });
    expect(votes).toHaveLength(434);
    expect(votes[0]).toEqual({ bioguide: 'A000370', position: 'Other', positionRaw: 'Jeffries', party: 'D' });
    expect(votes[1]).toEqual({ bioguide: 'A000055', position: 'Other', positionRaw: 'Johnson (LA)', party: 'R' });
    const tally = (raw: string) => votes.filter((v) => v.positionRaw === raw).length;
    expect([tally('Johnson (LA)'), tally('Jeffries'), tally('Emmer')]).toEqual([218, 215, 1]);
    expect(votes.every((v) => v.position === 'Other')).toBe(true);
  });

  it('2025 roll 10, a suspension vote: Yea and Not Voting, totals by vote, legis-num H R 153 → 119/hr/153', () => {
    const roll = parseHouseRoll(bytes(suspensionText));
    expect(roll).toMatchObject({
      congress: 119, session: 1, rollCallNumber: 10, voteDate: '2025-01-14', voteTime: '14:28',
      voteQuestion: 'On Motion to Suspend the Rules and Pass', voteType: '2/3 YEA-AND-NAY', voteResult: 'Passed',
      voteDesc: 'Post-Disaster Assistance Online Accountability Act', documentRef: '119/hr/153',
      totals: { yea: 426, nay: 0, present: 0, notVoting: 8, sum: 434 },
      recordedVotes: 434,
    });
    const positions = new Map<string, number>();
    for (const v of roll.votes) positions.set(`${v.position}/${v.positionRaw}`, (positions.get(`${v.position}/${v.positionRaw}`) ?? 0) + 1);
    expect(Object.fromEntries(positions)).toEqual({ 'Yea/Yea': 426, 'Not Voting/Not Voting': 8 });
    expect(new Set(roll.votes.map((v) => v.party))).toEqual(new Set(['R', 'D']));
  });
});

const tally = (votes: { position: string; positionRaw: string }[]) => {
  const counts: Record<string, number> = {};
  for (const v of votes) counts[`${v.position}/${v.positionRaw}`] = (counts[`${v.position}/${v.positionRaw}`] ?? 0) + 1;
  return counts;
};

describe('House Clerk roll XML (real files), continued', () => {
  it('2025 roll 1, the quorum call: Present and Not Voting, no measure', () => {
    const roll = parseHouseRoll(bytes(quorumText));
    expect(roll).toMatchObject({
      rollCallNumber: 1, voteDate: '2025-01-03', voteQuestion: 'Call by States', voteType: 'QUORUM', voteResult: 'Passed',
      documentRef: null, totals: { yea: 0, nay: 0, present: 433, notVoting: 2, sum: 435 }, recordedVotes: 435,
    });
    expect(tally(roll.votes)).toEqual({ 'Present/Present': 433, 'Not Voting/Not Voting': 2 });
  });

  it('2025 roll 21, a recorded vote on a special rule: Aye → Yea and No → Nay, the raw word kept, the rule\'s description', () => {
    const roll = parseHouseRoll(bytes(ayeNoText));
    expect(roll).toMatchObject({
      rollCallNumber: 21, voteQuestion: 'On Agreeing to the Resolution', voteType: 'RECORDED VOTE', documentRef: '119/hres/53',
      voteDesc: 'Providing for consideration of the bill (H.R. 471) the Fix Our Forests Act; and providing for consideration of the bill (S. 5) the Laken Riley Act',
      totals: { yea: 213, nay: 204, present: 0, notVoting: 16, sum: 433 }, recordedVotes: 433,
    });
    expect(tally(roll.votes)).toEqual({ 'Yea/Aye': 213, 'Nay/No': 204, 'Not Voting/Not Voting': 16 });
  });

  it('2025 roll 79, an amendment in the Committee of the Whole: 436 rows (delegates vote), the bill as document', () => {
    const roll = parseHouseRoll(bytes(amendmentText));
    expect(roll).toMatchObject({
      rollCallNumber: 79, voteDate: '2025-03-27', voteQuestion: 'On Agreeing to the Amendment', voteResult: 'Failed',
      documentRef: '119/hr/1048', totals: { yea: 199, nay: 214, present: 0, notVoting: 23, sum: 436 }, recordedVotes: 436,
    });
    expect(tally(roll.votes)).toEqual({ 'Yea/Aye': 199, 'Nay/No': 214, 'Not Voting/Not Voting': 23 });
  });

  it('2025 roll 18: 432 recorded votes, all of them rows', () => {
    const roll = parseHouseRoll(bytes(fullText));
    expect(roll).toMatchObject({ rollCallNumber: 18, documentRef: '119/hr/186', recordedVotes: 432, totals: { sum: 432 } });
    expect(roll.votes).toHaveLength(432);
    expect(new Set(roll.votes.map((v) => v.bioguide)).size).toBe(432);
  });

  it("each fixture's question has its vote type in the shipped map", () => {
    const codes = [speakerText, suspensionText, quorumText, ayeNoText, amendmentText, fullText].map(
      (t) => VOTE_TYPE_MAP.house[parseHouseRoll(bytes(t)).voteQuestion]
    );
    expect(codes).toEqual(['election', 'passage', 'quorum', 'passage', 'amendment', 'passage']);
  });
});

describe('legis-num → document_ref', () => {
  it('normalizes every bill and resolution type to {congress}/{type}/{number}', () => {
    expect(parseLegisNum('H R 153', 119)).toBe('119/hr/153');
    expect(parseLegisNum('H RES 5', 119)).toBe('119/hres/5');
    expect(parseLegisNum('H J RES 7', 118)).toBe('118/hjres/7');
    expect(parseLegisNum('H CON RES 14', 118)).toBe('118/hconres/14');
    expect(parseLegisNum('S 5', 119)).toBe('119/s/5');
    expect(parseLegisNum('S J RES 11', 119)).toBe('119/sjres/11');
    expect(parseLegisNum('S CON RES 7', 119)).toBe('119/sconres/7');
    expect(parseLegisNum('S RES 1', 119)).toBe('119/sres/1');
  });

  it('a roll about no measure has no document_ref; anything else unrecognised is a parse error', () => {
    expect(parseLegisNum(null, 119)).toBeNull();
    expect(parseLegisNum('', 119)).toBeNull();
    expect(parseLegisNum('QUORUM', 119)).toBeNull();
    expect(parseLegisNum('JOURNAL', 119)).toBeNull();
    expect(() => parseLegisNum('H AMDT 12', 119)).toThrow(HouseParseError);
  });
});

describe('a body it cannot parse is a HouseParseError (the item dead-letters), never a guess', () => {
  const variant = (from: string | RegExp, to: string) => bytes(suspensionText.replace(from, to));

  it('the 65-byte missing-roll body', () => {
    expect(() => parseHouseRoll(bytes('<xml>Error sanitizing file "roll999.xml". Please try again.</xml>'))).toThrow(
      /no <rollcall-vote>/
    );
  });

  it('a roll cut short (a dropped connection) is not well-formed: refused even when every member row arrived', () => {
    // Mechanically: the real 432-row roll 18 cut right after its vote data, and after its 200th recorded vote.
    const afterData = fullText.slice(0, fullText.indexOf('</vote-data>') + '</vote-data>'.length);
    let at = 0;
    for (let i = 0; i < 200; i++) at = fullText.indexOf('</recorded-vote>', at) + '</recorded-vote>'.length;
    const midData = fullText.slice(0, at);
    expect(() => parseHouseRoll(bytes(afterData))).toThrow(HouseParseError);
    expect(() => parseHouseRoll(bytes(afterData))).toThrow(/^not well-formed XML \(InvalidTag, line \d+\): Unclosed tag 'rollcall-vote'\.$/);
    expect(() => parseHouseRoll(bytes(midData))).toThrow(
      /^not well-formed XML \(InvalidXml, line \d+\): Invalid '\[ "rollcall-vote", "vote-data"\]' found\.$/
    );
    // A stray `&` is not XML either.
    expect(() => parseHouseRoll(bytes(fullText.replace('<vote-question>', '<vote-question>A & B ')))).toThrow(
      /^not well-formed XML \(InvalidChar, line \d+\)/
    );
  });

  it('an action date it cannot read: never "today"', () => {
    expect(() => parseHouseRoll(variant('<action-date>14-Jan-2025</action-date>', '<action-date>Jan 14</action-date>'))).toThrow(
      /action-date/
    );
    expect(() => parseHouseRoll(variant('<action-date>14-Jan-2025</action-date>', ''))).toThrow(/action-date/);
  });

  it('a session other than 1st or 2nd, a missing congress or roll number', () => {
    expect(() => parseHouseRoll(variant('<session>1st</session>', '<session>3rd</session>'))).toThrow(/session/);
    expect(() => parseHouseRoll(variant('<congress>119</congress>', ''))).toThrow(/congress/);
    expect(() => parseHouseRoll(variant('<rollcall-num>10</rollcall-num>', '<rollcall-num>ten</rollcall-num>'))).toThrow(
      /rollcall-num/
    );
  });

  it('a recorded vote with no bioguide or party, or the same member twice', () => {
    expect(() => parseHouseRoll(variant('name-id="A000370"', 'name-id=""'))).toThrow(/name-id/);
    expect(() => parseHouseRoll(variant('party="D" state="NC"', 'party="" state="NC"'))).toThrow(/party/);
    expect(() => parseHouseRoll(variant('name-id="A000055"', 'name-id="A000370"'))).toThrow(/A000370 twice/);
  });

  it('values the database would refuse for the whole batch are parse errors: a time of day, an integer, U+0000', () => {
    const time = (etz: string) => variant('time-etz="14:28"', `time-etz="${etz}"`);
    for (const bad of ['24:30', '23:60', '99:00', '', '2:28 PM', '14:28:00']) {
      expect(() => parseHouseRoll(time(bad)), bad).toThrow(new HouseParseError(`action-time time-etz is not a time of day: ${JSON.stringify(bad)}`));
    }
    expect(parseHouseRoll(time('0:00')).voteTime).toBe('00:00');
    expect(parseHouseRoll(time('23:59')).voteTime).toBe('23:59');
    expect(parseHouseRoll(time('7:05')).voteTime).toBe('07:05');
    // No time-etz at all is no time (null), not an error.
    expect(parseHouseRoll(variant(' time-etz="14:28"', '')).voteTime).toBeNull();
    // Postgres integer.
    expect(() => parseHouseRoll(variant('<rollcall-num>10</rollcall-num>', '<rollcall-num>2147483648</rollcall-num>')))
      .toThrow(/rollcall-num is out of range/);
    expect(() => parseHouseRoll(variant('<yea-total>426</yea-total>', '<yea-total>99999999999</yea-total>')))
      .toThrow(/yea-total is out of range/);
    // A NUL byte in the body (the parser keeps it): text columns refuse U+0000.
    expect(() => parseHouseRoll(variant('<vote-question>On Motion to Suspend the Rules and Pass</vote-question>', '<vote-question>On\u0000 Passage</vote-question>')))
      .toThrow(/vote-question contains U\+0000/);
  });

  it('a value too long for its column', () => {
    expect(() => parseHouseRoll(variant('<vote-result>Passed</vote-result>', `<vote-result>${'x'.repeat(51)}</vote-result>`))).toThrow(
      /vote-result/
    );
  });
});
