import { HOLDING_PAGE } from './page';

const HTML = 'text/html; charset=utf-8';
const RETRY_AFTER_SECONDS = '86400';
const ROBOTS = 'User-agent: *\nAllow: /\n';
const ROBOTS_DISALLOW = 'User-agent: *\nDisallow: /\n';

// Only these hosts may be indexed. Every other host (dev.democracy.watch, workers.dev) serves the same page
// but tells crawlers to stay out, so it never competes with the real site in search results.
const INDEXABLE_HOSTS = new Set(['democracy.watch', 'www.democracy.watch']);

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
  indexable = true,
): Response {
  return new Response(method === 'HEAD' ? null : body, {
    status,
    headers: {
      ...SECURITY_HEADERS,
      ...(indexable ? {} : { 'x-robots-tag': 'noindex, nofollow' }),
      ...headers,
    },
  });
}

export default {
  async fetch(request): Promise<Response> {
    const { method } = request;
    if (method !== 'GET' && method !== 'HEAD') {
      return respond(method, null, 405, { allow: 'GET, HEAD' });
    }

    const { pathname, hostname } = new URL(request.url);
    const indexable = INDEXABLE_HOSTS.has(hostname);
    switch (pathname) {
      case '/':
        return respond(method, HOLDING_PAGE, 200, {
          'content-type': HTML,
          'cache-control': 'public, max-age=300',
        }, indexable);
      case '/robots.txt':
        return respond(method, indexable ? ROBOTS : ROBOTS_DISALLOW, 200, {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'public, max-age=3600',
        }, indexable);
      case '/favicon.ico':
        return respond(method, null, 404, { 'cache-control': 'public, max-age=3600' }, indexable);
      default:
        // Every legacy app URL: "temporarily unavailable", so crawlers keep the URL for the rebuild.
        return respond(method, HOLDING_PAGE, 503, {
          'content-type': HTML,
          'retry-after': RETRY_AFTER_SECONDS,
          'cache-control': 'no-store',
        }, indexable);
    }
  },
} satisfies ExportedHandler;
