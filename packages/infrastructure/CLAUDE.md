# Infrastructure Package

AWS CDK (TypeScript). Since 2026-12 the whole AWS footprint is ONE stack; the app itself runs on Cloudflare Workers.
The old Network/Database(Aurora)/Storage/Api/Ingestion/Orchestration stacks were torn down in April 2026 and deleted
from the code (git history keeps them). See docs/plans/2026-11-04-cloudflare-aws-m0-m1.md.

## Stack
- `DemocracyWatch-Data` (src/stacks/data-stack.ts): RDS Postgres 17 (db.t4g.micro), public subnets, no NAT,
  `rds.force_ssl=1`, CA pinned to rds-ca-rsa2048-g1, deletion-protected, snapshot on delete. Port 5432 admits only
  Cloudflare's published IPv4 ranges (Hyperdrive's egress) plus an optional operator /32 (`-c adminCidr=x.x.x.x/32`).

## Cloudflare IP ranges
`src/cloudflare-ips.ts` is GENERATED. Refresh with `node packages/infrastructure/scripts/refresh-cloudflare-ips.mjs`,
review the diff, run the tests, and redeploy the stack.

## Commands
```bash
pnpm --filter @democracy-watch/infrastructure test        # assertions on the synthesized template
pnpm --filter @democracy-watch/infrastructure exec cdk synth
# Deploying creates billable resources: only with Daniel's explicit go-ahead (plan Task 15).
pnpm --filter @democracy-watch/infrastructure exec cdk deploy DemocracyWatch-Data --profile vpcopilot -c adminCidr=<ip>/32
```
`cdk synth` warns that the instance is PubliclyAccessible (W9011). That is deliberate; see the comment in data-stack.ts.
