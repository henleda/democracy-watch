import { BedrockRuntimeClient, InvokeModelCommand } from '@aws-sdk/client-bedrock-runtime';
import { createLogger } from '@democracy-watch/shared';

const logger = createLogger('bedrock-classifier');

export interface ClassificationRequest {
  employer: string;
  occupation: string;
}

export interface ClassificationResponse {
  industryCode: string;
  industryName: string;
  confidence: number;
}

const CLASSIFICATION_PROMPT = `You are an expert at classifying political campaign contributions by industry sector.

Given a contributor's employer and occupation, classify them into the most appropriate industry using OpenSecrets industry codes.

Common industry codes:
- A0000: Agriculture
- B0000: Communications/Electronics
- C0000: Construction
- D0000: Defense
- E0000: Energy/Natural Resources
- F0000: Finance/Insurance/Real Estate
- F5100: Real Estate
- H0000: Health
- H0100: Health Professionals
- K1000: Lawyers/Law Firms
- K2000: Business Services
- L0000: Transportation
- M0000: Labor
- N0000: Ideology/Single-Issue
- P0000: Education
- Q0000: Government
- W0000: Other

Respond ONLY with valid JSON in this exact format:
{"industryCode":"CODE","industryName":"Name","confidence":0.9}`;

export class BedrockClassifier {
  private client: BedrockRuntimeClient;
  private modelId = 'anthropic.claude-3-haiku-20240307-v1:0';

  constructor(region: string = 'us-east-1') {
    this.client = new BedrockRuntimeClient({ region });
  }

  async classifyBatch(
    requests: ClassificationRequest[]
  ): Promise<(ClassificationResponse | null)[]> {
    const results: (ClassificationResponse | null)[] = [];

    // Process in batches of 50 to manage rate limits
    const batchSize = 50;
    for (let i = 0; i < requests.length; i += batchSize) {
      const batch = requests.slice(i, i + batchSize);

      const batchPromises = batch.map((req) => this.classifySingle(req));
      const batchResults = await Promise.allSettled(batchPromises);

      for (const result of batchResults) {
        if (result.status === 'fulfilled') {
          results.push(result.value);
        } else {
          logger.error({ error: result.reason }, 'Classification failed');
          results.push(null);
        }
      }

      if (i + batchSize < requests.length) {
        // Small delay between batches
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }

    return results;
  }

  async classifySingle(request: ClassificationRequest): Promise<ClassificationResponse | null> {
    try {
      const userMessage = `Employer: ${request.employer}\nOccupation: ${request.occupation}`;

      const command = new InvokeModelCommand({
        modelId: this.modelId,
        contentType: 'application/json',
        accept: 'application/json',
        body: JSON.stringify({
          anthropic_version: 'bedrock-2023-05-31',
          max_tokens: 100,
          messages: [
            {
              role: 'user',
              content: `${CLASSIFICATION_PROMPT}\n\n${userMessage}`,
            },
          ],
        }),
      });

      const response = await this.client.send(command);
      const responseBody = JSON.parse(new TextDecoder().decode(response.body));

      const content = responseBody.content?.[0]?.text;
      if (!content) return null;

      // Extract JSON from response
      const jsonMatch = content.match(/\{[^}]+\}/);
      if (!jsonMatch) return null;

      const parsed = JSON.parse(jsonMatch[0]);
      return {
        industryCode: parsed.industryCode || 'W0000',
        industryName: parsed.industryName || 'Other',
        confidence: parsed.confidence || 0.5,
      };
    } catch (error) {
      logger.error({ error, request }, 'Bedrock classification failed');
      return null;
    }
  }
}
