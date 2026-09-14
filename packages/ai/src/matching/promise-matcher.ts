import { query, createLogger } from '@democracy-watch/shared';
import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';

const logger = createLogger('promise-matcher');

export interface MatchResult {
  promiseId: string;
  billId: string;
  rollCallId?: string;
  alignmentScore: number;
  explanation: string;
  confidence: number;
}

export class PromiseMatcher {
  private bedrockClient: BedrockRuntimeClient;

  constructor(region: string = 'us-east-1') {
    this.bedrockClient = new BedrockRuntimeClient({ region });
  }

  /**
   * Find bills related to a promise using pgvector cosine similarity
   */
  async findRelatedBills(
    promiseId: string,
    options: { limit?: number; minSimilarity?: number } = {}
  ): Promise<Array<{ billId: string; title: string; similarity: number }>> {
    const { limit = 10, minSimilarity = 0.3 } = options;

    const results = await query<{ bill_id: string; title: string; similarity: number }>(
      `SELECT
        be.bill_id,
        b.title,
        1 - (be.embedding <=> p.embedding) as similarity
       FROM voting.bill_embeddings be
       JOIN voting.bills b ON b.id = be.bill_id
       JOIN promises.promises p ON p.id = $1
       WHERE p.embedding IS NOT NULL
         AND (1 - (be.embedding <=> p.embedding)) >= $2
       ORDER BY be.embedding <=> p.embedding
       LIMIT $3`,
      [promiseId, minSimilarity, limit]
    );

    return results.map((r) => ({
      billId: r.bill_id,
      title: r.title,
      similarity: r.similarity,
    }));
  }

  /**
   * Score alignment between a promise and a bill using Claude
   */
  async scoreAlignment(
    promiseText: string,
    billTitle: string,
    billSummary: string | null,
    memberVotePosition: string | null
  ): Promise<{ score: number; explanation: string; confidence: number }> {
    const prompt = `Analyze the alignment between this campaign promise and congressional bill.

Promise: "${promiseText}"

Bill: "${billTitle}"
${billSummary ? `Summary: "${billSummary}"` : ''}
${memberVotePosition ? `Member voted: ${memberVotePosition}` : ''}

Rate the alignment from -1 to 1:
- 1.0 = Perfectly aligned (vote supports the promise)
- 0.5 = Partially aligned
- 0.0 = Unrelated
- -0.5 = Partially contradicts
- -1.0 = Directly contradicts the promise

Respond ONLY with JSON: {"score":0.0,"explanation":"brief reason","confidence":0.9}`;

    try {
      const command = new InvokeModelCommand({
        modelId: 'anthropic.claude-3-haiku-20240307-v1:0',
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({
          anthropic_version: 'bedrock-2023-05-31',
          max_tokens: 200,
          messages: [{ role: 'user', content: prompt }],
        }),
      });

      const response = await this.bedrockClient.send(command);
      const body = JSON.parse(new TextDecoder().decode(response.body));
      const text = body.content?.[0]?.text || '';

      const jsonMatch = text.match(/\{[^}]+\}/);
      if (!jsonMatch) {
        return { score: 0, explanation: 'Could not parse response', confidence: 0.3 };
      }

      const parsed = JSON.parse(jsonMatch[0]);
      return {
        score: Math.max(-1, Math.min(1, parsed.score || 0)),
        explanation: parsed.explanation || '',
        confidence: parsed.confidence || 0.5,
      };
    } catch (error) {
      logger.error({ error }, 'Alignment scoring failed');
      return { score: 0, explanation: 'Scoring failed', confidence: 0 };
    }
  }
}
