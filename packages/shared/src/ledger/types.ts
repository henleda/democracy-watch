/**
 * What the ledger needs from its host, injected so the same code runs under Node (a pg.Pool) and in workerd (a
 * per-invocation pg.Client through Hyperdrive). Nothing in src/ledger imports a module outside src/ledger or a
 * Node built-in; a test scans the import lines to keep it that way.
 */

/** Satisfied by both pg.Client and pg.Pool. */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[]
  ): Promise<{ rows: R[]; rowCount: number | null }>;
}

/** Structured events: `event` is a fixed snake_case name, `fields` its data. */
export interface LedgerLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export const silentLogger: LedgerLogger = { info() {}, warn() {}, error() {} };

/** The trailing options bag of every ledger function that logs. */
export interface LogOptions {
  /** Default: silentLogger. */
  log?: LedgerLogger;
}

/**
 * Rows typed as the caller's interface. Interfaces carry no index signature, so they don't satisfy Queryable's
 * `Record<string, unknown>` bound; the cast is confined here.
 */
export async function rowsOf<T>(db: Queryable, text: string, params?: unknown[]): Promise<T[]> {
  const result = await db.query(text, params);
  return result.rows as unknown as T[];
}

/**
 * The class of a thrown value, for logs, with its SQLSTATE when it has one: `DatabaseError:23505`. Never its
 * message: a message can carry connection details or a URL with a key in it.
 *
 * node-postgres sets a DatabaseError's `name` to the protocol's 'error', so a generic name ('error' or 'Error')
 * gives way to the constructor's. A `code` is included only when it is a 5-character string, the shape of a
 * SQLSTATE.
 */
export function errorClass(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const ctor = error.constructor?.name;
  const cls = (!error.name || error.name.toLowerCase() === 'error') && ctor ? ctor : error.name;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code.length === 5 ? `${cls}:${code}` : cls;
}
