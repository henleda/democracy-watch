// Task 18: sequential latency series against edge-health. Usage: node scripts/measure.mjs <base-url> <out.json>
// Sends 50 live then 50 ?cached=1 requests one at a time (under the 100/10 s limiter), 15 s apart, and aborts on any
// response that is not 200 with ok: true. The first sample of each series is reported as "cold" (n=1): only
// meaningful on the first run after a deploy, and for the cached series only if more than 75 s have passed since
// the last ?cached=1 call (Hyperdrive max_age 60 s + stale-while-revalidate 15 s).
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [base, out] = process.argv.slice(2);
const N = 50;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function once(url) {
  // A fresh curl per request: new TCP+TLS each time, like a first visit. ttfb_after_tls isolates the server side.
  const fmt = '%{http_code} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total}\\n';
  const raw = execFileSync('curl', ['-sS', '-D', '-', '-o', '/dev/stdout', '-w', `\n__W__ ${fmt}`, url], { encoding: 'utf8' });
  const [head, rest] = raw.split(/\r?\n\r?\n/, 2).length === 2 ? [raw.slice(0, raw.search(/\r?\n\r?\n/)), raw.slice(raw.search(/\r?\n\r?\n/)).trim()] : [raw, ''];
  const [bodyText, w] = rest.split('\n__W__ ');
  const [code, tConnect, tTls, tStart, tTotal] = w.trim().split(' ').map(Number);
  const ray = /cf-ray:\s*(\S+)/i.exec(head)?.[1] ?? '';
  const body = JSON.parse(bodyText);
  return {
    status: code,
    colo: ray.split('-').pop(),
    body,
    client_total_ms: Math.round(tTotal * 1000),
    client_ttfb_after_tls_ms: Math.round((tStart - tTls) * 1000),
    client_tls_ms: Math.round((tTls - tConnect) * 1000),
  };
}

async function series(label, url) {
  const samples = [];
  for (let i = 0; i < N; i++) {
    const s = once(url);
    if (s.status !== 200 || s.body.ok !== true) {
      throw new Error(`${label} #${i}: status ${s.status} body ${JSON.stringify(s.body)}; run aborted`);
    }
    samples.push(s);
  }
  return { label, url, samples };
}

const pct = (xs, p) => {
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)];
};

function summarize({ label, samples }) {
  const [cold, ...warm] = samples;
  const fields = {
    server_ms: (s) => s.body.ms,
    connect_ms: (s) => s.body.connect_ms,
    query_ms: (s) => s.body.query_ms,
    client_ttfb_after_tls_ms: (s) => s.client_ttfb_after_tls_ms,
    client_total_ms: (s) => s.client_total_ms,
  };
  const row = { label, colos: [...new Set(samples.map((s) => s.colo))], cached_flag: [...new Set(samples.map((s) => s.body.cached))] };
  for (const [k, f] of Object.entries(fields)) {
    const ws = warm.map(f);
    row[k] = { cold: f(cold), warm_p50: pct(ws, 50), warm_p95: pct(ws, 95), warm_min: Math.min(...ws), warm_max: Math.max(...ws) };
  }
  return row;
}

const started = new Date().toISOString();
const live = await series('live', `${base}/health/db`);
await sleep(15_000); // a fresh rate-limit window; the cached variant also has its own key
const cached = await series('cached', `${base}/health/db?cached=1`);
const result = { started, finished: new Date().toISOString(), n: N, summary: [summarize(live), summarize(cached)], raw: { live, cached } };
writeFileSync(out, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result.summary, null, 2));
