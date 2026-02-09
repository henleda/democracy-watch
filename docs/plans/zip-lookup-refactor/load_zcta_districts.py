#!/usr/bin/env python3
"""
ETL Script: Load Census ZCTA to Congressional District Mappings

Downloads the Census Bureau's ZIP Code Tabulation Area (ZCTA) to Congressional District
relationship file and loads it into the democracy.watch database.

Data Source: Census Bureau ZCTA-to-CD Relationship File
https://www.census.gov/programs-surveys/geography/guidance/geo-areas/zctas.html

Usage:
    python load_zcta_districts.py --db-url postgresql://user:pass@host:5432/dbname
    
Or with environment variables:
    export DB_HOST=localhost
    export DB_NAME=democracy_watch
    export DB_USER=postgres
    export DB_PASSWORD=secret
    python load_zcta_districts.py
"""

import os
import sys
import csv
import argparse
import requests
import tempfile
from io import StringIO
from datetime import date
from typing import List, Tuple
import psycopg2
from psycopg2.extras import execute_batch

# Census Bureau ZCTA-to-CD relationship file URL
# This is the 118th Congress (2023-2025) relationship file
CENSUS_ZCTA_CD_URL = "https://www2.census.gov/programs-surveys/decennial/2020/data/01-Redistricting_File--PL_94-171/National/zcta520_cd118_rel_10.txt"

# Alternative: Use HUD USPS ZIP to Congressional District crosswalk
# https://www.huduser.gov/portal/datasets/usps_crosswalk.html
HUD_CROSSWALK_URL = "https://www.huduser.gov/portal/datasets/usps/ZIP_CD.xlsx"

# At-large state codes (single congressional district)
AT_LARGE_STATES = {'AK', 'DE', 'ND', 'SD', 'VT', 'WY', 'MT'}

# Territories with non-voting delegates
TERRITORIES = {'AS', 'DC', 'GU', 'MP', 'PR', 'VI'}


def download_census_file(url: str) -> str:
    """Download the Census ZCTA-CD relationship file."""
    print(f"Downloading Census data from {url}...")
    
    response = requests.get(url, timeout=120)
    response.raise_for_status()
    
    print(f"Downloaded {len(response.content):,} bytes")
    return response.text


def parse_census_zcta_cd(content: str) -> List[Tuple[str, str, int, str, bool]]:
    """
    Parse Census ZCTA-to-CD relationship file.
    
    The file format (pipe-delimited):
    ZCTA5|STATE|CD118|GEOID|AREALAND_SQM|AREALAND_PCT|...
    
    Returns list of tuples: (zip_code, state_code, district_number, district_id, is_at_large)
    """
    records = []
    seen = set()  # Track unique (zip, district) pairs
    
    reader = csv.DictReader(StringIO(content), delimiter='|')
    
    for row in reader:
        try:
            zip_code = row.get('ZCTA5', '').strip()
            state_code = row.get('STATE', '').strip()
            cd_raw = row.get('CD118', row.get('CD', '')).strip()
            
            # Skip invalid rows
            if not zip_code or len(zip_code) != 5 or not zip_code.isdigit():
                continue
            if not state_code or len(state_code) != 2:
                continue
            
            # Parse congressional district number
            # "ZZ" = no congressional district (overseas, etc.)
            # "00" = at-large
            if cd_raw in ('ZZ', ''):
                continue
            
            if cd_raw == '00' or state_code in AT_LARGE_STATES:
                district_number = 0
                district_id = f"{state_code}-AL"
                is_at_large = True
            else:
                district_number = int(cd_raw)
                district_id = f"{state_code}-{district_number}"
                is_at_large = False
            
            # Deduplicate
            key = (zip_code, district_id)
            if key in seen:
                continue
            seen.add(key)
            
            records.append((
                zip_code,
                state_code,
                district_number,
                district_id,
                is_at_large
            ))
            
        except (ValueError, KeyError) as e:
            # Skip malformed rows
            continue
    
    print(f"Parsed {len(records):,} unique zip-to-district mappings")
    return records


def get_db_connection(db_url: str = None):
    """Create database connection from URL or environment variables."""
    if db_url:
        return psycopg2.connect(db_url)
    
    return psycopg2.connect(
        host=os.environ.get('DB_HOST', 'localhost'),
        port=os.environ.get('DB_PORT', '5432'),
        dbname=os.environ.get('DB_NAME', 'democracy_watch'),
        user=os.environ.get('DB_USER', 'postgres'),
        password=os.environ.get('DB_PASSWORD', ''),
    )


def load_to_database(records: List[Tuple], db_url: str = None, effective_date: date = None):
    """Load ZCTA-CD mappings into the database."""
    if effective_date is None:
        # 118th Congress started January 3, 2023
        effective_date = date(2023, 1, 3)
    
    conn = get_db_connection(db_url)
    cursor = conn.cursor()
    
    try:
        # Clear existing data for this census year
        print("Clearing existing ZCTA data...")
        cursor.execute("""
            DELETE FROM members.zip_to_districts 
            WHERE source = 'census_zcta' AND census_year = 2020
        """)
        deleted = cursor.rowcount
        print(f"Deleted {deleted:,} existing records")
        
        # Insert new records
        print(f"Inserting {len(records):,} new records...")
        
        insert_sql = """
            INSERT INTO members.zip_to_districts 
            (zip_code, state_code, district_number, district_id, is_at_large, 
             source, census_year, effective_date)
            VALUES (%s, %s, %s, %s, %s, 'census_zcta', 2020, %s)
            ON CONFLICT (zip_code, district_id) DO UPDATE SET
                state_code = EXCLUDED.state_code,
                district_number = EXCLUDED.district_number,
                is_at_large = EXCLUDED.is_at_large,
                updated_at = NOW()
        """
        
        # Add effective_date to each record
        records_with_date = [
            (r[0], r[1], r[2], r[3], r[4], effective_date)
            for r in records
        ]
        
        execute_batch(cursor, insert_sql, records_with_date, page_size=1000)
        
        # Commit
        conn.commit()
        
        # Report statistics
        cursor.execute("""
            SELECT 
                COUNT(*) as total_mappings,
                COUNT(DISTINCT zip_code) as unique_zips,
                COUNT(DISTINCT district_id) as unique_districts,
                (SELECT COUNT(DISTINCT zip_code) 
                 FROM members.zip_to_districts z1 
                 WHERE EXISTS (
                     SELECT 1 FROM members.zip_to_districts z2 
                     WHERE z2.zip_code = z1.zip_code AND z2.district_id != z1.district_id
                 )) as multi_district_zips
            FROM members.zip_to_districts
        """)
        stats = cursor.fetchone()
        
        print("\n=== Load Complete ===")
        print(f"Total mappings:      {stats[0]:,}")
        print(f"Unique ZIP codes:    {stats[1]:,}")
        print(f"Unique districts:    {stats[2]:,}")
        print(f"Multi-district ZIPs: {stats[3]:,} ({100*stats[3]/stats[1]:.1f}%)")
        
    except Exception as e:
        conn.rollback()
        raise e
    finally:
        cursor.close()
        conn.close()


def verify_test_cases(db_url: str = None):
    """Verify known multi-district zip codes."""
    test_cases = [
        ('78209', ['TX-21', 'TX-35']),  # San Antonio
        ('10001', ['NY-10', 'NY-12']),  # Manhattan
        ('90210', ['CA-32', 'CA-30']),  # Beverly Hills (check current districts)
    ]
    
    conn = get_db_connection(db_url)
    cursor = conn.cursor()
    
    print("\n=== Verification ===")
    for zip_code, expected_districts in test_cases:
        cursor.execute("""
            SELECT district_id FROM members.zip_to_districts
            WHERE zip_code = %s
            ORDER BY district_id
        """, (zip_code,))
        
        actual = [row[0] for row in cursor.fetchall()]
        status = "✓" if set(actual) == set(expected_districts) else "✗"
        print(f"{status} ZIP {zip_code}: {actual} (expected: {expected_districts})")
    
    cursor.close()
    conn.close()


def main():
    parser = argparse.ArgumentParser(
        description='Load Census ZCTA-to-Congressional District mappings'
    )
    parser.add_argument(
        '--db-url',
        help='Database connection URL (or use DB_* env vars)'
    )
    parser.add_argument(
        '--file',
        help='Local file path (skip download)'
    )
    parser.add_argument(
        '--verify-only',
        action='store_true',
        help='Only run verification, skip load'
    )
    parser.add_argument(
        '--effective-date',
        type=lambda d: date.fromisoformat(d),
        default=date(2023, 1, 3),
        help='Effective date for district boundaries (YYYY-MM-DD)'
    )
    
    args = parser.parse_args()
    
    if args.verify_only:
        verify_test_cases(args.db_url)
        return
    
    # Download or read file
    if args.file:
        print(f"Reading from local file: {args.file}")
        with open(args.file, 'r') as f:
            content = f.read()
    else:
        content = download_census_file(CENSUS_ZCTA_CD_URL)
    
    # Parse
    records = parse_census_zcta_cd(content)
    
    if not records:
        print("ERROR: No valid records found in file")
        sys.exit(1)
    
    # Load
    load_to_database(records, args.db_url, args.effective_date)
    
    # Verify
    verify_test_cases(args.db_url)


if __name__ == '__main__':
    main()
