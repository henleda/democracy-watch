import { errorClass, type LedgerLogger } from '@democracy-watch/shared/ledger';

/**
 * Structured JSON logs through console, one object per line with a fixed snake_case `event`: Workers Logs indexes
 * the fields. `base` fields (e.g. lane, workerId) go on every line.
 *
 * Never pass an error's message: it can carry connection details or a URL with a key in it. Log describeError(e).
 */
export function createLogger(base: Record<string, unknown> = {}): LedgerLogger {
  const line = (level: string, event: string, fields?: Record<string, unknown>): string =>
    JSON.stringify({ ...base, ...fields, level, event });
  return {
    info: (event, fields) => console.log(line('info', event, fields)),
    warn: (event, fields) => console.warn(line('warn', event, fields)),
    error: (event, fields) => console.error(line('error', event, fields)),
  };
}

// pg's own failures carry no SQLSTATE; a label from its fixed messages tells them apart (as edge-health does).
const KINDS: ReadonlyArray<[RegExp, string]> = [
  [/^Query read timeout$/, 'query_timeout'],
  [/^timeout expired$/, 'connect_timeout'],
  [/^Connection terminated unexpectedly$/, 'terminated'],
  [/socket/i, 'socket'],
];

/**
 * An error as log fields: its class (with SQLSTATE when it has one) and, for code-less errors, a fixed label
 * (`errorKind`, never `kind`, which names a work-item kind in the same line).
 */
export function describeError(error: unknown): { errorClass: string; errorKind?: string } {
  const cls = errorClass(error);
  if (!(error instanceof Error) || cls.includes(':')) return { errorClass: cls };
  return { errorClass: cls, errorKind: KINDS.find(([pattern]) => pattern.test(error.message))?.[1] ?? 'other' };
}
