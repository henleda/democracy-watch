import { createLogger, getApiKey } from '@democracy-watch/shared';

const logger = createLogger('google-civic-client');

const CIVIC_API_URL = 'https://www.googleapis.com/civicinfo/v2/representatives';

export interface CivicDistrictResult {
  stateCode: string;
  districtNumber: string;
}

interface CivicApiResponse {
  divisions?: Record<string, { name: string }>;
  error?: { message: string; code: number };
}

export class GoogleCivicClient {
  private apiKey: string;

  private constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  static async create(): Promise<GoogleCivicClient | null> {
    const secretArn = process.env.GOOGLE_CIVIC_API_KEY_ARN;
    if (!secretArn) {
      logger.warn('GOOGLE_CIVIC_API_KEY_ARN not configured, address confirmation will be disabled');
      return null;
    }

    try {
      const apiKey = await getApiKey(secretArn);
      return new GoogleCivicClient(apiKey);
    } catch (error) {
      logger.error({ error }, 'Failed to fetch Google Civic API key from Secrets Manager');
      return null;
    }
  }

  async getDistrictByAddress(
    address: string,
    city: string,
    state: string,
    zipCode: string
  ): Promise<CivicDistrictResult | null> {
    const fullAddress = `${address}, ${city}, ${state} ${zipCode}`;

    const url = new URL(CIVIC_API_URL);
    url.searchParams.set('address', fullAddress);
    url.searchParams.set('key', this.apiKey);
    url.searchParams.set('roles', 'legislatorLowerBody');

    logger.debug({ fullAddress }, 'Querying Google Civic API');

    try {
      const response = await fetch(url.toString());

      if (!response.ok) {
        logger.error({ status: response.status }, 'Google Civic API request failed');
        return null;
      }

      const data = (await response.json()) as CivicApiResponse;

      if (data.error) {
        logger.error({ error: data.error }, 'Google Civic API returned error');
        return null;
      }

      return this.parseDistrict(data, state);
    } catch (error) {
      logger.error({ error }, 'Google Civic API request error');
      return null;
    }
  }

  private parseDistrict(data: CivicApiResponse, state: string): CivicDistrictResult | null {
    // Division keys look like: ocd-division/country:us/state:tx/cd:21
    for (const divisionKey of Object.keys(data.divisions || {})) {
      const cdMatch = divisionKey.match(/\/cd:(\d+)$/);
      if (cdMatch) {
        const num = cdMatch[1].padStart(2, '0');
        return {
          stateCode: state.toUpperCase(),
          districtNumber: num,
        };
      }
    }

    // Handle at-large districts (state-level division with no /cd:)
    for (const divisionKey of Object.keys(data.divisions || {})) {
      const stateMatch = divisionKey.match(/\/state:(\w+)$/);
      if (stateMatch && !divisionKey.includes('/cd:')) {
        return {
          stateCode: stateMatch[1].toUpperCase(),
          districtNumber: 'AL',
        };
      }
    }

    logger.debug('No congressional district found in Civic API response');
    return null;
  }
}
