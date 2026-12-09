import { describe, expect, it } from 'vitest';
import { JsonArraySplitter, JsonArrayStreamError, jsonArrayElements } from '../src/parse/json-array-stream';
import historical from './fixtures/unitedstates.github.io/congress-legislators/legislators-historical.json?raw';

/** Feed `text` to a splitter in pieces of `size` characters; every element's text, in order. */
function split(text: string, size: number): string[] {
  const s = new JsonArraySplitter();
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(...s.push(text.slice(i, i + size)));
  s.end();
  return out;
}

const CHUNK_SIZES = [...Array.from({ length: 40 }, (_, i) => i + 1), 64, 127, 4096, 1 << 20];

describe('the streaming top-level JSON array splitter', () => {
  // The real fixture, mechanically rewritten: one member's official_full gains `]`, `[`, `{`, `}`, a comma, an
  // escaped backslash and escaped quotes (the real file already has `Francisco \"Quico\" Canseco`).
  const tricky = historical.replace(
    '"official_full": "Francisco \\"Quico\\" Canseco"',
    '"official_full": "Francisco \\"Quico\\" Canseco ]}, {[ \\\\\\" ] \\u005d"'
  );

  it('the rewritten fixture really carries the hard characters inside a string', () => {
    expect(tricky).not.toBe(historical);
    const people = JSON.parse(tricky) as { name: { official_full?: string } }[];
    expect(people.map((p) => p.name.official_full)).toContain('Francisco "Quico" Canseco ]}, {[ \\" ] ]');
  });

  it('emits exactly the elements JSON.parse sees, whatever the chunking', () => {
    const expected = (JSON.parse(tricky) as unknown[]).map((e) => JSON.stringify(e));
    expect(expected).toHaveLength(10);
    for (const size of CHUNK_SIZES) {
      const got = split(tricky, size);
      expect(got.map((t) => JSON.stringify(JSON.parse(t))), `chunk size ${size}`).toEqual(expected);
    }
  });

  it('handles scalars, nested arrays and whitespace at the top level', () => {
    const text = ' \n[ 1 ,"a,]\\"[",[2,[3]] ,{"x":"}"},true,null,-1.5e3\t]\n ';
    for (const size of CHUNK_SIZES) {
      expect(split(text, size), `chunk size ${size}`).toEqual(['1', '"a,]\\"["', '[2,[3]]', '{"x":"}"}', 'true', 'null', '-1.5e3']);
    }
    expect(split('[]', 1)).toEqual([]);
    expect(split(' [ \n ] ', 2)).toEqual([]);
  });

  it('refuses input that is not one complete array', () => {
    const cases: [string, RegExp][] = [
      ['{"a": 1}', /expected '\['/],
      ['', /ended before/],
      ['[{"a": 1}', /ended before/],
      ['[{"a": "]}', /ended before/],
      ['[1, 2', /ended before/],
      ['[1] x', /after the array/],
      ['[1] [2]', /after the array/],
      ['[1 2]', /expected ',' or '\]'/],
      ['[1,]', /expected an element/],
      ['[,1]', /expected an element/],
      ['[{"a": 1}}]', /expected ',' or '\]'/],
    ];
    for (const [text, error] of cases) {
      for (const size of [1, 3, 100]) {
        expect(() => split(text, size), `${JSON.stringify(text)} in pieces of ${size}`).toThrow(error);
        expect(() => split(text, size)).toThrow(JsonArrayStreamError);
      }
    }
  });

  it('decodes bytes incrementally: a multi-byte character split across chunks survives', () => {
    // 'ú' is two bytes in UTF-8; an odd chunk size splits it.
    const text = '[{"name": "Raúl M. Grijalva"}, {"name": "Nydia M. Velázquez"}]';
    const bytes = new TextEncoder().encode(text);
    for (const size of [1, 2, 3, 5, 7, 1024]) {
      expect([...jsonArrayElements(bytes, size)].map((t) => JSON.parse(t)), `chunk size ${size}`).toEqual(JSON.parse(text));
    }
  });
});
