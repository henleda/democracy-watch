import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-secrets-manager', () => ({
  SecretsManagerClient: vi.fn(() => ({ send: mockSend })),
  GetSecretValueCommand: vi.fn((input) => ({ input })),
}));

describe('secrets utilities', () => {
  beforeEach(() => {
    vi.resetModules();
    mockSend.mockReset();
  });

  it('getSecret retrieves secret string from AWS', async () => {
    mockSend.mockResolvedValueOnce({ SecretString: 'my-secret-value' });

    const { getSecret } = await import('../secrets');
    const result = await getSecret('arn:aws:secretsmanager:us-east-1:123:secret:test');

    expect(result).toBe('my-secret-value');
  });

  it('getSecret throws when secret has no string value', async () => {
    mockSend.mockResolvedValueOnce({ SecretString: undefined });

    const { getSecret } = await import('../secrets');

    await expect(
      getSecret('arn:aws:secretsmanager:us-east-1:123:secret:empty')
    ).rejects.toThrow('has no string value');
  });

  it('getSecret caches results', async () => {
    mockSend.mockResolvedValueOnce({ SecretString: 'cached-value' });

    const { getSecret } = await import('../secrets');

    const result1 = await getSecret('arn:aws:secretsmanager:us-east-1:123:secret:cached');
    const result2 = await getSecret('arn:aws:secretsmanager:us-east-1:123:secret:cached');

    expect(result1).toBe('cached-value');
    expect(result2).toBe('cached-value');
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('getSecretJson parses JSON secret', async () => {
    mockSend.mockResolvedValueOnce({
      SecretString: JSON.stringify({ apiKey: 'test-key-123' })
    });

    const { getSecretJson } = await import('../secrets');
    const result = await getSecretJson<{ apiKey: string }>('arn:aws:secretsmanager:us-east-1:123:secret:json');

    expect(result).toEqual({ apiKey: 'test-key-123' });
  });

  it('getDatabaseCredentials reads from DATABASE_SECRET_ARN', async () => {
    process.env.DATABASE_SECRET_ARN = 'arn:aws:secretsmanager:us-east-1:123:secret:db';
    mockSend.mockResolvedValueOnce({
      SecretString: JSON.stringify({
        host: 'db.example.com',
        port: 5432,
        dbname: 'mydb',
        username: 'admin',
        password: 'secret',
      }),
    });

    const { getDatabaseCredentials } = await import('../secrets');
    const creds = await getDatabaseCredentials();

    expect(creds).toEqual({
      host: 'db.example.com',
      port: 5432,
      database: 'mydb',
      username: 'admin',
      password: 'secret',
    });

    delete process.env.DATABASE_SECRET_ARN;
  });

  it('getDatabaseCredentials throws without DATABASE_SECRET_ARN', async () => {
    delete process.env.DATABASE_SECRET_ARN;

    const { getDatabaseCredentials } = await import('../secrets');

    await expect(getDatabaseCredentials()).rejects.toThrow('DATABASE_SECRET_ARN');
  });

  it('getApiKey extracts apiKey from JSON secret', async () => {
    mockSend.mockResolvedValueOnce({
      SecretString: JSON.stringify({ apiKey: 'congress-api-key-123' }),
    });

    const { getApiKey } = await import('../secrets');
    const key = await getApiKey('arn:aws:secretsmanager:us-east-1:123:secret:api');

    expect(key).toBe('congress-api-key-123');
  });
});
