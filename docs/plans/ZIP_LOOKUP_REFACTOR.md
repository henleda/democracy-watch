# Democracy.Watch Zip Code Lookup Refactor

## Problem Statement

The current zip code lookup returns a single House representative, but **~20% of U.S. zip codes span multiple congressional districts**. Example: Zip code 78209 (San Antonio) includes both:
- TX-21 (Chip Roy)
- TX-35 (Greg Casar)

The current implementation incorrectly returns only one representative, causing users to see the wrong congressperson.

## Solution: Progressive Disclosure Pattern

Show all possible representatives for a zip code upfront, with an optional address refinement step.

```
┌─────────────────────────────────────────────────────────────────┐
│                        CURRENT FLOW                             │
│                                                                 │
│   [Enter Zip] → API returns 1 rep → Show single rep (WRONG)    │
└─────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────┐
│                      REFACTORED FLOW                            │
│                                                                 │
│   [Enter Zip] → API returns ALL possible reps                   │
│       │                                                         │
│       ├── If 1 district in zip → Show single rep (✓ Confirmed) │
│       │                                                         │
│       └── If 2+ districts in zip:                               │
│           │                                                     │
│           ├── Show all possible reps with banner:               │
│           │   "Your zip code spans 2 congressional districts"   │
│           │                                                     │
│           └── Offer: [Enter your address for exact match]       │
│                   │                                             │
│                   └── Geocode address → Return confirmed rep    │
└─────────────────────────────────────────────────────────────────┘
```

---

## Data Source Strategy

### Primary: Census Bureau's ZIP Code Tabulation Areas (ZCTAs)

The Census Bureau publishes official ZCTA-to-Congressional District relationship files.

**Download**: https://www.census.gov/programs-surveys/geography/guidance/geo-areas/zctas.html

**Data Structure**:
```
ZCTA5 | STATE | CD118
78209 | TX    | 21
78209 | TX    | 35
```

**Pros**:
- Free, authoritative data
- Updated after redistricting
- Can be loaded into your Aurora PostgreSQL

**Cons**:
- Need to maintain/update after each Census redistricting
- Large file (~40K records)

### Secondary: Google Civic Information API (for address geocoding)

For the optional address refinement, use Google's Civic Info API:

```
GET https://www.googleapis.com/civicinfo/v2/representatives
  ?address=1234+Main+St+San+Antonio+TX+78209
  &key=YOUR_API_KEY
```

**Returns**: Exact congressional district and representative info

**Pricing**: $0.005 per request (essentially free for our volume)

### Alternative: Census Geocoder (free but slower)

```
GET https://geocoding.geo.census.gov/geocoder/geographies/address
  ?street=1234+Main+St
  &city=San+Antonio
  &state=TX
  &zip=78209
  &benchmark=Public_AR_Current
  &vintage=Current_Current
  &format=json
```

**Returns**: FIPS codes including congressional district

---

## Database Schema Changes

### New Table: `zip_to_districts`

```sql
-- In the 'members' schema
CREATE TABLE members.zip_to_districts (
  id SERIAL PRIMARY KEY,
  zip_code VARCHAR(5) NOT NULL,
  state_code VARCHAR(2) NOT NULL,
  district_number INTEGER NOT NULL,
  district_id VARCHAR(10) NOT NULL, -- e.g., "TX-21"
  
  -- Metadata
  source VARCHAR(50) DEFAULT 'census_zcta',
  effective_date DATE NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  
  UNIQUE(zip_code, district_id)
);

-- Index for fast lookups
CREATE INDEX idx_zip_to_districts_zip ON members.zip_to_districts(zip_code);

-- Example data
INSERT INTO members.zip_to_districts (zip_code, state_code, district_number, district_id, effective_date)
VALUES 
  ('78209', 'TX', 21, 'TX-21', '2023-01-03'),
  ('78209', 'TX', 35, 'TX-35', '2023-01-03');
```

### Updated Query Pattern

```sql
-- OLD: Returns single row (broken)
SELECT m.* FROM members.members m
JOIN members.districts d ON m.district_id = d.id
WHERE d.zip_codes @> ARRAY['78209'];

-- NEW: Returns all possible representatives
SELECT 
  m.*,
  z.district_id,
  CASE WHEN COUNT(*) OVER (PARTITION BY z.zip_code) > 1 
       THEN true ELSE false 
  END as multi_district_zip
FROM members.zip_to_districts z
JOIN members.members m ON z.district_id = m.district_id
WHERE z.zip_code = '78209'
  AND m.chamber = 'house'
  AND m.end_date IS NULL;  -- Current term only
```

---

## API Changes

### Current Endpoint

```
GET /api/representatives?zip=78209

Response:
{
  "senators": [...],
  "representative": { ... }  // Single object (broken)
}
```

### Refactored Endpoint

```
GET /api/representatives?zip=78209

Response:
{
  "zip_code": "78209",
  "state": "TX",
  "senators": [
    { "name": "John Cornyn", "party": "R", ... },
    { "name": "Ted Cruz", "party": "R", ... }
  ],
  "representatives": {
    "confirmed": false,  // false = zip spans multiple districts
    "count": 2,
    "districts": [
      {
        "district_id": "TX-21",
        "member": { "name": "Chip Roy", "party": "R", ... }
      },
      {
        "district_id": "TX-35", 
        "member": { "name": "Greg Casar", "party": "D", ... }
      }
    ],
    "message": "Your zip code spans 2 congressional districts. Enter your address for an exact match."
  }
}
```

### New Address Confirmation Endpoint

```
GET /api/representatives/confirm?address=1234+Main+St&city=San+Antonio&state=TX&zip=78209

Response:
{
  "confirmed": true,
  "district_id": "TX-21",
  "senators": [...],
  "representative": { "name": "Chip Roy", "party": "R", ... }
}
```

---

## Frontend Component Changes

### Updated ZipCodeSearch.tsx

```tsx
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';

export function ZipCodeSearch() {
  const [zipCode, setZipCode] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (/^\d{5}$/.test(zipCode)) {
      setIsLoading(true);
      router.push(`/zip/${zipCode}`);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="flex gap-2 max-w-md">
      <Input
        type="text"
        placeholder="Enter ZIP code"
        value={zipCode}
        onChange={(e) => setZipCode(e.target.value.replace(/\D/g, ''))}
        pattern="\d{5}"
        maxLength={5}
        className="text-lg"
        aria-label="ZIP code"
      />
      <Button type="submit" size="lg" disabled={isLoading}>
        {isLoading ? 'Finding...' : 'Find Reps'}
      </Button>
    </form>
  );
}
```

### New ZipResults.tsx (for /zip/[zipCode] page)

```tsx
'use client';

import { useState } from 'react';
import { Card, CardHeader, CardContent } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MemberCard } from '@/components/shared/MemberCard';
import { AlertTriangle, MapPin, CheckCircle } from 'lucide-react';

interface ZipResultsProps {
  data: {
    zip_code: string;
    state: string;
    senators: Member[];
    representatives: {
      confirmed: boolean;
      count: number;
      districts: Array<{ district_id: string; member: Member }>;
      message?: string;
    };
  };
}

export function ZipResults({ data }: ZipResultsProps) {
  const [showAddressForm, setShowAddressForm] = useState(false);
  const [address, setAddress] = useState({ street: '', city: '', state: data.state });
  const [confirmedRep, setConfirmedRep] = useState<Member | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);

  const multiDistrict = data.representatives.count > 1;

  const handleAddressConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsConfirming(true);
    
    try {
      const res = await fetch(
        `/api/representatives/confirm?` + new URLSearchParams({
          address: address.street,
          city: address.city,
          state: address.state,
          zip: data.zip_code
        })
      );
      const result = await res.json();
      
      if (result.confirmed) {
        setConfirmedRep(result.representative);
      }
    } catch (err) {
      console.error('Address confirmation failed:', err);
    } finally {
      setIsConfirming(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Senators - always accurate */}
      <section>
        <h2 className="text-xl font-semibold mb-4">Your Senators</h2>
        <div className="grid md:grid-cols-2 gap-4">
          {data.senators.map((senator) => (
            <MemberCard key={senator.id} member={senator} />
          ))}
        </div>
      </section>

      {/* Representatives - may need confirmation */}
      <section>
        <h2 className="text-xl font-semibold mb-4">
          {multiDistrict && !confirmedRep 
            ? 'Possible Representatives' 
            : 'Your Representative'}
        </h2>

        {/* Multi-district warning */}
        {multiDistrict && !confirmedRep && (
          <Alert className="mb-4 border-amber-200 bg-amber-50">
            <AlertTriangle className="h-4 w-4 text-amber-600" />
            <AlertDescription className="text-amber-800">
              <strong>Your zip code ({data.zip_code}) spans {data.representatives.count} congressional districts.</strong>
              <br />
              One of these representatives serves your address. Enter your street address below for an exact match.
            </AlertDescription>
          </Alert>
        )}

        {/* Confirmed representative */}
        {confirmedRep ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-green-600 mb-2">
              <CheckCircle className="h-4 w-4" />
              <span className="text-sm font-medium">Confirmed based on your address</span>
            </div>
            <MemberCard member={confirmedRep} highlighted />
          </div>
        ) : (
          /* All possible representatives */
          <div className="grid md:grid-cols-2 gap-4">
            {data.representatives.districts.map(({ district_id, member }) => (
              <MemberCard 
                key={district_id} 
                member={member}
                badge={multiDistrict ? district_id : undefined}
              />
            ))}
          </div>
        )}

        {/* Address confirmation form */}
        {multiDistrict && !confirmedRep && (
          <Card className="mt-4">
            <CardHeader className="pb-2">
              <button
                onClick={() => setShowAddressForm(!showAddressForm)}
                className="flex items-center gap-2 text-blue-600 hover:text-blue-700 font-medium"
              >
                <MapPin className="h-4 w-4" />
                {showAddressForm ? 'Hide address form' : 'Enter your address for exact match'}
              </button>
            </CardHeader>
            
            {showAddressForm && (
              <CardContent>
                <form onSubmit={handleAddressConfirm} className="space-y-3">
                  <Input
                    placeholder="Street address (e.g., 1234 Main St)"
                    value={address.street}
                    onChange={(e) => setAddress({ ...address, street: e.target.value })}
                    required
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <Input
                      placeholder="City"
                      value={address.city}
                      onChange={(e) => setAddress({ ...address, city: e.target.value })}
                      required
                    />
                    <Input
                      value={`${address.state} ${data.zip_code}`}
                      disabled
                      className="bg-gray-50"
                    />
                  </div>
                  <Button type="submit" disabled={isConfirming} className="w-full">
                    {isConfirming ? 'Confirming...' : 'Confirm My Representative'}
                  </Button>
                  <p className="text-xs text-gray-500 text-center">
                    We use your address only to determine your district. We don't store it.
                  </p>
                </form>
              </CardContent>
            )}
          </Card>
        )}
      </section>
    </div>
  );
}
```

---

## Implementation Phases

### Phase 1: Data Layer (Day 1-2)
1. [ ] Download Census ZCTA-to-CD relationship file
2. [ ] Create `zip_to_districts` table migration
3. [ ] Write ETL script to load ZCTA data
4. [ ] Update Lambda query to return multiple districts

### Phase 2: API Layer (Day 2-3)
1. [ ] Refactor `/api/representatives` response schema
2. [ ] Add `/api/representatives/confirm` endpoint
3. [ ] Integrate Google Civic Info API for address geocoding
4. [ ] Add rate limiting to geocoding endpoint
5. [ ] Write API tests for multi-district scenarios

### Phase 3: Frontend (Day 3-4)
1. [ ] Update `ZipResults` component with multi-district UI
2. [ ] Add address confirmation form
3. [ ] Add loading and error states
4. [ ] Mobile-responsive testing
5. [ ] Accessibility audit (ARIA labels, keyboard nav)

### Phase 4: Testing & QA (Day 4-5)
1. [ ] Test with known multi-district zip codes:
   - 78209 (San Antonio) - TX-21 / TX-35
   - 10001 (Manhattan) - NY-10 / NY-12
   - 90210 (Beverly Hills) - CA-32 / CA-30
2. [ ] Test single-district zip codes still work
3. [ ] Test address confirmation accuracy
4. [ ] Performance testing (response times)

---

## Test Cases

| Zip Code | Expected Districts | City | Notes |
|----------|-------------------|------|-------|
| 78209 | TX-21, TX-35 | San Antonio | Dan's original bug report |
| 10001 | NY-10, NY-12 | New York | Dense urban, 2 districts |
| 90210 | CA-32, CA-30 | Beverly Hills | 2 districts |
| 12345 | NY-20 | Schenectady | Single district (should work as before) |
| 00000 | Error | N/A | Invalid zip |
| 96799 | AS-At Large | Pago Pago | Territory (at-large) |

---

## Privacy Considerations

- **Zip code only**: Not stored, used only for lookup
- **Street address**: 
  - Only used when user explicitly provides it
  - Passed directly to geocoding API
  - **Not stored** in our database
  - Add privacy notice to UI

---

## Cost Estimate

| Service | Usage | Cost |
|---------|-------|------|
| Census ZCTA data | One-time load | Free |
| Google Civic Info API | ~1,000 address lookups/month | $5/month |
| Aurora PostgreSQL | Negligible additional storage | ~$0 |

**Total incremental cost: ~$5/month**

---

## Rollback Plan

If issues arise post-deploy:
1. Feature flag: `MULTI_DISTRICT_LOOKUP_ENABLED=false`
2. Falls back to original single-district behavior
3. Returns first district in list (imperfect but functional)
