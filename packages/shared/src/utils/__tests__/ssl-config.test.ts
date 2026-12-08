import { describe, expect, it } from 'vitest';
import { pgConfigFromUrl, sslConfigFromUrl } from '../ssl-config';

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

describe('pgConfigFromUrl', () => {
  it('splits the URL into pg fields', () => {
    expect(pgConfigFromUrl('postgres://dw:secret@db.example:6543/democracy_watch', readCa)).toEqual({
      host: 'db.example',
      port: 6543,
      database: 'democracy_watch',
      user: 'dw',
      password: 'secret',
      ssl: false,
    });
  });

  it('defaults the port to 5432', () => {
    expect(pgConfigFromUrl('postgres://u:p@h/db', readCa).port).toBe(5432);
  });

  it('percent-decodes the user, password and database (RDS passwords contain reserved characters)', () => {
    const cfg = pgConfigFromUrl('postgres://app%40dw:p%40ss%2Fw%3Ard@h/my%20db', readCa);
    expect(cfg.user).toBe('app@dw');
    expect(cfg.password).toBe('p@ss/w:rd');
    expect(cfg.database).toBe('my db');
  });

  it('takes TLS settings from sslmode and never hands pg a connectionString it would re-parse', () => {
    const cfg = pgConfigFromUrl('postgres://u:p@h/db?sslmode=verify-full&sslrootcert=/tmp/rds.pem', readCa);
    expect(cfg.ssl).toEqual({ rejectUnauthorized: true, ca: 'CA(/tmp/rds.pem)' });
    expect(cfg).not.toHaveProperty('connectionString');
  });
});
