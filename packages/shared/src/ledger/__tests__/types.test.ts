import { DatabaseError } from 'pg';
import { describe, expect, it } from 'vitest';
import { errorClass } from '../types';

describe('errorClass', () => {
  it('names a node-postgres DatabaseError (whose name is "error") by its class and SQLSTATE, never its message', () => {
    const error = new DatabaseError('duplicate key value violates unique constraint "secret_idx"', 100, 'error');
    error.code = '23505';
    expect(error.name).toBe('error');
    expect(errorClass(error)).toBe('DatabaseError:23505');
  });

  it('adds a 5-character string code to any error', () => {
    expect(errorClass(Object.assign(new TypeError('x'), { code: '57P01' }))).toBe('TypeError:57P01');
  });

  it('leaves out a code that is not a 5-character string', () => {
    expect(errorClass(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))).toBe('Error');
    expect(errorClass(Object.assign(new Error('x'), { code: 23505 }))).toBe('Error');
    expect(errorClass(Object.assign(new Error('x'), { code: '2350' }))).toBe('Error');
  });

  it('keeps the name of an ordinary error', () => {
    expect(errorClass(new TypeError('postgres://user:secret@host'))).toBe('TypeError');
    expect(errorClass(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toBe('TimeoutError');
  });

  it('falls back to typeof for a non-Error throw', () => {
    expect(errorClass('a string with a secret')).toBe('string');
    expect(errorClass(undefined)).toBe('undefined');
  });
});
