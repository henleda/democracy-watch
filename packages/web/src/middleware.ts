import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

export function middleware(request: NextRequest) {
  if (process.env.NEXT_PUBLIC_PROJECT_PAUSED !== 'true') {
    return NextResponse.next();
  }

  const { pathname } = request.nextUrl;

  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/api') ||
    pathname === '/paused' ||
    pathname === '/logo.png' ||
    pathname === '/favicon.ico' ||
    pathname === '/robots.txt'
  ) {
    return NextResponse.next();
  }

  const url = request.nextUrl.clone();
  url.pathname = '/paused';
  return NextResponse.rewrite(url);
}

export const config = {
  matcher: '/((?!_next/static|_next/image|favicon.ico|logo.png|robots.txt).*)',
};
