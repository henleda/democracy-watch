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
        return respond(method, HOLDING_PAGE, 200, {
          'content-type': HTML,
          'cache-control': 'public, max-age=300',
        });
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
