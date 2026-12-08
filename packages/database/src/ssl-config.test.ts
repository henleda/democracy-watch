import { describe, expect, it } from 'vitest';
import { sslConfigFromUrl } from './ssl-config';

const readCa = (path: string) => `CA(${path})`;

describe('sslConfigFromUrl', () => {
  it('disables TLS when the URL has no sslmode (local and CI Postgres)', () => {
    expect(sslConfigFromUrl('postgres://u:p@localhost:5432/db', readCa)).toBe(false);
  });

  it('disables TLS for sslmode=disable', () => {
    expect(sslConfigFromUrl('postgres://u:p@localhost/db?sslmode=disable', readCa)).toBe(false);
  });

  it('requires TLS without verification for sslmode=require', () => {
    expect(sslConfigFromUrl('postgres://u:p@h/db?sslmode=require', readCa)).toEqual({
      rejectUnauthorized: false,
    });
  });

  it('verifies against the CA bundle for sslmode=verify-full', () => {
    expect(
      sslConfigFromUrl('postgres://u:p@h/db?sslmode=verify-full&sslrootcert=/tmp/rds.pem', readCa),
    ).toEqual({ rejectUnauthorized: true, ca: 'CA(/tmp/rds.pem)' });
  });

  it('refuses verify-full without a CA path rather than silently downgrading', () => {
    expect(() => sslConfigFromUrl('postgres://u:p@h/db?sslmode=verify-full', readCa)).toThrow(
      /sslrootcert/,
    );
  });

  it('rejects an unknown sslmode instead of guessing', () => {
    expect(() => sslConfigFromUrl('postgres://u:p@h/db?sslmode=prefer', readCa)).toThrow(
      /Unsupported sslmode: prefer/,
    );
  });
});
