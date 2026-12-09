# Database Package

PostgreSQL migrations and seeds.

## Migrations (run in order)
1. public_schema (states, policy_areas, zip_districts)
2. members_schema
3. voting_schema
4. platforms_schema
5. promises_schema
6. finance_schema
7. analytics_schema
8. users_schema

## Key: pgvector for embeddings
```sql
CREATE INDEX USING hnsw (embedding vector_cosine_ops);
```

## App role (dw_app)
`src/roles/app-role.sql` + `src/apply-app-role.ts` (`pnpm --filter @democracy-watch/database app-role`, with
DATABASE_URL = the dw_admin connection and DW_APP_SECRET_ID=democracy-watch/dw_app). Idempotent; sets the password
as a SCRAM verifier so plaintext never reaches the RDS logs. RDS's dw_admin is not a superuser: test role SQL
locally with a non-superuser admin, or RDS-only failures stay hidden.
