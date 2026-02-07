# Reliable Bill Ingestion Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace chunk-based bill enrichment with per-bill processing using Step Functions Distributed Map that never times out and can be scheduled reliably.

**Architecture:** Discovery Lambda finds bills needing enrichment, Distributed Map processes each bill individually with automatic retries, rate limiting via MaxConcurrency.

**Tech Stack:** AWS Step Functions (Distributed Map), Lambda (Node.js 20), Aurora PostgreSQL, CDK

---

## Task 1: Database Migration - Add Enrichment Tracking

**Files:**
- Create: `packages/database/src/migrations/010_bill_enrichment_tracking.sql`

**Step 1: Create the migration file**

```sql
-- Migration: Add enrichment tracking columns to voting.bills
-- These columns support idempotent bill enrichment and failure tracking

-- Add tracking columns
ALTER TABLE voting.bills
ADD COLUMN IF NOT EXISTS enriched_at TIMESTAMPTZ,
ADD COLUMN IF NOT EXISTS enrichment_status TEXT DEFAULT 'pending';

-- Add check constraint for valid status values
ALTER TABLE voting.bills
ADD CONSTRAINT chk_enrichment_status
CHECK (enrichment_status IN ('pending', 'complete', 'not_found', 'partial'));

-- Index for backfill discovery (fast lookup of unenriched bills)
CREATE INDEX IF NOT EXISTS idx_bills_enrichment_pending
ON voting.bills (congress, bill_type, bill_number)
WHERE enriched_at IS NULL;

-- Index for incremental discovery
CREATE INDEX IF NOT EXISTS idx_bills_needs_enrichment
ON voting.bills (updated_at)
WHERE enriched_at IS NULL OR enriched_at < updated_at;
```

**Step 2: Verify migration file exists**

Run: `ls -la packages/database/src/migrations/010_bill_enrichment_tracking.sql`
Expected: File exists

**Step 3: Commit**

```bash
git add packages/database/src/migrations/010_bill_enrichment_tracking.sql
git commit -m "feat(db): add bill enrichment tracking columns

Add enriched_at and enrichment_status columns to voting.bills
for idempotent enrichment and failure tracking.

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 2: Discovery Lambda Handler

**Files:**
- Create: `packages/ingestion/src/bill-discovery.ts`

**Step 1: Create the discovery Lambda handler**

```typescript
import { Handler } from 'aws-lambda';
import { createLogger, query, closePool } from '@democracy-watch/shared';

const logger = createLogger('bill-discovery');

export interface BillDiscoveryEvent {
  mode: 'backfill' | 'incremental';
  congress?: number;
  limit?: number;
}

export interface BillIdentifier {
  congress: number;
  type: string;
  number: number;
}

export interface BillDiscoveryResult {
  bills: BillIdentifier[];
  totalCount: number;
  mode: string;
}

export const handler: Handler<BillDiscoveryEvent, BillDiscoveryResult> = async (event) => {
  const { mode = 'incremental', congress, limit = 50000 } = event;

  logger.info({ mode, congress, limit }, 'Starting bill discovery');

  try {
    let bills: BillIdentifier[];

    if (mode === 'backfill') {
      // Find all bills that haven't been enriched yet
      const sql = `
        SELECT congress, bill_type as type, bill_number as number
        FROM voting.bills
        WHERE enriched_at IS NULL
          AND enrichment_status = 'pending'
          ${congress ? 'AND congress = $1' : ''}
        ORDER BY congress DESC, bill_number
        LIMIT ${limit}
      `;
      bills = await query<BillIdentifier>(sql, congress ? [congress] : []);
    } else {
      // Incremental: find recently updated bills that need enrichment
      const sql = `
        SELECT congress, bill_type as type, bill_number as number
        FROM voting.bills
        WHERE updated_at > (NOW() - INTERVAL '24 hours')
          AND (enriched_at IS NULL OR updated_at > enriched_at)
          ${congress ? 'AND congress = $1' : ''}
        ORDER BY updated_at DESC
        LIMIT ${limit}
      `;
      bills = await query<BillIdentifier>(sql, congress ? [congress] : []);
    }

    logger.info({ mode, congress, count: bills.length }, 'Bill discovery completed');

    return {
      bills,
      totalCount: bills.length,
      mode,
    };
  } catch (error) {
    logger.error({ error }, 'Bill discovery failed');
    throw error;
  } finally {
    await closePool();
  }
};
```

**Step 2: Verify file compiles**

Run: `cd packages/ingestion && pnpm build`
Expected: Build succeeds

**Step 3: Commit**

```bash
git add packages/ingestion/src/bill-discovery.ts
git commit -m "feat(ingestion): add bill discovery Lambda

Queries database for bills needing enrichment.
Supports backfill (all unenriched) and incremental (recent updates) modes.

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 3: Per-Bill Enrichment Lambda Handler

**Files:**
- Create: `packages/ingestion/src/bill-enrich.ts`

**Step 1: Create the per-bill enrichment Lambda handler**

```typescript
import { Handler } from 'aws-lambda';
import { CongressApiClient } from './congress/client';
import { createLogger, getApiKey, query, queryOne, closePool } from '@democracy-watch/shared';

const logger = createLogger('bill-enrich');

export interface BillEnrichEvent {
  congress: number;
  type: string;
  number: number;
}

export interface BillEnrichResult {
  success: boolean;
  bill: string;
  status: 'complete' | 'not_found' | 'partial' | 'error';
  enriched?: {
    summary: boolean;
    sponsor: boolean;
    policyArea: boolean;
    subjectCount: number;
  };
  error?: string;
}

export const handler: Handler<BillEnrichEvent, BillEnrichResult> = async (event) => {
  const { congress, type, number } = event;
  const billId = `${type}-${congress}-${number}`;

  logger.info({ billId }, 'Starting bill enrichment');

  try {
    const apiKeyArn = process.env.CONGRESS_API_KEY_ARN;
    if (!apiKeyArn) {
      throw new Error('CONGRESS_API_KEY_ARN environment variable not set');
    }

    const apiKey = await getApiKey(apiKeyArn);
    const client = new CongressApiClient(apiKey);

    // Fetch bill detail
    let detail;
    try {
      const response = await client.getBill(congress, type, number);
      detail = response.bill;
    } catch (error: unknown) {
      const err = error as { message?: string };
      if (err.message?.includes('404')) {
        // Bill not found in Congress.gov
        await markBillStatus(congress, type, number, 'not_found');
        return {
          success: true,
          bill: billId,
          status: 'not_found',
        };
      }
      throw error;
    }

    // Fetch summaries if available
    let summaries: Array<{ text: string; updateDate: string; versionCode: string }> = [];
    if (detail.summaries && detail.summaries.count > 0) {
      try {
        const response = await client.getBillSummaries(congress, type, number);
        summaries = response.summaries || [];
      } catch (e) {
        logger.warn({ billId }, 'Failed to fetch summaries');
      }
    }

    // Fetch subjects if available
    let subjects: string[] = [];
    if (detail.subjects && detail.subjects.count > 0) {
      try {
        const response = await client.getBillSubjects(congress, type, number);
        subjects = response.subjects?.legislativeSubjects?.map((s) => s.name) || [];
      } catch (e) {
        logger.warn({ billId }, 'Failed to fetch subjects');
      }
    }

    // Extract best summary
    const summary = extractBestSummary(summaries);

    // Resolve sponsor ID
    const sponsorId = await resolveSponsorId(detail.sponsors?.[0]?.bioguideId);

    // Resolve policy area ID
    const policyAreaId = await resolvePolicyAreaId(detail.policyArea?.name);

    // Build full text URL
    const fullTextUrl = buildCongressGovTextUrl(congress, type, number);

    // Upsert enriched data
    await upsertEnrichedBill({
      congress,
      type,
      number,
      title: detail.title,
      summary,
      sponsorId,
      introducedDate: detail.introducedDate,
      fullTextUrl,
      policyAreaId,
      subjects,
      latestAction: detail.latestAction?.text,
      latestActionDate: detail.latestAction?.actionDate,
    });

    const enriched = {
      summary: !!summary,
      sponsor: !!sponsorId,
      policyArea: !!policyAreaId,
      subjectCount: subjects.length,
    };

    const status = summary || sponsorId || policyAreaId ? 'complete' : 'partial';

    logger.info({ billId, status, enriched }, 'Bill enrichment completed');

    return {
      success: true,
      bill: billId,
      status,
      enriched,
    };
  } catch (error) {
    logger.error({ error, billId }, 'Bill enrichment failed');
    return {
      success: false,
      bill: billId,
      status: 'error',
      error: String(error),
    };
  } finally {
    await closePool();
  }
};

function extractBestSummary(
  summaries: Array<{ text: string; updateDate: string; versionCode: string }>
): string | null {
  if (!summaries || summaries.length === 0) return null;

  const sorted = [...summaries].sort((a, b) => {
    const dateA = new Date(a.updateDate).getTime();
    const dateB = new Date(b.updateDate).getTime();
    return dateB - dateA;
  });

  const text = sorted[0]?.text;
  if (!text) return null;

  return text.replace(/<[^>]*>/g, '').trim();
}

async function resolveSponsorId(bioguideId?: string): Promise<string | null> {
  if (!bioguideId) return null;
  const result = await queryOne<{ id: string }>(
    'SELECT id FROM members.members WHERE bioguide_id = $1',
    [bioguideId]
  );
  return result?.id || null;
}

async function resolvePolicyAreaId(policyAreaName?: string): Promise<number | null> {
  if (!policyAreaName) return null;

  const existing = await queryOne<{ id: number }>(
    'SELECT id FROM public.policy_areas WHERE name = $1',
    [policyAreaName]
  );
  if (existing) return existing.id;

  try {
    const inserted = await queryOne<{ id: number }>(
      `INSERT INTO public.policy_areas (name) VALUES ($1)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [policyAreaName]
    );
    return inserted?.id || null;
  } catch {
    return null;
  }
}

function buildCongressGovTextUrl(congress: number, type: string, number: number): string {
  const ordinal = getOrdinal(congress);
  const chamberPath = {
    hr: 'house-bill',
    hres: 'house-resolution',
    hjres: 'house-joint-resolution',
    hconres: 'house-concurrent-resolution',
    s: 'senate-bill',
    sres: 'senate-resolution',
    sjres: 'senate-joint-resolution',
    sconres: 'senate-concurrent-resolution',
  }[type.toLowerCase()];

  if (!chamberPath) return '';
  return `https://www.congress.gov/bill/${ordinal}-congress/${chamberPath}/${number}/text`;
}

function getOrdinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

interface EnrichedBillData {
  congress: number;
  type: string;
  number: number;
  title: string;
  summary: string | null;
  sponsorId: string | null;
  introducedDate?: string;
  fullTextUrl: string;
  policyAreaId: number | null;
  subjects: string[];
  latestAction?: string;
  latestActionDate?: string;
}

async function upsertEnrichedBill(data: EnrichedBillData): Promise<void> {
  const sql = `
    UPDATE voting.bills SET
      title = $1,
      summary = COALESCE($2, summary),
      sponsor_id = COALESCE($3, sponsor_id),
      introduced_date = COALESCE($4, introduced_date),
      full_text_url = COALESCE($5, full_text_url),
      primary_policy_area_id = COALESCE($6, primary_policy_area_id),
      subjects = COALESCE($7, subjects),
      latest_action = COALESCE($8, latest_action),
      latest_action_date = COALESCE($9, latest_action_date),
      enriched_at = NOW(),
      enrichment_status = 'complete',
      updated_at = NOW()
    WHERE congress = $10 AND bill_type = $11 AND bill_number = $12
  `;

  await query(sql, [
    data.title,
    data.summary,
    data.sponsorId,
    data.introducedDate || null,
    data.fullTextUrl,
    data.policyAreaId,
    data.subjects.length > 0 ? data.subjects : null,
    data.latestAction || null,
    data.latestActionDate || null,
    data.congress,
    data.type.toLowerCase(),
    data.number,
  ]);
}

async function markBillStatus(
  congress: number,
  type: string,
  number: number,
  status: string
): Promise<void> {
  await query(
    `UPDATE voting.bills SET enrichment_status = $1, enriched_at = NOW(), updated_at = NOW()
     WHERE congress = $2 AND bill_type = $3 AND bill_number = $4`,
    [status, congress, type.toLowerCase(), number]
  );
}
```

**Step 2: Verify file compiles**

Run: `cd packages/ingestion && pnpm build`
Expected: Build succeeds

**Step 3: Commit**

```bash
git add packages/ingestion/src/bill-enrich.ts
git commit -m "feat(ingestion): add per-bill enrichment Lambda

Processes single bill with Congress.gov API.
60s timeout, automatic retry via Step Functions.
Updates enriched_at and enrichment_status on completion.

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 4: Update Ingestion Stack - Add New Lambda Handlers

**Files:**
- Modify: `packages/infrastructure/src/stacks/ingestion-stack.ts`

**Step 1: Add discovery and enrich Lambda handlers**

Add after the existing `ingestCongressHandler` definition (around line 90):

```typescript
    // Bill Discovery Lambda (for Step Functions)
    const billDiscoveryHandler = new lambda.Function(this, 'BillDiscoveryHandler', {
      functionName: `democracy-watch-bill-discovery-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'bill-discovery.handler',
      code: lambda.Code.fromAsset('../ingestion/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
      },
    });

    // Bill Enrichment Lambda (for Step Functions - per bill)
    const billEnrichHandler = new lambda.Function(this, 'BillEnrichHandler', {
      functionName: `democracy-watch-bill-enrich-${config.envName}`,
      runtime: lambda.Runtime.NODEJS_20_X,
      handler: 'bill-enrich.handler',
      code: lambda.Code.fromAsset('../ingestion/dist', {
        exclude: ['*.ts', '*.map'],
      }),
      memorySize: 256,
      timeout: cdk.Duration.seconds(60),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [lambdaSecurityGroup],
      role: lambdaRole,
      environment: {
        NODE_ENV: config.envName,
        DATABASE_SECRET_ARN: databaseSecretArn,
        CONGRESS_API_KEY_ARN: congressApiKeySecret.secretArn,
      },
    });
```

Also add these as public properties of the class (at the top):

```typescript
  public readonly billDiscoveryHandler: lambda.Function;
  public readonly billEnrichHandler: lambda.Function;
```

And assign them:

```typescript
    this.billDiscoveryHandler = billDiscoveryHandler;
    this.billEnrichHandler = billEnrichHandler;
```

**Step 2: Build infrastructure**

Run: `cd packages/infrastructure && pnpm build`
Expected: Build succeeds

**Step 3: Commit**

```bash
git add packages/infrastructure/src/stacks/ingestion-stack.ts
git commit -m "feat(infra): add bill discovery and enrich Lambda handlers

- billDiscoveryHandler: 30s timeout, queries DB for bills needing enrichment
- billEnrichHandler: 60s timeout, processes single bill with Congress.gov API

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 5: Update Orchestration Stack - Add Distributed Map State Machine

**Files:**
- Modify: `packages/infrastructure/src/stacks/orchestration-stack.ts`

**Step 1: Update OrchestrationStackProps interface**

Add to the interface (around line 11):

```typescript
  readonly billDiscoveryHandler: lambda.IFunction;
  readonly billEnrichHandler: lambda.IFunction;
```

**Step 2: Add new state machine property**

Add to class properties (around line 18):

```typescript
  public readonly billEnrichmentStateMachine: sfn.StateMachine;
```

**Step 3: Add Bill Enrichment State Machine with Distributed Map**

Add before the Outputs section (around line 457):

```typescript
    // =========================================================================
    // Bill Enrichment State Machine (Distributed Map - Per Bill)
    // =========================================================================
    const { billDiscoveryHandler, billEnrichHandler } = props;

    // Step 1: Discover bills needing enrichment
    const discoverBills = new tasks.LambdaInvoke(this, 'DiscoverBills', {
      lambdaFunction: billDiscoveryHandler,
      payload: sfn.TaskInput.fromObject({
        mode: sfn.JsonPath.stringAt('$.mode'),
        congress: sfn.JsonPath.numberAt('$.congress'),
      }),
      resultPath: '$.discoveryResult',
      resultSelector: {
        'bills.$': '$.Payload.bills',
        'totalCount.$': '$.Payload.totalCount',
      },
    });

    // Step 2: Process each bill with Distributed Map
    const enrichBill = new tasks.LambdaInvoke(this, 'EnrichBill', {
      lambdaFunction: billEnrichHandler,
      resultPath: '$.enrichResult',
    });

    // Add retry for transient errors
    enrichBill.addRetry({
      errors: [
        'Lambda.ServiceException',
        'Lambda.TooManyRequestsException',
        'States.TaskFailed',
      ],
      interval: cdk.Duration.seconds(5),
      maxAttempts: 3,
      backoffRate: 2.0,
    });

    // Add catch for permanent failures (don't stop the whole workflow)
    const recordFailure = new sfn.Pass(this, 'RecordEnrichFailure', {
      parameters: {
        'bill.$': '$$.Map.Item.Value',
        'error.$': '$.error',
      },
    });

    enrichBill.addCatch(recordFailure, {
      errors: ['States.ALL'],
      resultPath: '$.error',
    });

    const distributedMap = new sfn.DistributedMap(this, 'ProcessBillsMap', {
      maxConcurrency: 2, // Rate limit: ~2.8 req/sec = 10,000/hr (under 5,000 limit with margin)
      itemsPath: '$.discoveryResult.bills',
      resultPath: '$.mapResults',
      toleratedFailurePercentage: 10,
    });

    distributedMap.itemProcessor(enrichBill);

    // Final success state
    const enrichmentSuccess = new sfn.Succeed(this, 'BillEnrichmentComplete', {
      comment: 'Bill enrichment completed',
    });

    // Check if any bills to process
    const hasBillsToProcess = new sfn.Choice(this, 'HasBillsToProcess')
      .when(
        sfn.Condition.numberGreaterThan('$.discoveryResult.totalCount', 0),
        distributedMap
      )
      .otherwise(enrichmentSuccess);

    distributedMap.next(enrichmentSuccess);

    const billEnrichmentDefinition = discoverBills.next(hasBillsToProcess);

    this.billEnrichmentStateMachine = new sfn.StateMachine(this, 'BillEnrichmentStateMachine', {
      stateMachineName: `democracy-watch-bill-enrichment-${config.envName}`,
      definitionBody: sfn.DefinitionBody.fromChainable(billEnrichmentDefinition),
      timeout: cdk.Duration.hours(12),
      tracingEnabled: true,
      logs: {
        destination: logGroup,
        level: sfn.LogLevel.ALL,
        includeExecutionData: true,
      },
    });

    billDiscoveryHandler.grantInvoke(this.billEnrichmentStateMachine);
    billEnrichHandler.grantInvoke(this.billEnrichmentStateMachine);
```

**Step 4: Add output for the new state machine**

Add before the closing brace of the constructor:

```typescript
    new cdk.CfnOutput(this, 'BillEnrichmentStateMachineArn', {
      value: this.billEnrichmentStateMachine.stateMachineArn,
      exportName: `${config.envName}-BillEnrichmentStateMachineArn`,
    });

    new cdk.CfnOutput(this, 'BillEnrichmentStateMachineName', {
      value: this.billEnrichmentStateMachine.stateMachineName,
      exportName: `${config.envName}-BillEnrichmentStateMachineName`,
    });
```

**Step 5: Build infrastructure**

Run: `cd packages/infrastructure && pnpm build`
Expected: Build succeeds

**Step 6: Commit**

```bash
git add packages/infrastructure/src/stacks/orchestration-stack.ts
git commit -m "feat(infra): add bill enrichment Step Function with Distributed Map

- Discovery step finds bills needing enrichment
- Distributed Map processes each bill individually
- MaxConcurrency: 2 for rate limiting
- Retry with exponential backoff (3 attempts)
- 10% tolerated failure rate
- 12 hour timeout for full backfill

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 6: Update App Stack - Wire Up New Handlers

**Files:**
- Modify: `packages/infrastructure/src/app.ts` (or wherever stacks are instantiated)

**Step 1: Find the main app file**

Run: `find packages/infrastructure/src -name "*.ts" -exec grep -l "OrchestrationStack" {} \;`

**Step 2: Pass new handlers to OrchestrationStack**

Update the OrchestrationStack instantiation to include the new handlers:

```typescript
const orchestrationStack = new OrchestrationStack(app, `DemocracyWatchOrchestration-${env}`, {
  config,
  ingestCongressHandler: ingestionStack.ingestCongressHandler,
  billDiscoveryHandler: ingestionStack.billDiscoveryHandler,
  billEnrichHandler: ingestionStack.billEnrichHandler,
  // ... other props
});
```

**Step 3: Build infrastructure**

Run: `cd packages/infrastructure && pnpm build`
Expected: Build succeeds

**Step 4: Commit**

```bash
git add packages/infrastructure/src/
git commit -m "feat(infra): wire bill discovery and enrich handlers to orchestration

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 7: Build and Test Locally

**Step 1: Build all packages**

Run: `pnpm build`
Expected: All packages build successfully

**Step 2: Run any existing tests**

Run: `pnpm test`
Expected: Tests pass (or only expected failures)

**Step 3: Verify infrastructure synth**

Run: `cd packages/infrastructure && npx cdk synth --quiet`
Expected: CDK synthesizes without errors

**Step 4: Commit any build fixes**

```bash
git add .
git commit -m "fix: address build issues

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Task 8: Deploy to Dev and Test

**Step 1: Deploy infrastructure to dev**

Run: `cd packages/infrastructure && npx cdk deploy --all --require-approval never`
Expected: Deployment succeeds

**Step 2: Run database migration**

Run: `aws lambda invoke --function-name democracy-watch-migrate-dev --payload '{}' /tmp/migrate-output.json && cat /tmp/migrate-output.json`
Expected: Migration runs successfully

**Step 3: Start test enrichment with small subset**

Run:
```bash
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:113938649684:stateMachine:democracy-watch-bill-enrichment-dev \
  --input '{"mode":"backfill","congress":119}' \
  --region us-east-1
```

**Step 4: Monitor execution**

Run: `aws stepfunctions describe-execution --execution-arn <ARN_FROM_STEP_3>`
Expected: Execution completes successfully

**Step 5: Verify enriched bills in database**

Run SQL:
```sql
SELECT enrichment_status, COUNT(*)
FROM voting.bills
WHERE congress = 119
GROUP BY enrichment_status;
```
Expected: Shows 'complete' status for enriched bills

---

## Task 9: Deploy to Production

**Step 1: Deploy infrastructure to prod**

Run: `cd packages/infrastructure && ENV=prod npx cdk deploy --all --require-approval never`
Expected: Deployment succeeds

**Step 2: Run database migration in prod**

Run: `aws lambda invoke --function-name democracy-watch-migrate-prod --payload '{}' /tmp/migrate-output.json && cat /tmp/migrate-output.json`
Expected: Migration runs successfully

**Step 3: Start backfill for Congress 119**

Run:
```bash
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:113938649684:stateMachine:democracy-watch-bill-enrichment-prod \
  --input '{"mode":"backfill","congress":119}' \
  --region us-east-1
```

**Step 4: Start backfill for Congress 118**

Run:
```bash
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:113938649684:stateMachine:democracy-watch-bill-enrichment-prod \
  --input '{"mode":"backfill","congress":118}' \
  --region us-east-1
```

**Step 5: Monitor executions**

Monitor in AWS Console or via CLI until complete.

---

## Task 10: Add EventBridge Schedule (Optional - After Backfill Complete)

**Files:**
- Modify: `packages/infrastructure/src/stacks/orchestration-stack.ts`

**Step 1: Add daily schedule for incremental enrichment**

Add after the state machine definition:

```typescript
    // Daily schedule for incremental bill enrichment
    const billEnrichmentSchedule = new events.Rule(this, 'BillEnrichmentSchedule', {
      ruleName: `democracy-watch-bill-enrichment-schedule-${config.envName}`,
      description: 'Daily incremental bill enrichment at 2 AM UTC',
      schedule: events.Schedule.cron({ hour: '2', minute: '0' }),
      enabled: config.envName === 'prod',
    });

    billEnrichmentSchedule.addTarget(
      new targets.SfnStateMachine(this.billEnrichmentStateMachine, {
        input: events.RuleTargetInput.fromObject({
          mode: 'incremental',
          congress: 119,
        }),
      })
    );
```

**Step 2: Add required imports**

Add at top of file:

```typescript
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
```

**Step 3: Deploy schedule**

Run: `cd packages/infrastructure && npx cdk deploy DemocracyWatchOrchestration-prod`

**Step 4: Commit**

```bash
git add packages/infrastructure/src/stacks/orchestration-stack.ts
git commit -m "feat(infra): add daily schedule for bill enrichment

Runs at 2 AM UTC in incremental mode.
Only enabled in production.

Co-Authored-By: Claude Opus 4.5 <noreply@anthropic.com>"
```

---

## Verification Checklist

- [ ] Migration adds enriched_at and enrichment_status columns
- [ ] Discovery Lambda finds unenriched bills
- [ ] Enrich Lambda processes single bill in <60s
- [ ] Step Function completes without timeout
- [ ] Failed bills don't stop entire workflow
- [ ] Enriched bills show summary, sponsor, policy area on website
- [ ] Daily schedule runs in production
