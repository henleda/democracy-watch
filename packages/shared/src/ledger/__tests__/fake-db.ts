import type { Queryable } from '../types';

/**
 * A fake Queryable for unit tests. `rowsFor` returns (or resolves to) the rows the statement yields; tests
 * usually pass a vi.fn() so they can set those rows and read back the SQL and params each statement was sent.
 */
export function fakeDb(
  rowsFor: (text: string, params?: unknown[]) => unknown[] | undefined | Promise<unknown[] | undefined>
): Queryable {
  return {
    query: async (text: string, params?: unknown[]) => {
      const rows = ((await rowsFor(text, params)) ?? []) as Record<string, unknown>[];
      return { rows, rowCount: rows.length };
    },
  } as Queryable;
}
