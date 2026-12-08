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

  it('lets the production hosts be indexed', async () => {
    for (const origin of [ORIGIN, 'https://www.democracy.watch']) {
      for (const path of ['/', '/members', '/robots.txt']) {
        const res = await SELF.fetch(`${origin}${path}`);
        expect(res.headers.get('x-robots-tag'), `${origin}${path}`).toBeNull();
      }
      const robots = await (await SELF.fetch(`${origin}/robots.txt`)).text();
      expect(robots, origin).toContain('Allow: /');
    }
  });

  it('keeps every other host (dev, workers.dev) out of search indexes', async () => {
    for (const origin of ['https://dev.democracy.watch', 'https://democracy-watch-holding.example.workers.dev']) {
      for (const path of ['/', '/members', '/robots.txt', '/favicon.ico']) {
        const res = await SELF.fetch(`${origin}${path}`);
        expect(res.headers.get('x-robots-tag'), `${origin}${path}`).toBe('noindex, nofollow');
      }
      const robots = await (await SELF.fetch(`${origin}/robots.txt`)).text();
      expect(robots, origin).toBe('User-agent: *\nDisallow: /\n');
    }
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
