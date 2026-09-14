/**
 * Lambda: get-representatives
 * 
 * Refactored to handle multi-district zip codes properly.
 * Returns all possible representatives when a zip code spans multiple districts.
 */

import { APIGatewayProxyHandler, APIGatewayProxyResult } from 'aws-lambda';
import { Pool } from 'pg';

// Database connection (reused across invocations)
let pool: Pool | null = null;

function getPool(): Pool {
  if (!pool) {
    pool = new Pool({
      host: process.env.DB_HOST,
      port: parseInt(process.env.DB_PORT || '5432'),
      database: process.env.DB_NAME,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
    });
  }
  return pool;
}

interface Member {
  id: string;
  bioguide_id: string;
  first_name: string;
  last_name: string;
  full_name: string;
  party: string;
  chamber: 'senate' | 'house';
  state: string;
  district_id?: string;
  district_number?: number;
  photo_url?: string;
  office_phone?: string;
  website?: string;
}

interface RepresentativesResponse {
  zip_code: string;
  state: string;
  senators: Member[];
  representatives: {
    confirmed: boolean;
    count: number;
    districts: Array<{
      district_id: string;
      member: Member;
    }>;
    message?: string;
  };
  _meta: {
    timestamp: string;
    source: string;
  };
}

// Validate zip code format
function isValidZipCode(zip: string): boolean {
  return /^\d{5}$/.test(zip);
}

// Format member response
function formatMember(row: any): Member {
  return {
    id: row.member_id || row.id,
    bioguide_id: row.bioguide_id,
    first_name: row.first_name,
    last_name: row.last_name,
    full_name: `${row.first_name} ${row.last_name}`,
    party: row.party,
    chamber: row.chamber,
    state: row.state,
    district_id: row.district_id,
    district_number: row.district_number,
    photo_url: row.photo_url,
    office_phone: row.office_phone,
    website: row.website,
  };
}

// Main handler
export const handler: APIGatewayProxyHandler = async (event): Promise<APIGatewayProxyResult> => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  try {
    // Extract zip code from query params
    const zipCode = event.queryStringParameters?.zip;

    if (!zipCode) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: 'Missing required parameter: zip',
          message: 'Please provide a 5-digit ZIP code',
        }),
      };
    }

    if (!isValidZipCode(zipCode)) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: 'Invalid ZIP code format',
          message: 'ZIP code must be exactly 5 digits',
        }),
      };
    }

    const db = getPool();

    // Query using the new function that handles multi-district zips
    const result = await db.query(
      `SELECT * FROM members.get_representatives_for_zip($1)`,
      [zipCode]
    );

    if (result.rows.length === 0) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({
          error: 'ZIP code not found',
          message: `No representatives found for ZIP code ${zipCode}. This may be an invalid or non-residential ZIP code.`,
        }),
      };
    }

    // Separate senators and house members
    const senators: Member[] = [];
    const houseMembers: Map<string, { district_id: string; member: Member }> = new Map();
    let state = '';
    let isMultiDistrict = false;

    for (const row of result.rows) {
      state = row.state;
      isMultiDistrict = row.is_multi_district_zip;

      const member = formatMember(row);

      if (row.chamber === 'senate') {
        // Avoid duplicate senators (they appear once per district in multi-district zips)
        if (!senators.find(s => s.bioguide_id === member.bioguide_id)) {
          senators.push(member);
        }
      } else if (row.chamber === 'house') {
        // Use district_id as key to dedupe
        if (!houseMembers.has(row.district_id)) {
          houseMembers.set(row.district_id, {
            district_id: row.district_id,
            member,
          });
        }
      }
    }

    // Build response
    const districts = Array.from(houseMembers.values());
    const districtCount = districts.length;

    const response: RepresentativesResponse = {
      zip_code: zipCode,
      state,
      senators,
      representatives: {
        confirmed: districtCount === 1,
        count: districtCount,
        districts,
        message: districtCount > 1 
          ? `Your ZIP code (${zipCode}) spans ${districtCount} congressional districts. Enter your street address to confirm which representative serves your exact location.`
          : undefined,
      },
      _meta: {
        timestamp: new Date().toISOString(),
        source: 'democracy.watch',
      },
    };

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify(response),
    };

  } catch (error) {
    console.error('Error in get-representatives:', error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'Internal server error',
        message: 'An error occurred while looking up representatives. Please try again.',
      }),
    };
  }
};


/**
 * Address confirmation handler
 * Uses Google Civic Info API to geocode address and return exact district
 */
export const confirmHandler: APIGatewayProxyHandler = async (event): Promise<APIGatewayProxyResult> => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  try {
    const params = event.queryStringParameters || {};
    const { address, city, state, zip } = params;

    if (!address || !city || !state || !zip) {
      return {
        statusCode: 400,
        headers,
        body: JSON.stringify({
          error: 'Missing required parameters',
          message: 'Please provide address, city, state, and zip',
        }),
      };
    }

    // Build full address string
    const fullAddress = `${address}, ${city}, ${state} ${zip}`;

    // Call Google Civic Info API
    const civicApiKey = process.env.GOOGLE_CIVIC_API_KEY;
    const civicUrl = new URL('https://www.googleapis.com/civicinfo/v2/representatives');
    civicUrl.searchParams.set('address', fullAddress);
    civicUrl.searchParams.set('key', civicApiKey!);
    civicUrl.searchParams.set('roles', 'legislatorLowerBody'); // House members only

    const civicResponse = await fetch(civicUrl.toString());
    
    if (!civicResponse.ok) {
      console.error('Civic API error:', await civicResponse.text());
      return {
        statusCode: 502,
        headers,
        body: JSON.stringify({
          error: 'Geocoding failed',
          message: 'Unable to verify address. Please check the address and try again.',
        }),
      };
    }

    const civicData = await civicResponse.json();

    // Extract congressional district from divisions
    // Division key format: ocd-division/country:us/state:tx/cd:21
    let districtId: string | null = null;
    let districtNumber: number | null = null;

    for (const divisionKey of Object.keys(civicData.divisions || {})) {
      const cdMatch = divisionKey.match(/\/cd:(\d+)$/);
      if (cdMatch) {
        districtNumber = parseInt(cdMatch[1]);
        districtId = `${state.toUpperCase()}-${districtNumber}`;
        break;
      }
      // Handle at-large districts
      if (divisionKey.includes('/state:') && !divisionKey.includes('/cd:')) {
        const stateMatch = divisionKey.match(/\/state:(\w+)$/);
        if (stateMatch) {
          districtId = `${stateMatch[1].toUpperCase()}-AL`;
          districtNumber = 0;
        }
      }
    }

    if (!districtId) {
      return {
        statusCode: 404,
        headers,
        body: JSON.stringify({
          error: 'District not found',
          message: 'Unable to determine congressional district for this address.',
        }),
      };
    }

    // Now look up the member for this district
    const db = getPool();
    const memberResult = await db.query(
      `SELECT m.*, $2 as district_id
       FROM members.members m
       WHERE m.state = $1
         AND m.chamber = 'house'
         AND (m.district = $3 OR ($3 = 0 AND m.district IS NULL))
         AND m.end_date IS NULL
       LIMIT 1`,
      [state.toUpperCase(), districtId, districtNumber]
    );

    // Also get senators
    const senatorsResult = await db.query(
      `SELECT m.*
       FROM members.members m
       WHERE m.state = $1
         AND m.chamber = 'senate'
         AND m.end_date IS NULL
       ORDER BY m.last_name`,
      [state.toUpperCase()]
    );

    const representative = memberResult.rows[0] 
      ? formatMember({ ...memberResult.rows[0], district_id: districtId })
      : null;

    const senators = senatorsResult.rows.map(row => formatMember(row));

    return {
      statusCode: 200,
      headers,
      body: JSON.stringify({
        confirmed: true,
        address_used: fullAddress,
        district_id: districtId,
        senators,
        representative,
        _meta: {
          timestamp: new Date().toISOString(),
          source: 'democracy.watch',
          geocoder: 'google_civic_info',
        },
      }),
    };

  } catch (error) {
    console.error('Error in confirm-representative:', error);

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error: 'Internal server error',
        message: 'An error occurred while confirming your representative. Please try again.',
      }),
    };
  }
};
