import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSend = vi.fn();

vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: vi.fn(() => ({ send: mockSend })),
  InvokeModelCommand: vi.fn((input) => ({ input })),
}));

vi.mock('@democracy-watch/shared', () => ({
  createLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { BedrockClassifier } from '../bedrock-client';

describe('BedrockClassifier', () => {
  let classifier: BedrockClassifier;

  beforeEach(() => {
    classifier = new BedrockClassifier();
    mockSend.mockReset();
  });

  it('classifies a single contribution', async () => {
    mockSend.mockResolvedValueOnce({
      body: new TextEncoder().encode(JSON.stringify({
        content: [{ text: '{"industryCode":"C5120","industryName":"Electronics/Technology","confidence":0.95}' }],
      })),
    });

    const result = await classifier.classifySingle({
      employer: 'Google',
      occupation: 'Software Engineer',
    });

    expect(result).not.toBeNull();
    expect(result!.industryCode).toBe('C5120');
    expect(result!.industryName).toBe('Electronics/Technology');
    expect(result!.confidence).toBe(0.95);
  });

  it('returns null on empty response', async () => {
    mockSend.mockResolvedValueOnce({
      body: new TextEncoder().encode(JSON.stringify({
        content: [{ text: '' }],
      })),
    });

    const result = await classifier.classifySingle({
      employer: 'Unknown',
      occupation: 'Unknown',
    });

    expect(result).toBeNull();
  });

  it('handles Bedrock errors gracefully', async () => {
    mockSend.mockRejectedValueOnce(new Error('Throttled'));

    const result = await classifier.classifySingle({
      employer: 'Test',
      occupation: 'Test',
    });

    expect(result).toBeNull();
  });

  it('processes batches of classifications', async () => {
    mockSend.mockResolvedValue({
      body: new TextEncoder().encode(JSON.stringify({
        content: [{ text: '{"industryCode":"F0000","industryName":"Finance","confidence":0.9}' }],
      })),
    });

    const results = await classifier.classifyBatch([
      { employer: 'Goldman Sachs', occupation: 'Analyst' },
      { employer: 'JP Morgan', occupation: 'Banker' },
    ]);

    expect(results).toHaveLength(2);
    expect(results[0]?.industryCode).toBe('F0000');
  });
});
