import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('bedrock-embeddings');

export class BedrockEmbeddings {
  private client: BedrockRuntimeClient;
  private modelId = 'amazon.titan-embed-text-v2:0';

  constructor(region: string = 'us-east-1') {
    this.client = new BedrockRuntimeClient({ region });
  }

  async generateEmbedding(text: string): Promise<number[]> {
    const command = new InvokeModelCommand({
      modelId: this.modelId,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({
        inputText: text.substring(0, 8000), // Titan has ~8K char limit
        dimensions: 1024,
      }),
    });

    const response = await this.client.send(command);
    const body = JSON.parse(new TextDecoder().decode(response.body));

    if (!body.embedding || !Array.isArray(body.embedding)) {
      throw new Error('Invalid embedding response from Bedrock');
    }

    return body.embedding;
  }

  async generateBatchEmbeddings(texts: string[]): Promise<number[][]> {
    const results: number[][] = [];

    for (const text of texts) {
      try {
        const embedding = await this.generateEmbedding(text);
        results.push(embedding);
      } catch (error) {
        logger.error({ error, textLength: text.length }, 'Failed to generate embedding');
        results.push([]);
      }
    }

    return results;
  }
}
