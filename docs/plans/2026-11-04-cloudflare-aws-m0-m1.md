# Cloudflare + AWS Foundation (M0–M1) Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace the live, broken democracy.watch with a Cloudflare Worker holding page (M0), then stand
up CI and the data tier, RDS Postgres reached from Workers through Hyperdrive (M1).

**Architecture:** Cloudflare Workers runs everything Cloudflare can run. AWS supplies **only** what
Cloudflare can't. For M0–M1 that is a single RDS Postgres 17 + pgvector instance in its own VPC (public
subnets, no NAT). Its security group admits only Cloudflare's published IP ranges plus an optional
operator /32. Hyperdrive pools connections and verifies TLS against the RDS CA. The 14 existing
migrations, pgvector and the Phase 1 queue carry over unchanged.

**Tech stack:** Wrangler 4, `@cloudflare/vitest-plugin` (the renamed `vitest-pool-workers`), TypeScript,
AWS CDK v2 (`aws-cdk-lib`), RDS PostgreSQL 17, Hyperdrive, `pg` ≥ 8.16.3, GitHub Actions with a
`pgvector/pgvector:pg17` service container.

**Decided 2026-11-04** (supersedes gap analysis Q2):

- **Data tier:** RDS Postgres via Hyperdrive. **Not** D1. The 30–50 hour SQLite port is cancelled.
- **AWS account:** the shared account `113938649684`, `us-east-1`, profile `vpcopilot`. Every resource
  is tagged `project=democracy-watch`. Activate that tag as a cost-allocation tag in Billing, or the
  company's costs can't be separated from the other workload.

**Source docs:** `docs/plans/2026-10-31-cloudflare-platform-gap-analysis.md` (everything not overridden
here), `docs/integration-test-requirements.md` (the first Postgres test suite).

## The site moves to Cloudflare in two steps

Daniel, 2026-11-04: *"I want to move the democracy.watch site itself to Cloudflare too."* All of it moves:
site, DNS and registrar. **Vercel and Squarespace (DNS, then registrar) are retired.**

1. **M0 (now): the holding Worker takes over the domain.** The current Next.js 14 app can't simply be
   lifted onto Workers. Its backend (API Gateway, Lambda, Aurora) was deleted in April, so a lift would
   be the same broken site on a different host. The holding page is the first Cloudflare deployment on
   `democracy.watch`, and the DNS cutover and registrar transfer happen here too.
2. **M3: the real app replaces the holding Worker** on the same custom domains: the Next 14 → 16 upgrade,
   then a vinext spike on `workers.dev`, with OpenNext as the fallback (gap analysis §4.5). It reads
   RDS through the Hyperdrive binding from Task 16. The cutover is one `routes` change, so the holding
   Worker stays deployable as the instant rollback.

---

## What AWS provides, and when

| Need | Why Cloudflare can't | AWS piece | When |
|---|---|---|---|
| Postgres + pgvector | No Postgres product | RDS PG17 `db.t4g.micro`, reached via Hyperdrive | **M1** |
| Backups on a *different* provider | The April teardown left zero snapshots. One provider is one failure domain | RDS automated backups + snapshot-on-delete now. Nightly `pg_dump` → **R2** in M2, so the AWS database's backup lives on Cloudflare | M1 / M2 |
| Newsletter email | Cloudflare Email Service forbids bulk mail | SES | Only if Q7 chooses a digest |
| Speaker identity (audio) | No GPU speaker-ID on Cloudflare | Batch on spot GPU running pyannote | Phase 6 |
| Dead-man's switch | Must not share a failure domain with the thing it watches | EventBridge Scheduler + Lambda → SNS (or healthchecks.io) | M4 |
| Frontier LLM | Claude runs at Anthropic | **Open:** Anthropic direct via AI Gateway, or Bedrock via AI Gateway | Before the first LLM call |

Not AWS: ballot-status data (a data gap, Q6), geocoding (Census Geocoder), code and CI (GitHub), mailbox
(Google Workspace).

**Monthly AWS cost at M1:** db.t4g.micro ≈ $11.70 · 20 GB gp3 ≈ $2.30 · public IPv4 ≈ $3.65 · Secrets
Manager $0.40 ≈ **$18/mo**.

---

# M0 — Holding page and mail

**Exit:** `https://democracy.watch` and `https://www.democracy.watch` return the holding page from a
Worker; legacy app paths return 503 + `Retry-After`; mail from `@democracy.watch` passes SPF, DKIM and
DMARC.

### Task 1: Scaffold `packages/holding`

**Files:**
- Create: `packages/holding/package.json`
- Create: `packages/holding/wrangler.jsonc`
- Create: `packages/holding/tsconfig.json`
- Create: `packages/holding/vitest.config.ts`

**Step 1: Create the package files**

`packages/holding/package.json`:

```json
{
  "name": "@democracy-watch/holding",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "types": "wrangler types",
    "typecheck": "tsc --noEmit",
    "test": "vitest run"
  },
  "devDependencies": {
    "@cloudflare/vitest-plugin": "^1.5.1",
    "typescript": "^5.7.3",
    "vite": "^8.0.16",
    "vitest": "~5.0.5",
    "wrangler": "^4.157.0"
  }
}
```

`packages/holding/wrangler.jsonc`:

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "democracy-watch-holding",
  "main": "src/index.ts",
  "compatibility_date": "2026-11-01",
  "workers_dev": true,
  "observability": { "enabled": true }
  // Custom-domain routes are added in Task 9, after the zone is active.
}
```

`packages/holding/vitest.config.ts`:

```ts
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.jsonc' } })],
});
```

`packages/holding/tsconfig.json`:

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ES2022",
    "moduleResolution": "Bundler",
    "lib": ["ES2022"],
    "types": ["./worker-configuration.d.ts", "@cloudflare/vitest-plugin/types"],
    "strict": true,
    "noEmit": true,
    "isolatedModules": true,
    "skipLibCheck": true
  },
  "include": ["src", "test", "worker-configuration.d.ts"]
}
```

**Step 2: Install and generate runtime types**

Run: `pnpm install && pnpm --filter @democracy-watch/holding types`
Expected: `worker-configuration.d.ts` is created in `packages/holding`. Commit it.

### Task 2: Failing tests for the holding Worker

**Files:**
- Create: `packages/holding/test/index.test.ts`

**Step 1: Write the tests**

```ts
import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'https://democracy.watch';

describe('holding Worker', () => {
  it('serves the holding page at / with 200', async () => {
    const res = await SELF.fetch(`${ORIGIN}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const body = await res.text();
    expect(body).toContain('<title>democracy.watch</title>');
    expect(body).toContain('hello@democracy.watch');
  });

  it('returns 503 + Retry-After + the page for legacy app paths', async () => {
    for (const path of ['/members', '/members/A000360', '/bills/hr-1-119', '/rankings', '/paused']) {
      const res = await SELF.fetch(`${ORIGIN}${path}`);
      expect(res.status, path).toBe(503);
      expect(res.headers.get('retry-after'), path).toBe('86400');
      expect(res.headers.get('cache-control'), path).toBe('no-store');
      expect(await res.text(), path).toContain('hello@democracy.watch');
    }
  });

  it('serves robots.txt', async () => {
    const res = await SELF.fetch(`${ORIGIN}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(await res.text()).toContain('User-agent: *');
  });

  it('returns 404 for favicon.ico', async () => {
    const res = await SELF.fetch(`${ORIGIN}/favicon.ico`);
    expect(res.status).toBe(404);
  });

  it('answers HEAD with headers and no body', async () => {
    const res = await SELF.fetch(`${ORIGIN}/`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('rejects other methods with 405', async () => {
    const res = await SELF.fetch(`${ORIGIN}/`, { method: 'POST', body: 'x' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
  });

  it('sets security headers on every response', async () => {
    for (const path of ['/', '/members', '/robots.txt', '/favicon.ico']) {
      const res = await SELF.fetch(`${ORIGIN}${path}`);
      expect(res.headers.get('content-security-policy'), path).toContain("default-src 'none'");
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(res.headers.get('strict-transport-security'), path).toBe('max-age=31536000');
      expect(res.headers.get('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
    }
  });
});
```

**Step 2: Run the tests and confirm they fail**

Run: `pnpm --filter @democracy-watch/holding test`
Expected: FAIL, because `src/index.ts` does not exist.

### Task 3: Implement the holding Worker

**Files:**
- Create: `packages/holding/src/page.ts`
- Create: `packages/holding/src/index.ts`

**Step 1: The page.** It is plain HTML with inline CSS: no JavaScript, no tracking, no external
requests, so it satisfies the CSP above. The copy is neutral by construction: it describes the product
and makes no claim about anyone.

```ts
export const HOLDING_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>democracy.watch</title>
<meta name="description" content="What members of Congress say, how they vote, and who funds them, side by side. Rebuilding; back in 2027.">
<style>
  :root { --bg: #fbfaf7; --fg: #1d1d1b; --muted: #5f5e58; --rule: #d9d6cc; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141412; --fg: #ecebe6; --muted: #a3a29b; --rule: #3a3934; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
         font: 18px/1.6 Georgia, "Times New Roman", serif; }
  main { max-width: 36rem; margin: 0 auto; padding: 18vh 16px 4rem; }
  .mark { font: 600 0.95rem/1 ui-sans-serif, system-ui, sans-serif; letter-spacing: 0.02em; color: var(--muted); }
  h1 { font-size: clamp(1.6rem, 5vw, 2.2rem); line-height: 1.2; margin: 1rem 0 1.25rem; font-weight: 600; }
  p { margin: 0 0 1rem; }
  .muted { color: var(--muted); }
  hr { border: 0; border-top: 1px solid var(--rule); margin: 2rem 0 1rem; }
  a { color: inherit; }
</style>
</head>
<body>
<main>
  <div class="mark">democracy.watch</div>
  <h1>What they said, how they voted, and who funds them: side by side.</h1>
  <p>We're rebuilding. When the site returns, it will show every member of Congress, and the people
  running against them, the same way: their public statements, their recorded votes and their campaign
  funding, from official sources, with links to every original.</p>
  <p class="muted">Back in 2027.</p>
  <hr>
  <p class="muted">Questions or press: <a href="mailto:hello@democracy.watch">hello@democracy.watch</a></p>
</main>
</body>
</html>`;
```

**Step 2: The Worker**

```ts
import { HOLDING_PAGE } from './page';

const HTML = 'text/html; charset=utf-8';
const RETRY_AFTER_SECONDS = '86400';
const ROBOTS = 'User-agent: *\nAllow: /\n';

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

function respond(
  method: string,
  body: string | null,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(method === 'HEAD' ? null : body, {
    status,
    headers: { ...SECURITY_HEADERS, ...headers },
  });
}

export default {
  async fetch(request): Promise<Response> {
    const { method } = request;
    if (method !== 'GET' && method !== 'HEAD') {
      return respond(method, null, 405, { allow: 'GET, HEAD' });
    }

    const { pathname } = new URL(request.url);
    switch (pathname) {
      case '/':
        return respond(method, HOLDING_PAGE, 200, { 'content-type': HTML, 'cache-control': 'public, max-age=300' });
      case '/robots.txt':
        return respond(method, ROBOTS, 200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        });
      case '/favicon.ico':
        return respond(method, null, 404, { 'cache-control': 'public, max-age=3600' });
      default:
        // Every legacy app URL: "temporarily unavailable", so crawlers keep the URL for the rebuild.
        return respond(method, HOLDING_PAGE, 503, {
          'content-type': HTML,
          'retry-after': RETRY_AFTER_SECONDS,
          'cache-control': 'no-store',
        });
    }
  },
} satisfies ExportedHandler;
```

**Step 3: Run tests and typecheck**

Run: `pnpm --filter @democracy-watch/holding test && pnpm --filter @democracy-watch/holding typecheck`
Expected: 7 tests PASS; `tsc` exits 0.

**Step 4: Look at it locally**

Run: `pnpm --filter @democracy-watch/holding dev`, then open `http://localhost:8787` in light and dark
mode at phone width.

**Step 5: Commit**

```bash
git add packages/holding pnpm-lock.yaml
git commit -m "feat(holding): Cloudflare Worker holding page to replace the broken live site"
```

### Task 4: Deploy to workers.dev (needs Daniel)

**Step 1:** Daniel authenticates once: `! pnpm --filter @democracy-watch/holding exec wrangler login`
**Step 2:** `pnpm --filter @democracy-watch/holding run deploy`
**Step 3: Verify**

```bash
curl -sI https://democracy-watch-holding.<subdomain>.workers.dev/         # 200
curl -sI https://democracy-watch-holding.<subdomain>.workers.dev/members  # 503, retry-after: 86400
```

### Task 5: Fix mail authentication (needs Daniel; ~15 min)

Follow `docs/phase-0-correspondence.md` §0 in **Squarespace** → Domains → democracy.watch → DNS. (The
`ns-cloud-b*.googledomains.com` nameservers are Squarespace's inherited Google Domains DNS, not a GCP project.) *Alternative:* if Tasks 6–7 will finish within a day or two, make the same three changes in the
Cloudflare zone before the cutover instead, so they go live with it.

Verify: `dig +short TXT google._domainkey.democracy.watch`, `dig +short TXT democracy.watch`,
`dig +short TXT _dmarc.democracy.watch`. Then send a message to Gmail and confirm *Show original* reports
SPF, DKIM and DMARC as PASS.

### Task 6: Create the Cloudflare zone with exact record parity

**Step 1:** Squarespace has no zone-file export. Copy the complete record list from Squarespace → Domains →
democracy.watch → DNS, **including presets** (e.g. the Google Workspace MX preset), as a screenshot or pasted
text. Keep it in the scratchpad, **not** the repo. Cross-check it against what `dig` sees at
`@ns-cloud-b1.googledomains.com` (gap analysis §6.1 already lists apex A, www CNAME, MX and the apex DKIM TXT).
**Step 2:** Create the `democracy.watch` zone in Cloudflare (railheadlabs account; dashboard or `cf` CLI).
Let its scan import records, then add anything from Step 1 the scan missed. Set every MX and TXT record to DNS-only (grey cloud).
**Step 3: Parity check.** Before touching nameservers, compare every name and type between the old and
new nameservers:

```bash
OLD=$(dig +short NS democracy.watch | head -1)
NEW=<one of the two Cloudflare nameservers shown on the zone overview>
for t in A AAAA CNAME MX TXT; do
  for n in democracy.watch www.democracy.watch _dmarc.democracy.watch google._domainkey.democracy.watch; do
    diff <(dig +short $t $n @$OLD | sort) <(dig +short $t $n @$NEW | sort) >/dev/null \
      || echo "MISMATCH $t $n"
  done
done
```

Expected: no output apart from the www/apex A/CNAME records that intentionally move to the Worker in
Task 8. **MX must match exactly.** Mail is the thing this step can break.

### Task 7: Nameserver cutover (needs Daniel)

**Step 1:** At Squarespace Domains, replace the nameservers with the two Cloudflare nameservers.
**Step 2:** Wait for the zone to show **Active**, then re-run the Task 6 parity loop against public
resolvers (`@1.1.1.1`, `@8.8.8.8`).
**Step 3:** Send a test message to and from `hello@democracy.watch`.

### Task 8: Point the domain at the holding Worker

**Files:**
- Modify: `packages/holding/wrangler.jsonc`

**Step 1:** Delete the old apex and `www` A/CNAME records that point at Vercel.
**Step 2:** Add the routes:

```jsonc
  "routes": [
    { "pattern": "democracy.watch", "custom_domain": true },
    { "pattern": "www.democracy.watch", "custom_domain": true }
  ]
```

**Step 3:** `pnpm --filter @democracy-watch/holding run deploy`
**Step 4: Verify**

```bash
for h in democracy.watch www.democracy.watch; do
  curl -sI https://$h/ | head -1                                   # HTTP/2 200
  curl -sI https://$h/members | grep -iE '^(HTTP|retry-after)'     # 503, retry-after: 86400
done
```

**Step 5:** Remove the domains from the Vercel project. Then pause or delete the project, but only after
Step 4 passes.
**Step 6: Commit**

```bash
git add packages/holding/wrangler.jsonc
git commit -m "feat(holding): serve democracy.watch and www from the holding Worker"
```

### Task 9: Registrar transfer (later; needs Daniel)

After the zone has been Active for a few days: remove `clientTransferProhibited` at Squarespace, get the
auth code, and start the transfer in Cloudflare Registrar (`.watch` is supported). The transfer adds a
year to the 2027-01-26 expiry. **Finish it well before then.**

---

# M1 — CI and the data tier

**Exit:** CI runs typecheck, unit tests and real-Postgres tests on every push. Migrations apply cleanly to
RDS. A Worker reads RDS through Hyperdrive with TLS verified, and its latency is measured and recorded.

### Task 10: The migration runner must speak TLS

`packages/database/src/migrate.ts` sets `ssl: false` whenever `DATABASE_URL` is set. RDS forces TLS
(`rds.force_ssl=1`), so migrations from a laptop would fail.

**Files:**
- Create: `packages/database/src/ssl-config.ts`
- Create: `packages/database/src/ssl-config.test.ts`
- Modify: `packages/database/src/migrate.ts` (the `Pool` construction)
- Modify: `packages/database/package.json` (add `vitest` and a `test` script)

**Step 1: Failing test**

```ts
import { describe, expect, it } from 'vitest';
import { sslConfigFromUrl } from './ssl-config';

const readCa = (path: string) => `CA(${path})`;

describe('sslConfigFromUrl', () => {
  it('disables TLS when the URL has no sslmode (local and CI Postgres)', () => {
    expect(sslConfigFromUrl('postgres://u:p@localhost:5432/db', readCa)).toBe(false);
  });
  it('requires TLS without verification for sslmode=require', () => {
    expect(sslConfigFromUrl('postgres://u:p@h/db?sslmode=require', readCa)).toEqual({ rejectUnauthorized: false });
  });
  it('verifies against the CA bundle for sslmode=verify-full', () => {
    expect(sslConfigFromUrl('postgres://u:p@h/db?sslmode=verify-full&sslrootcert=/tmp/rds.pem', readCa))
      .toEqual({ rejectUnauthorized: true, ca: 'CA(/tmp/rds.pem)' });
  });
  it('refuses verify-full without a CA path rather than silently downgrading', () => {
    expect(() => sslConfigFromUrl('postgres://u:p@h/db?sslmode=verify-full', readCa)).toThrow(/sslrootcert/);
  });
});
```

Run: `pnpm --filter @democracy-watch/database test`. Expected: FAIL (module not found).

**Step 2: Implementation**

```ts
export type SslConfig = false | { rejectUnauthorized: boolean; ca?: string };

export function sslConfigFromUrl(databaseUrl: string, readCa: (path: string) => string): SslConfig {
  const params = new URL(databaseUrl).searchParams;
  const mode = params.get('sslmode');
  if (!mode || mode === 'disable') return false;
  if (mode === 'require') return { rejectUnauthorized: false };
  if (mode === 'verify-full' || mode === 'verify-ca') {
    const caPath = params.get('sslrootcert');
    if (!caPath) throw new Error(`sslmode=${mode} needs sslrootcert=<path to CA bundle>`);
    return { rejectUnauthorized: true, ca: readCa(caPath) };
  }
  throw new Error(`Unsupported sslmode: ${mode}`);
}
```

In `migrate.ts`, replace `ssl: process.env.DATABASE_URL ? false : { rejectUnauthorized: false }` with:

```ts
ssl: process.env.DATABASE_URL
  ? sslConfigFromUrl(process.env.DATABASE_URL, (p) => readFileSync(p, 'utf-8'))
  : { rejectUnauthorized: false },
```

Run the tests again. Expected: 4 PASS. **Commit.**

### Task 11: CI — typecheck, unit tests, migrations on real Postgres

**Files:**
- Create: `.github/workflows/ci.yml`

```yaml
name: CI
on:
  push:
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: pgvector/pgvector:pg17
        env:
          POSTGRES_USER: dw
          POSTGRES_PASSWORD: dw
          POSTGRES_DB: democracy_watch
        ports: ['5432:5432']
        options: >-
          --health-cmd "pg_isready -U dw -d democracy_watch"
          --health-interval 5s --health-timeout 5s --health-retries 12
    env:
      DATABASE_URL: postgres://dw:dw@localhost:5432/democracy_watch
      CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: postgres://dw:dw@localhost:5432/democracy_watch
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - name: Apply all migrations to a real Postgres
        run: pnpm --filter @democracy-watch/database migrate
      - name: Migrations are idempotent (second run is all skips)
        run: pnpm --filter @democracy-watch/database migrate | tee /tmp/m2.log && ! grep -q '^Running ' /tmp/m2.log
      - run: pnpm build
      - run: pnpm test
```

Push to a branch and confirm the run is green. If `pnpm build` fails on the Next.js app for want of env
vars, set placeholder `NEXT_PUBLIC_*` values in the job's `env:`. **Do not** skip the web build. **Commit.**

### Task 12: The first real-Postgres integration tests

Implement properties **#2** (a poison item reaches `dead`), **#1** (no double claim) and **#10** (N
concurrent `tryConsume` grant exactly C) from `docs/integration-test-requirements.md`, in that order. #2 is
the critical defect the September review found.

**Before writing them,** read the queue and limiter sources (find them with
`grep -rl "work_items\|rate_limit_buckets" packages/*/src`) and their existing unit tests. These tests
must run against `DATABASE_URL`, **skip** with a clear message when it is unset (so the unit suite still
runs offline), and use a fixture that **crosses the boundary** under test: `max_attempts` reached, N > C.
**Commit each test separately.**

### Task 13: Cloudflare IP ranges as code

**Files:**
- Create: `packages/infrastructure/src/cloudflare-ips.ts`
- Create: `packages/infrastructure/src/cloudflare-ips.test.ts`
- Create: `packages/infrastructure/scripts/refresh-cloudflare-ips.mjs`

`cloudflare-ips.ts` holds the 15 IPv4 CIDRs from `https://api.cloudflare.com/client/v4/ips`, verified on
2026-11-04 with etag `38f79d050aa027e3be3865e495dcc9bc`. Record the etag in a comment. The refresh script
fetches the API and rewrites the file. The test asserts that every entry is a valid IPv4 CIDR and that
there are at least 10 of them. **Commit.**

### Task 14: Replace the old CDK app with one `DataStack`

The old stacks (Aurora, NAT, VPC endpoints, Lambda/API Gateway, Step Functions) were torn down in April,
and they were 97% of the old bill. Delete them; git history keeps them.

**Files:**
- Delete: `packages/infrastructure/src/stacks/*`, `packages/infrastructure/src/config.ts`
- Create: `packages/infrastructure/src/stacks/data-stack.ts`
- Create: `packages/infrastructure/src/stacks/data-stack.test.ts`
- Modify: `packages/infrastructure/src/app.ts`
- Modify: `packages/infrastructure/package.json` (bump `aws-cdk-lib` / `aws-cdk` to current; drop the
  per-stack deploy scripts)

First confirm nothing imports the old stacks: `grep -rn "infrastructure/src" packages --include=*.ts`.

**Step 1: Failing test** (`aws-cdk-lib/assertions`):

```ts
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { CLOUDFLARE_IPV4_CIDRS } from '../cloudflare-ips';
import { DataStack } from './data-stack';

function synth(adminCidr?: string) {
  const app = new App();
  const stack = new DataStack(app, 'T', { env: { account: '111111111111', region: 'us-east-1' }, adminCidr });
  return Template.fromStack(stack);
}

describe('DataStack', () => {
  it('runs Postgres 17, public, encrypted, deletion-protected, snapshot on delete', () => {
    const t = synth();
    t.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Snapshot',
      Properties: Match.objectLike({
        Engine: 'postgres',
        EngineVersion: Match.stringLikeRegexp('^17'),
        PubliclyAccessible: true,
        StorageEncrypted: true,
        DeletionProtection: true,
        BackupRetentionPeriod: 7,
        DBInstanceClass: 'db.t4g.micro',
      }),
    });
  });

  it('forces TLS', () => {
    synth().hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Parameters: Match.objectLike({ 'rds.force_ssl': '1' }),
    });
  });

  it('has no NAT gateway (the line that was half the old bill)', () => {
    synth().resourceCountIs('AWS::EC2::NatGateway', 0);
  });

  it('admits only Cloudflare ranges on 5432, never the whole internet', () => {
    const sgs = synth().findResources('AWS::EC2::SecurityGroup');
    const ingress = Object.values(sgs).flatMap((r: any) => r.Properties.SecurityGroupIngress ?? []);
    expect(ingress.map((r: any) => r.CidrIp).sort()).toEqual([...CLOUDFLARE_IPV4_CIDRS].sort());
    expect(ingress.every((r: any) => r.FromPort === 5432 && r.ToPort === 5432)).toBe(true);
  });

  it('adds the operator /32 only when given', () => {
    const sgs = synth('203.0.113.7/32').findResources('AWS::EC2::SecurityGroup');
    const cidrs = Object.values(sgs).flatMap((r: any) => r.Properties.SecurityGroupIngress ?? []).map((r: any) => r.CidrIp);
    expect(cidrs).toContain('203.0.113.7/32');
  });
});
```

**Step 2: Implementation** — `data-stack.ts`:

```ts
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as rds from 'aws-cdk-lib/aws-rds';
import { Construct } from 'constructs';
import { CLOUDFLARE_IPV4_CIDRS } from '../cloudflare-ips';

export interface DataStackProps extends cdk.StackProps {
  /** Operator /32 for running migrations from a laptop. Omit it and only Cloudflare can connect. */
  readonly adminCidr?: string;
}

export class DataStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.40.0.0/16'),
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });

    const sg = new ec2.SecurityGroup(this, 'PostgresSg', {
      vpc,
      description: 'Postgres: Cloudflare Hyperdrive and the operator only',
      allowAllOutbound: false,
    });
    for (const cidr of CLOUDFLARE_IPV4_CIDRS) {
      sg.addIngressRule(ec2.Peer.ipv4(cidr), ec2.Port.tcp(5432), `Cloudflare ${cidr}`);
    }
    if (props.adminCidr) {
      sg.addIngressRule(ec2.Peer.ipv4(props.adminCidr), ec2.Port.tcp(5432), 'Operator');
    }

    const engine = rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 });
    const parameterGroup = new rds.ParameterGroup(this, 'Params', {
      engine,
      parameters: { 'rds.force_ssl': '1', log_statement: 'ddl', log_min_duration_statement: '1000' },
    });

    const db = new rds.DatabaseInstance(this, 'Postgres', {
      engine,
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.BURSTABLE4_GRAVITON, ec2.InstanceSize.MICRO),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      publiclyAccessible: true,
      securityGroups: [sg],
      databaseName: 'democracy_watch',
      credentials: rds.Credentials.fromGeneratedSecret('dw_admin'),
      parameterGroup,
      allocatedStorage: 20,
      maxAllocatedStorage: 100,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      backupRetention: cdk.Duration.days(7),
      deleteAutomatedBackups: false,
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.SNAPSHOT,
      autoMinorVersionUpgrade: true,
    });

    new cdk.CfnOutput(this, 'Endpoint', { value: db.dbInstanceEndpointAddress });
    new cdk.CfnOutput(this, 'AdminSecretArn', { value: db.secret!.secretArn });
  }
}
```

`app.ts`:

```ts
#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { DataStack } from './stacks/data-stack';

const app = new cdk.App();
new DataStack(app, 'DemocracyWatch-Data', {
  env: { account: '113938649684', region: 'us-east-1' },
  adminCidr: app.node.tryGetContext('adminCidr'),
  description: 'democracy.watch: RDS Postgres for Cloudflare Workers via Hyperdrive',
});
cdk.Tags.of(app).add('project', 'democracy-watch');
```

Run: `pnpm --filter @democracy-watch/infrastructure test` → 5 PASS; then `pnpm --filter
@democracy-watch/infrastructure exec cdk synth` → one stack. **Commit.**

### Task 15: Deploy the data stack and migrate (needs Daniel's go-ahead)

**Step 0: Pre-flight** (added 2026-12-08 after the pre-deploy review). Daniel runs `aws sso login --profile
vpcopilot`. Then run these read-only checks:

```bash
export AWS_PROFILE=vpcopilot AWS_REGION=us-east-1
aws s3api head-bucket --bucket cdk-hnb659fds-assets-113938649684-us-east-1 --expected-bucket-owner 113938649684
aws ssm get-parameter --name /cdk-bootstrap/hnb659fds/version --query Parameter.Value   # needs >= 6
for r in deploy file-publishing cfn-exec lookup; do aws iam get-role --role-name cdk-hnb659fds-$r-role-113938649684-us-east-1 --query Role.RoleName; done
aws ec2 describe-vpcs --query 'Vpcs[].CidrBlock'     # 10.40.0.0/16 must be free; count vs the VPC quota
```

The September teardown found "zero buckets; only CDKToolkit remains". If the asset bucket or the SSM parameter
is gone, `cdk bootstrap` alone **won't** recreate a Retain bucket that was deleted outside CloudFormation.
Delete the `CDKToolkit` stack, then run `cdk bootstrap aws://113938649684/us-east-1` (with Daniel's go-ahead).

**Step 1: Deploy.** Use `--no-rollback` on the first create. The instance is deletion-protected, so a rollback
after it exists would end in ROLLBACK_FAILED, leaving a billed orphan. With `--no-rollback`, fix the cause and
deploy again.

```bash
pnpm --filter @democracy-watch/infrastructure exec cdk diff     # review: one VPC, one SG, one RDS, one secret
pnpm --filter @democracy-watch/infrastructure exec cdk deploy --no-rollback \
  -c adminCidr=$(curl -s https://checkip.amazonaws.com)/32
```

Then migrate over verified TLS. **Never type or print a password:** read it from Secrets Manager into a
variable in the same command (history and transcripts then show only the variable name).

```bash
curl -so "$SCRATCH/rds-global-bundle.pem" https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
ADMIN_PW=$(aws secretsmanager get-secret-value --secret-id <AdminSecretArn> --query SecretString --output text | jq -r .password)
DATABASE_URL="postgres://dw_admin:$(jq -rn --arg p "$ADMIN_PW" '$p|@uri')@<endpoint>:5432/democracy_watch?sslmode=verify-full&sslrootcert=$SCRATCH/rds-global-bundle.pem" \
  pnpm --filter @democracy-watch/database migrate
unset ADMIN_PW
```

Expected: 001–014 run, and a second run skips all of them. **Then remove the operator ingress rule**
(redeploy without `-c adminCidr`).

### Task 16: App role and Hyperdrive

**Files:** `packages/database/src/roles/app-role.sql`, `packages/database/src/apply-app-role.ts`
(`pnpm --filter @democracy-watch/database app-role`), and the `AppSecret` (`democracy-watch/dw_app`) in DataStack.

- `dw_app` gets data access only: DML on all tables, USAGE+SELECT on sequences (no `setval`), read-only on
  `public.schema_migrations`, no DDL. Role timeouts are statement 30 s, idle-in-transaction 60 s, lock 10 s.
  Database-wide default privileges cover tables, sequences *and schemas* that `dw_admin` creates later.
- **The password never appears in plaintext anywhere but Secrets Manager and Hyperdrive.** CDK generates it.
  `apply-app-role` sends only a client-side SCRAM-SHA-256 verifier, because `log_statement=ddl` would log a
  plaintext `ALTER ROLE ... PASSWORD`. Don't write the password into the SQL.
- On RDS, `dw_admin` is `rds_superuser`, not a superuser, so the SQL must not name SUPERUSER, REPLICATION or
  BYPASSRLS, even to turn them off. Test it locally with a **non-superuser** `dw_admin`, as RDS has.

```bash
# operator /32 open (deploy -c adminCidr=...), then:
DATABASE_URL=<dw_admin verify-full URL, built as in Task 15> DW_APP_SECRET_ID=democracy-watch/dw_app \
  pnpm --filter @democracy-watch/database app-role
```

**CA: Hyperdrive accepts ONE certificate.** Cloudflare refuses multi-cert bundles: both the 114-cert global
bundle and the 3-root us-east-1 bundle fail. Upload only the root the instance is pinned to (RDS_CA_RSA2048_G1),
never an intermediate (RDS rotates those).

```bash
curl -so "$SCRATCH/us-east-1-bundle.pem" https://truststore.pki.rds.amazonaws.com/us-east-1/us-east-1-bundle.pem
awk '/BEGIN CERT/{n++} n==1' "$SCRATCH/us-east-1-bundle.pem" > "$SCRATCH/rds-us-east-1-rsa2048-g1.pem"
openssl x509 -in "$SCRATCH/rds-us-east-1-rsa2048-g1.pem" -noout -subject -fingerprint -sha256
#   CN=Amazon RDS us-east-1 Root CA RSA2048 G1, SHA256 E4:CE:41:D0:…:4B:68
npx wrangler cert upload certificate-authority --ca-cert "$SCRATCH/rds-us-east-1-rsa2048-g1.pem" --name rds-us-east-1-rsa2048-g1
APP_PW=$(aws secretsmanager get-secret-value --secret-id democracy-watch/dw_app --query SecretString --output text | jq -r .password)
npx wrangler hyperdrive create dw-postgres --origin-host <endpoint> --origin-port 5432 --database democracy_watch \
  --origin-user dw_app --origin-password "$APP_PW" --sslmode verify-full --ca-certificate-id <id> \
  --origin-connection-limit 20      # max_connections is 79 on db.t4g.micro; leave room for admin and migrations
unset APP_PW
```

Then remove the operator /32 (redeploy without `-c adminCidr`).

### Task 17: `packages/edge-health`, the first Worker on Hyperdrive

**Files:** `packages/edge-health/{package.json,wrangler.jsonc,tsconfig.json,vitest.config.ts,worker-configuration.d.ts,src/index.ts,test/index.test.ts}`
(commit `worker-configuration.d.ts`, as holding does: CI typechecks against it and never runs `wrangler types`)

These are the same shape as `packages/holding`, plus `"compatibility_flags": ["nodejs_compat"]`, a
`pg` (≥ 8.16.3) dependency, and:

```jsonc
"hyperdrive": [{ "binding": "HYPERDRIVE", "id": "<id from Task 16>",
                 "localConnectionString": "postgres://dw:dw@localhost:5432/democracy_watch" }]
```

`GET /health/db` connects with `new Client({ connectionString: env.HYPERDRIVE.connectionString })`, runs
`SELECT extversion, now() AS ts FROM pg_extension WHERE extname = 'vector'`, and returns
`{ ok, pgvector, ms }`. On failure it returns a 503 with a generic body and logs the error (never echo
it). Every other path returns 404.

**Keep the `now()`.** Hyperdrive caches SELECTs by default (max_age 60 s, swr 15 s) but never caches a query that
calls a STABLE/VOLATILE function. Without `now()`, `/health/db` would answer from cache, so the dead-man's
switch could stay green with RDS down and Task 18 would measure cache hits. Hyperdrive id:
`79e9674a14ce4d6998d906036d4ae54e` (`dw-postgres`).

Test (runs in CI against the service container): `/health/db` → 200, `ok: true`, `pgvector` non-null.
This endpoint later becomes the dead-man's switch target. **Commit.**

### Task 18: Measure, then record

Deploy `edge-health`. Run 50 requests to `/health/db` (uncached, a real RDS round trip) and 50 to a cacheable
variant (for example `?cached=1`, the same query without `now()`). Record cold and warm p50/p95 for both in this
file under **Results**, along with the date and the client location. These numbers are the input to the M3
rendering decision.

**Script rules (from the Task 17 review).** `/health/db` sits behind one shared rate-limit key, 100 requests per
10 s per Cloudflare location, and a 429 returns in a few ms without touching the database. So: send requests one
at a time, wait at least 10 s between the uncached and cached sets (and after any warm-up), and **keep only
samples with status 200 and `ok: true`**; fail the run on anything else rather than averaging 429s into p50.
Decide on purpose whether `?cached=1` shares the `health-db` key (a separate key keeps the measurement from
starving the probe). The handler routes on the pathname only, so `?cached=1` must be added explicitly; today it
returns the uncached probe.

---

## Results

*(filled in as tasks complete)*

- **2026-11-04 — Tasks 1–3 done (not yet committed).** `packages/holding`: 7/7 tests pass in workerd,
  `tsc` is clean, and the dry-run bundle is 3.53 KiB with no bindings. **Gotcha:** vitest 5 needs Vite ≥ 6,
  but the workspace hoists Vite 5 from the older vitest 2 packages, so `vite` is pinned in the package.
  Then Task 4 (Daniel runs `wrangler login`).
- **2026-11-04 — Task 4 done.** Cloudflare account: **"Dan@railheadlabs.com's Account"**
  (`7667a089f158acb4987e305681b3ec71`). Daniel chose to keep democracy.watch's Workers, zone and registrar
  there rather than in a separate account. Live at https://democracy-watch-holding.railhead-labs-site.workers.dev
  (version `b5519043`). Verified with curl: `/` 200 · legacy paths 503 + `retry-after: 86400` + `no-store` ·
  robots 200 · favicon 404 · POST 405 · CSP/HSTS/nosniff present.
  **Gotcha:** `pnpm --filter X deploy` runs pnpm's built-in `deploy`, not the script. Use `pnpm --filter X run deploy`.
- **2026-11-05 — Task 6 done; Task 5 folded into it.** The zone `democracy.watch` (id
  `3c01181e602a67eed3a15f61a0179897`, Free, **pending**) was created with `cf` in the railheadlabs account.
  Assigned nameservers: **`tadeo.ns.cloudflare.com`, `vita.ns.cloudflare.com`**. Nine records: 3× Google MX,
  `google-site-verification` TXT (found at the apex; the Oct snapshot missed it), apex A `76.76.21.21` and
  `www` CNAME `cname.vercel-dns.com` (DNS-only, Vercel until Task 8), plus the mail fixes: SPF; DKIM **moved**
  to `google._domainkey` (byte-identical 410-char key); DMARC `p=none`. Parity was checked against
  `ns-cloud-b1.googledomains.com`: every A/AAAA/CNAME/MX is identical, and the apex TXT differs only by
  removing the stray DKIM and adding SPF. Squarespace DNS was left untouched, so it is the rollback path.
- **2026-11-05 — Task 7 started.** Daniel found a `dev` CNAME → `cname.vercel-dns.com` in the Squarespace UI (the
  name-probing missed it, which is exactly why the UI check is a step). It was added to the zone as DNS-only. The
  DKIM key in Google Admin (selector `google`) is byte-identical to the zone's `google._domainkey`. The
  nameservers were switched at Squarespace, and registry RDAP shows `tadeo`/`vita` as of 19:35 UTC; resolvers are
  propagating. Next: zone Active → Daniel clicks "Start authentication" and sends a test email → Task 8.
  Squarespace locks DNS editing after a nameserver change, so nothing can bridge the gap there. Google's
  resolver had the old delegation cached at a 21600 s TTL, so DKIM verification waits up to about 6 h.
- **2026-11-05 — Task 10 done (uncommitted).** `sslConfigFromUrl` is wired into **both** `migrate.ts` and
  `seed.ts` (seed had the same `ssl: false` bug); 6 tests pass and `tsc` is clean. The old Lambda
  `*-handler.ts` files were left alone. **Docker isn't available on this laptop**, so real-Postgres tests
  run in CI only, unless Docker or a local Postgres is installed.
- **2026-11-05 19:42 UTC — Task 7 done.** The zone is **active**, and Google's resolver sees the Cloudflare
  nameservers plus DKIM and DMARC. It took about 8 minutes, not 6 hours: Google refreshed early. Next:
  Daniel retries "Start authentication" and sends a test email; then Task 8.
- **2026-12-08 — Task 5 verified.** Daniel's test message from `dan@democracy.watch` to an outside Gmail account
  showed `dkim=pass header.i=@democracy.watch header.s=google`, `spf=pass` and `dmarc=pass (p=NONE)`, so Google
  Admin's DKIM signing is on. DMARC is still `p=none`; moving it to `p=quarantine` awaits Daniel's OK.
- **2026-12-08 — Task 8 done (Vercel cleanup is Daniel's).** `dev.democracy.watch` was added: Daniel wants it on
  Cloudflare too. It was a Vercel SSO-protected preview, so the Worker (`f91faa8`) sends
  `x-robots-tag: noindex, nofollow` and a disallow-all robots.txt on every host except the apex and www. Sequence:
  the old zone was exported as a backup, the apex A and the `www`/`dev` CNAMEs (Vercel) were deleted, and the
  Worker was immediately deployed with three custom domains (version `7bae8b09`). Verified with curl on all
  three hosts: `/` 200 from Cloudflare, `/members` 503 + `retry-after: 86400`, the security headers present, the
  noindex header only on dev, and MX/DKIM/DMARC unchanged via 8.8.8.8. Then `workers_dev: false` was redeployed
  (version `6a61a76c`), and workers.dev now returns 404. **Gotchas:** wrangler's OAuth token had expired and
  can't refresh non-interactively (Daniel re-ran `wrangler login`); `cf dns records delete` needs `--force` or
  it prints "Aborted." and exits 0. **Open:** plain `http://` serves 200 instead of redirecting (Vercel used
  to redirect); the fix is the zone setting `always_use_https=on`, which awaits Daniel's OK.
- **2026-12-08 — Follow-ups, approved by Daniel.** Zone setting `always_use_https=on`: `http://` on all three
  hosts now 301s to the same path over https. DMARC tightened to `p=quarantine` (`rua` unchanged). Daniel
  removed the three domains from the Vercel project. **Task 9 started:** Daniel unlocked the domain at
  Squarespace; RDAP shows status `active` with no `clientTransferProhibited` (changed 16:42 UTC), no DS records,
  and an expiry of 2027-01-26. Next: request the auth code at Squarespace (it is emailed to the registrant
  contact), enter it at Cloudflare → Domain Registration → Transfer, then approve the release at Squarespace.
- **2026-12-08 — Task 11 done: CI is green** (run `48137810694`, 1m34s). On `pgvector/pgvector:pg17` all 14
  migrations apply, and the second run skips every one. tsc is clean in every package, the build (the web app
  included) passes, and all **249 tests** run and pass. Deviations from the plan's YAML: current action majors
  (checkout v7, setup-node v7 with an explicit `cache: pnpm`, pnpm/action-setup v6 reading `packageManager`),
  Node from `.nvmrc` (20 → 24), `shell: bash` for pipefail, and an added typecheck step. **Gotchas:** the
  typecheck must run *after* `pnpm build`, because packages resolve `@democracy-watch/shared` types from its
  `dist/` (run 1 failed on a fresh checkout; a laptop with a stale dist hides it). Writing CI also exposed two
  breakages nobody had seen: all 56 web tests had failed since `ec06be2` (the holding package's vite 8 pin let
  @vitejs/plugin-react link vite 8 and set JSX via `oxc`, which vitest 2's vite 5 ignores; fixed in `a1e0f66` by
  declaring vite ^5.4.21 in web), and infrastructure's empty test suite exited 1 (`bf1d3d1`). The branch is now
  pushed; push with `gh auth git-credential` because the keychain credential is kubenetlabs.
- **2026-12-08 — Task 12 done.** Real-Postgres tests #2 (`5e2c6a7`), #1 (`4417890`) and #10 (`f891187`), each
  committed separately and each **seen to fail against its defect**: #2 with the September defect restored, and
  with only the reaper half of it ("expected 'pending' to be 'dead'"); #1 without `FOR UPDATE SKIP LOCKED`, 5/5
  runs, 320 of 400 items double-claimed; #10 with a read-then-write `tryConsume`, 5/5 runs, 40 of 40 granted
  against capacity 10. **Prerequisite (`bf669b0`):** the shared pool only read Secrets Manager and always forced
  TLS, so the queue could not reach any Postgres by URL. `pgConfigFromUrl` (moved to shared, percent-decoding,
  no `connectionString`, because pg lets the URL's `sslmode` override `ssl`) now serves getPool, migrate and seed.
  **Gotchas:** turbo's strict env mode stripped `DATABASE_URL`, so CI would have *skipped* these tests and stayed
  green. turbo.json now declares it, and the suites throw when `CI` is set without it. An 11-agent adversarial
  review surfaced two minor, local-only issues, fixed in the following commit (test results no longer cached;
  migrate/seed build shared first). Docker Desktop is now on the laptop: local runs use
  `pgvector/pgvector:pg17` on 127.0.0.1:54329.
- **2026-12-08 — Tasks 13 and 14 done (CI green).** T13 `86e0cbf`: Hyperdrive connects from Cloudflare's
  standard published ranges (its firewall docs, since 2025-03), so `src/cloudflare-ips.ts` is **generated** by
  `scripts/refresh-cloudflare-ips.mjs` (15 IPv4 + 7 IPv6, etag `38f79d05…`, unchanged since 11-04). The tests also
  reject host bits set (EC2 refuses them; verified by injection), duplicates and 0.0.0.0/0. T14 `bc91ec8`: the old
  stacks are deleted, and `DataStack` matches the plan, plus `caCertificate: RDS_CA_RSA2048_G1` (so the CA Task 16
  verifies against can't drift). 12 assertions pass; `cdk synth` with no AWS credentials gives one stack.
  aws-cdk-lib 2.278, CLI 2.1149. **Gotchas:** synth warns `PubliclyAccessible` (CloudFormation-Validate W9011).
  It's deliberate, and neither `Annotations.acknowledgeWarning` on the L2 nor on the L1 silences this CLI-side
  check, so it's documented in a comment instead. The default-SG restriction adds a tiny custom-resource Lambda.
- **2026-12-08 — Task 15 done; a $100/month budget was added at Daniel's request.** The pre-flight passed:
  the asset bucket, all five cdk roles, and bootstrap v30 are present, so no re-bootstrap. The only other VPC is
  10.20.0.0/16 (quota 5). `cdk deploy --no-rollback` created the stack in 597 s. Endpoint
  `democracy-watch.csj8u08qkf6m.us-east-1.rds.amazonaws.com`, Postgres **17.9**, pgvector **0.8.1**, pg_trgm 1.6.
  Migrations 001–014 ran over `sslmode=verify-full` (TLS 1.3, RDS global bundle); a second run skipped all 14.
  The server refused three bad connections: no TLS (`pg_hba … no encryption`), the right CA with the IP instead of
  the hostname (altname mismatch), and the system CA store (chain not trusted). The operator /32 was then removed
  by redeploying without `-c adminCidr`. The live SG matches the 15 Cloudflare IPv4 CIDRs in code exactly, and
  the laptop now times out. **Admin access from now on:** redeploy with `-c adminCidr=<ip>/32`, do the work,
  redeploy without it. **Budget:** a separate stack, `DemocracyWatch-Cost` (`cost-stack.ts`, 3 tests), deployed
  in 13 s. AWS Budget `democracy-watch-monthly`: $100/month, `TagKeyValue user:project$democracy-watch`, because
  the account is shared (it spent $33.47 in November on other work, and it already has a $325 account-wide
  budget). Alerts at 50/80/100% actual and 100% forecast. The recipient comes from SSM
  `/democracy-watch/alerts/email` at deploy time, so no address is in the repo. **Open:** the `project` cost
  allocation tag can't be activated until Billing has seen it ("Tag keys not found: project", up to 24 h).
  Until then the budget reads $0. On 12-09, run `aws ce update-cost-allocation-tags-status
  --cost-allocation-tags-status TagKey=project,Status=Active`.
- **2026-12-08 — Task 16 done.** The `dw_app` role and Hyperdrive config **`dw-postgres` =
  `79e9674a14ce4d6998d906036d4ae54e`** (verify-full, CA `rds-us-east-1-rsa2048-g1` =
  `dc352f6a-fd34-4147-80fe-b7726d076d3b`, origin connection limit 20, caching on). Before production, a 6-agent
  adversarial review confirmed 3 plan defects. (1) Passwords were pasted into commands: they now come from
  variables. (2) The global CA bundle would be refused: only the one root is uploaded. (3) A cacheable
  `/health/db` would make the dead-man's switch blind: it now uses `now()`. Also adopted: no sequence UPDATE,
  database-wide default privileges (new schemas covered), and a JSON.parse error that can't echo the secret.
  **Caught before running:** on PG16+, only a true superuser may name SUPERUSER/REPLICATION/BYPASSRLS in ALTER ROLE.
  A dry run with a superuser admin would have hidden it, so the local dry run mirrored RDS (non-superuser
  `dw_admin` with CREATEROLE). Local: 50/50 checks, including a schema created afterwards. **Production, as
  dw_app over verify-full:** 47/47. It reads all 29 tables, has DML, `FOR UPDATE SKIP LOCKED`, nextval, pgvector
  and pg_trgm, and is refused setval, schema_migrations writes, TRUNCATE, CREATE/ALTER/DROP, and CREATE
  SCHEMA/ROLE/EXTENSION. The RDS logs (1012 lines) hold the SCRAM verifier and **neither plaintext password**.
  The single root alone verifies the live server (leaf SAN = endpoint, issuer "Subordinate CA RSA2048 G1.A.7",
  leaf expires 2027-12-08; RDS sends the intermediate). Creating the Hyperdrive config makes Cloudflare connect
  to the origin, which proves that Cloudflare's IPs get through the SG and pass verify-full as dw_app. The
  operator /32 was removed afterwards, and the live SG again matches the 15 code CIDRs. **Side effect fixed:**
  the nextval probe consumed `public.policy_areas_id_seq` (the table is empty), so it was reset with
  `setval(…, 1, false)`.
- **2026-12-08 — Task 17 done.** `packages/edge-health` (`democracy-watch-edge-health`): `GET /health/db` runs
  the `now()` probe through Hyperdrive `79e9674a…` and returns `{ ok, pgvector, ms }`. Other paths get 404;
  other methods on `/health/db` get 405. Not deployed (Task 18 deploys). **Deviations from the spec, on
  purpose:** (1) a Workers Rate Limiting binding, `DB_PROBE_LIMITER` (namespace `1701`, 100/10 s per location,
  one shared key), because every call is a real RDS round trip and the endpoint is public. Over the limit it
  returns 429 without touching the database. (2) `workers_dev: true`, `preview_urls: false`: Task 18 measures on
  the workers.dev URL until a real hostname is chosen. (3) pg's `connectionTimeoutMillis` and `query_timeout`
  are both 5 s, so a dead database answers 503 instead of hanging (worst case is about 10 s, since the two run
  one after the other). (4) Failure logs carry only the error class, the SQLSTATE, or a fixed label
  (`query_timeout`/`connect_timeout`/`terminated`/`socket`/`other`), never the message. **Bug found and fixed
  while testing:** pg-cloudflare's `end()` closes its own socket, so workerd rejects the pending read with a
  TypeError that has no code. pg ignores only ECONNRESET/EPIPE while ending, so it emitted `'error'`, which would
  have logged a false client error on *every successful probe*. Errors after closing starts are now ignored, and
  a test went red without the fix and green with it. **Review:** 4 lenses, 26 skeptics. Adopted: the offline
  skip gate (the database tests skip without `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` or
  `DATABASE_URL` and throw if CI is set, as `integration-db.ts` does), regenerated types, fixed error labels,
  and the Task 18 script rules above. Refuted: the limiter can't protect the 100k/day quota (the account-wide
  Workers request cap binds first anyway), and Hyperdrive's connect can't hang in production the way the local
  port-1 test did. Tests: 9 (5 without a database). Local runs: 9/9 against `dw-pg-test` with either variable,
  5 passed and 4 skipped offline, and a hard failure under `CI=1` with no database. `wrangler deploy --dry-run`:
  201 KiB, 41.5 KiB gzip. `turbo.json` passes the Hyperdrive variable through to tests (strict env mode).
- **2026-12-09 (UTC) — Task 18 done.** `edge-health` deployed to its workers.dev URL, on the account's shared
  `railhead-labs-site` subdomain (moved to `health.democracy.watch` later the same day, see below; first deploy
  03:13Z; the first `wrangler
  deploy` uploaded, then failed with "Worker does not exist [10007]" on the follow-up call, and a re-run succeeded).
  Added `?cached=1` (the same lookup without `now()`, under its own limiter key) and `connect_ms`/`query_ms`/`cached`
  fields. A test stubs pg and proves that plain `/health/db` always sends the `now()` probe; it fails if the two
  queries are swapped. **Method:** `packages/edge-health/scripts/measure.mjs`. Per series, 50 sequential requests,
  each a fresh `curl` (new TCP and TLS). Live first, then a 15 s gap, then cached. Every one of 200 samples was 200
  with `ok: true` and `pgvector` 0.8.1 (the RDS value). **Client:** the operator's laptop in Santa Fe, NM.
  Anycast sent every request to the **PHX** colo, about 600 km away in a straight line. Even so, the
  client-to-PHX TLS handshake (about one round trip) had p50 63–66 ms and a minimum of 55 ms. So this connection's
  round trip to Cloudflare is high (about 55–65 ms to a colo about 600 km away; whether the route or the access
  link is to blame wasn't measured), and the client-side numbers are not representative. RDS is in us-east-1. Smart Placement is off.

  | Series | Cold (run 1, n=1) | Warm p50 / p95 (n=49, run 1) | Warm p50 / p95 (run 2) |
  |---|---|---|---|
  | Live `server ms` (connect + query) | 156 (24 + 132) | 80 / 104 (10 + 68) | 78 / 89 (11 + 67) |
  | Live client TTFB after TLS | 251 | 156 / 190 | 142 / 180 |
  | Cached `server ms` (connect + query) | 72 (11 + 61), a cache miss | 14 / 26 (10 + 4) | 16 / 27 |
  | Cached client TTFB after TLS | 149 | 77 / 145 | 78 / 111 |

  **Reading it (input to M3):**
  - **One uncached query costs about 10 ms to connect to Hyperdrive, plus one round trip from the Worker's
    colo to us-east-1:** about 58–68 ms from PHX. It is not database work: the same lookup served from the
    cache takes 2–7 ms. It scales with the number of queries a page runs one after another, and with the colo's
    distance from us-east-1. Colos near IAD would see far less, and colos in Europe or Asia far more. So "80 ms
    per render" is **not** a general number.
  - **The cached numbers are best-case cache hits:** one identical query hammered within a single 60 s
    `max_age`, at one colo. Real hit rates for parameterized, sparse M3 traffic weren't measured, and a miss costs
    as much as an uncached query (61 and 86 ms were observed at PHX). Page-level caching (ISR), not Hyperdrive's
    60 s cache, is what keeps RDS off the hot path.
  - **Cold numbers are one sample each and come from run 1 only.** The live cold cost of 156 ms is mostly one
    extra round trip to the origin on the first query. `server ms` doesn't include isolate start-up, and the
    client sees about 20 ms more. Run 1's cached "cold" is a cache miss on a Worker that was already warm. Run 2's
    first samples were warm (its cached first sample hit run 1's still-fresh cache entry), so run 2 only repeats
    the warm figures.
  - **Not measured:** Smart Placement (Worker next to RDS: cheap queries, longer client leg), a second client
    region, and real cache hit rates.
- **2026-12-09 16:30 UTC — edge-health moved to `health.democracy.watch`; workers.dev off.** Daniel doesn't want
  the shared `railhead-labs-site` workers.dev subdomain in a public URL. So, like the holding Worker (Task 8),
  `edge-health` now has a custom-domain route (`health.democracy.watch`, an AAAA record Cloudflare manages) and
  `workers_dev: false`. It was done in two deploys, so a working URL always existed: first the route with
  workers.dev still on (version `42fcf730`; the new host returned 200 with `ok: true` on the first try), then
  workers.dev off (version `36dc42e3`). Verified: the old workers.dev URL returns 404 (Cloudflare error 1042),
  `https://health.democracy.watch/health/db` returns 200 with `no-store` and `noindex`, and `http://` 301s to
  https (the zone's `always_use_https`). `preview_urls` stays false. **Run 3**, the same script against the new
  host from Santa Fe, NM: 100/100 samples were 200 with `ok: true`, pgvector 0.8.1, all at PHX, and the TLS
  handshake p50 was 61–63 ms (min 53). Warm live `server ms` p50 75 / p95 86 (9 + 64); client TTFB after TLS
  148 / 177. Warm cached p50 12 / p95 18 (9 + 3); TTFB 76 / 117. These are within the run-to-run spread of
  runs 1 and 2, so this test shows no measurable latency difference from the custom domain (one run, one client,
  PHX only). The Worker had already served the verification curls, so run 3's first samples may not have been
  cold. Still, its first live sample was the slowest of its series: 116 ms (15 + 101), TTFB 202. Its first cached
  sample was a cache miss: 84 ms, 76 of it the query.
- **2026-12-09 16:45 UTC — Cost allocation tag active (Daniel's OK).** `aws ce update-cost-allocation-tags-status
  --cost-allocation-tags-status TagKey=project,Status=Active` returned no errors, and `list-cost-allocation-tags`
  now shows `project` as `Active`. The `democracy-watch-monthly` budget ($100) filters on
  `user:project$democracy-watch`. It still shows $0.00 actual: Billing applies a newly active tag to cost data
  within about 24 h, and only from activation onward. So the first day or so of RDS spend (since 12-08) won't
  count against the budget unless a tag backfill is requested.
