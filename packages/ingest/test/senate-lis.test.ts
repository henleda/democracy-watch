import { describe, expect, it } from 'vitest';
import { documentRef, parseSenateMenu, parseSenateVote, SenateParseError, voteDateTime } from '../src/parse/senate-lis';
import { normalizeQuestion, VOTE_TYPE_MAP } from '../src/vote-types';
import menuText from './fixtures/www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_119_2.xml?raw';
import tieText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1181/vote_118_1_00030.xml?raw';
import ninetyNineText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1181/vote_118_1_00244.xml?raw';
import amendmentText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1181/vote_118_1_00283.xml?raw';
import impeachmentText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1171/vote_117_1_00059.xml?raw';
import nominationText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00001.xml?raw';
import clotureText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00297.xml?raw';
import enBlocText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_00225.xml?raw';
import missingText from './fixtures/www.senate.gov/legislative/LIS/roll_call_votes/vote1192/vote_119_2_09999.xml?raw';

const bytes = (text: string) => new TextEncoder().encode(text);
const parse = (text: string) => parseSenateVote(bytes(text));
const refused = (text: string) => {
  try {
    parse(text);
  } catch (e) {
    expect(e).toBeInstanceOf(SenateParseError);
    return (e as Error).message;
  }
  throw new Error('parsed');
};

describe('the Senate vote parser', () => {
  it('a nomination (119/2 vote 1): every field, members by lis_member_id', () => {
    const v = parse(nominationText);
    expect({ ...v, votes: undefined }).toEqual({
      congress: 119, session: 2, voteNumber: 1, voteDate: '2026-01-05', voteTime: '17:31',
      voteQuestion: 'On the Nomination', voteResult: 'Nomination Confirmed', majorityRequirement: '1/2',
      documentRef: '119/pn/12-1', totals: { yea: 50, nay: 35, present: 0, absent: 15, sum: 100 }, members: 100,
      votes: undefined,
    });
    expect(v.votes).toHaveLength(100);
    expect(v.votes[0]).toEqual({ lis: 'S428', position: 'Nay', positionRaw: 'Nay', party: 'D' });
    expect(v.votes.find((r) => r.lis === 'S317')).toEqual({ lis: 'S317', position: 'Not Voting', positionRaw: 'Not Voting', party: 'R' });
    expect(VOTE_TYPE_MAP.senate[normalizeQuestion(v.voteQuestion)]).toBe('nomination');
  });

  it('a cloture vote (119/2 vote 297, on a nomination: a simple majority), mapped as cloture', () => {
    const v = parse(clotureText);
    expect(v).toMatchObject({
      congress: 119, session: 2, voteNumber: 297, voteDate: '2026-12-08', voteQuestion: 'On the Cloture Motion',
      majorityRequirement: '1/2', documentRef: '119/pn/1272-16',
    });
    expect(v.totals.sum).toBe(v.members);
    expect(VOTE_TYPE_MAP.senate[normalizeQuestion(v.voteQuestion)]).toBe('cloture');
  });

  it('a 99-member vote (118/1 vote 244): 99 members, the count block sums to 99 (never assume 100)', () => {
    const v = parse(ninetyNineText);
    expect(v.members).toBe(99);
    expect(v.votes).toHaveLength(99);
    expect(v.totals).toEqual({ yea: 82, nay: 8, present: 0, absent: 9, sum: 99 });
  });

  it('an article of impeachment (117/1 vote 59): Guilty and Not Guilty, counted as yeas and nays', () => {
    const v = parse(impeachmentText);
    const positions = new Map<string, number>();
    for (const r of v.votes) positions.set(`${r.positionRaw}/${r.position}`, (positions.get(`${r.positionRaw}/${r.position}`) ?? 0) + 1);
    expect(Object.fromEntries(positions)).toEqual({ 'Guilty/Guilty': 57, 'Not Guilty/Not Guilty': 43 });
    expect(v.totals).toEqual({ yea: 57, nay: 43, present: 0, absent: 0, sum: 100 });
    expect(v.majorityRequirement).toBe('2/3');
    expect(VOTE_TYPE_MAP.senate[normalizeQuestion(v.voteQuestion)]).toBe('conviction');
  });

  it('an amendment vote (118/1 vote 283) refers to the measure it amends: S.Amdt. with no number → 118/hr/4366', () => {
    const v = parse(amendmentText);
    expect(v).toMatchObject({ voteQuestion: 'On the Amendment', majorityRequirement: '3/5', documentRef: '118/hr/4366' });
  });

  it('a tie broken by the Vice President (118/1 vote 30): the VP is no member row and not in the count', () => {
    const v = parse(tieText);
    expect(v.totals).toEqual({ yea: 48, nay: 48, present: 0, absent: 4, sum: 100 });
    expect(v.members).toBe(100);
    expect(v.voteResult).toBe('Nomination Confirmed');
  });

  it('an en-bloc confirmation (119/2 vote 225) is one vote', () => {
    const v = parse(enBlocText);
    expect(v).toMatchObject({ voteNumber: 225, voteQuestion: 'On the Nomination' });
    expect(v.totals.sum).toBe(v.members);
  });

  it('the 301 body of a missing vote is not a vote', () => {
    expect(refused(missingText)).toMatch(/not well-formed XML|no <roll_call_vote> element/);
  });

  it('refuses what it cannot read, never guessing', () => {
    const cases: [string, string][] = [
      [nominationText.replace('<lis_member_id>S354</lis_member_id>', '<lis_member_id>S428</lis_member_id>'), 'members list S428 twice'],
      [nominationText.replace('<lis_member_id>S354</lis_member_id>', '<lis_member_id/>'), 'member 2 has no lis_member_id'],
      [nominationText.replace(/<question>[^<]*<\/question>/, '<question/>'), 'no question'],
      [nominationText.replace(/<vote_date>[^<]*<\/vote_date>/, '<vote_date>2026-01-05</vote_date>'), 'vote_date is not "Month D, YYYY, HH:MM AM": "2026-01-05"'],
      [nominationText.replace('January 5, 2026', 'February 30, 2026'), 'not a calendar date: "February 30, 2026,  05:31 PM"'],
      [nominationText.replace('05:31 PM', '13:31 PM'), 'vote_date\'s time is not a time of day: "January 5, 2026,  13:31 PM"'],
      [nominationText.replace('<document_type>PN</document_type>', '<document_type>H.Amdt.</document_type>'), 'document type is not known: "H.Amdt."'],
      [nominationText.replace('<document_number>12-1</document_number>', '<document_number/>'), 'document number is not a number: ""'],
      [nominationText.replace('<vote_result>Nomination Confirmed</vote_result>', `<vote_result>${'x'.repeat(51)}</vote_result>`), 'vote_result is longer than 50 characters'],
      [nominationText.replace('<yeas>50</yeas>', '<yeas>5O</yeas>'), 'count yeas is not a number: "5O"'],
      [nominationText.replace('<vote_number>1</vote_number>', '<vote_number>99999999999</vote_number>'), 'vote_number is out of range: 99999999999'],
      [nominationText.replace('<session>2</session>', '<session>3</session>'), 'session is neither 1 nor 2: "3"'],
      [nominationText.replace('<vote_cast>Nay</vote_cast>', '<vote_cast/>'), 'member S428 has no vote_cast'],
      [nominationText.replace('<party>D</party>', '<party/>'), 'member S428 has no party'],
      // A NUL byte in the body (the parser keeps it): text columns refuse U+0000.
      [nominationText.replace('<vote_cast>Nay</vote_cast>', '<vote_cast>N\u0000ay</vote_cast>'), 'member S428\'s vote_cast contains U+0000'],
      [amendmentText.replace(/<amendment_to_document_number>[^<]*</, '<amendment_to_document_number><'), 'an amendment vote names no amended measure: ""'],
    ];
    for (const [text, message] of cases) expect(refused(text), message).toBe(message);
  });

  it('a vote_cast it does not know is Other, kept as printed', () => {
    const v = parse(nominationText.replace('<vote_cast>Nay</vote_cast>', '<vote_cast>Present, Giving Live Pair</vote_cast>'));
    expect(v.votes[0]).toEqual({ lis: 'S428', position: 'Other', positionRaw: 'Present, Giving Live Pair', party: 'D' });
  });

  it('vote_date: a 12-hour clock, and a date with no time', () => {
    expect(voteDateTime('March 1, 2025,  12:05 AM')).toEqual({ date: '2025-03-01', time: '00:05' });
    expect(voteDateTime('March 1, 2025,  12:05 PM')).toEqual({ date: '2025-03-01', time: '12:05' });
    expect(voteDateTime('March 1, 2025,  01:59 PM')).toEqual({ date: '2025-03-01', time: '13:59' });
    expect(voteDateTime('March 1, 2025')).toEqual({ date: '2025-03-01', time: null });
  });

  it('document_ref: the document congress, not the vote\'s; no document is null', () => {
    expect(documentRef({ document_congress: '117', document_type: 'Treaty Doc.', document_number: '1' }, undefined, 118)).toBe('117/treatydoc/1');
    expect(documentRef({ document_congress: '', document_type: 'S.J.Res.', document_number: '012' }, undefined, 118)).toBe('118/sjres/12');
    expect(documentRef({ document_congress: '118', document_type: '', document_number: '' }, undefined, 118)).toBeNull();
    expect(documentRef(undefined, undefined, 118)).toBeNull();
  });
});

describe('the Senate vote menu', () => {
  it('vote_menu_119_2: 299 votes, numbers 1..299, dated with the menu\'s year; an en-bloc entry is one vote', () => {
    const menu = parseSenateMenu(bytes(menuText));
    expect({ congress: menu.congress, session: menu.session, congressYear: menu.congressYear }).toEqual({
      congress: 119, session: 2, congressYear: 2026,
    });
    expect(menu.votes).toHaveLength(299);
    expect(menu.votes.map((v) => v.voteNumber).sort((a, b) => a - b)).toEqual(Array.from({ length: 299 }, (_, i) => i + 1));
    expect(menu.votes[0]).toEqual({ voteNumber: 299, voteDate: '2026-12-09' });
    expect(menu.votes.at(-1)).toEqual({ voteNumber: 1, voteDate: '2026-01-05' });
    // Vote 225 lists its confirmations as <en_bloc><matter>…, each with its own question: still one vote.
    expect(menuText).toMatch(/<vote_number>00225<\/vote_number>[\s\S]*?<en_bloc>/);
    expect(menu.votes.filter((v) => v.voteNumber === 225)).toEqual([{ voteNumber: 225, voteDate: expect.stringMatching(/^2026-/) }]);
  });

  it('a menu listing one vote (a session\'s first day) still gives a list; one listing none gives an empty one', () => {
    // The real menu with only its vote 1 kept (mechanically: every other <vote> entry removed), then with none.
    const keep = (n: number) => menuText.replace(/\s*<vote>\s*<vote_number>(\d+)<\/vote_number>[\s\S]*?<\/vote>/g, (b, v: string) => (Number(v) <= n ? b : ''));
    expect(parseSenateMenu(bytes(keep(1))).votes).toEqual([{ voteNumber: 1, voteDate: '2026-01-05' }]);
    expect(parseSenateMenu(bytes(keep(0))).votes).toEqual([]);
    // A one-member vote likewise.
    const one = nominationText.replace(/<\/member>[\s\S]*<\/members>/, '</member>\n  </members>');
    expect(parse(one).votes).toEqual([{ lis: 'S428', position: 'Nay', positionRaw: 'Nay', party: 'D' }]);
  });

  it('refuses a duplicate vote number, a date it cannot read, and a document that is not a menu', () => {
    const twice = menuText.replace('<vote_number>00298</vote_number>', '<vote_number>00299</vote_number>');
    expect(() => parseSenateMenu(bytes(twice))).toThrow('menu lists vote 299 twice');
    expect(() => parseSenateMenu(bytes(menuText.replace('<vote_date>09-Dec</vote_date>', '<vote_date>31-Feb</vote_date>'))))
      .toThrow('not a calendar date: "31-Feb"');
    expect(() => parseSenateMenu(bytes(nominationText))).toThrow('no <vote_summary> element');
  });
});
