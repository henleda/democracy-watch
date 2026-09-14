import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock pg before importing
vi.mock('pg', () => {
  const mockQuery = vi.fn();
  const mockEnd = vi.fn();
  const mockOn = vi.fn();

  return {
    Pool: vi.fn(() => ({
      query: mockQuery,
      end: mockEnd,
      on: mockOn,
    })),
    __mockQuery: mockQuery,
    __mockEnd: mockEnd,
  };
});

// Mock secrets
vi.mock('../secrets', () => ({
  getDatabaseCredentials: vi.fn().mockResolvedValue({
    host: 'localhost',
    port: 5432,
    database: 'test_db',
    username: 'test_user',
    password: 'test_pass',
  }),
}));

describe('database utilities', () => {
  beforeEach(async () => {
    vi.resetModules();
  });

  it('query returns rows from database', async () => {
    const pg = await import('pg');
    const mockQuery = (pg as any).__mockQuery;
    mockQuery.mockResolvedValueOnce({ rows: [{ id: '1', name: 'test' }] });

    const { query } = await import('../database');
    const result = await query('SELECT * FROM test WHERE id = $1', ['1']);

    expect(result).toEqual([{ id: '1', name: 'test' }]);
    expect(mockQuery).toHaveBeenCalledWith('SELECT * FROM test WHERE id = $1', ['1']);
  });

  it('queryOne returns first row or null', async () => {
    const pg = await import('pg');
    const mockQuery = (pg as any).__mockQuery;
    mockQuery.mockResolvedValueOnce({ rows: [{ id: '1' }] });

    const { queryOne } = await import('../database');
    const result = await queryOne('SELECT * FROM test WHERE id = $1', ['1']);

    expect(result).toEqual({ id: '1' });
  });

  it('queryOne returns null when no rows', async () => {
    const pg = await import('pg');
    const mockQuery = (pg as any).__mockQuery;
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const { queryOne } = await import('../database');
    const result = await queryOne('SELECT * FROM test WHERE id = $1', ['1']);

    expect(result).toBeNull();
  });

  it('closePool ends the connection pool', async () => {
    const pg = await import('pg');
    const mockEnd = (pg as any).__mockEnd;
    const mockQuery = (pg as any).__mockQuery;
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const { query, closePool } = await import('../database');
    // Initialize pool
    await query('SELECT 1');
    // Close it
    await closePool();

    expect(mockEnd).toHaveBeenCalled();
  });
});
