/**
 * Single baseline for browser origins: CORS (index.ts) and Better Auth trustedOrigins (auth.ts).
 * Dev-only dynamic patterns (localhost, LAN, Tailscale, emulator) live in DEV_ORIGIN_PATTERNS.
 */

import 'dotenv/config';

const PROD_DOMAIN = 'clustercluster.de';

/** Log only when AUTH_DEBUG=1 or AUTH_DEBUG=true */
export function authDebug(label: string, data?: unknown): void {
  if (process.env.AUTH_DEBUG !== '1' && process.env.AUTH_DEBUG !== 'true') return;
  console.log(`[Auth Debug] ${label}`, data ?? '');
}

const DEV_ORIGIN_PATTERNS: readonly RegExp[] = [
  /^http:\/\/localhost:\d+$/,
  /^http:\/\/192\.168\.\d+\.\d+:\d+$/,
  /^https?:\/\/10\.0\.2\.2(:\d+)?$/,
  /^https?:\/\/[^/]+\.ts\.net(:\d+)?$/,
];

export function parseExtraOrigins(): string[] {
  const raw = process.env.TRUSTED_ORIGIN_EXTRA?.trim();
  if (!raw) return [];
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function isLanLikeDevOrigin(origin: string): boolean {
  return DEV_ORIGIN_PATTERNS.some((re) => re.test(origin));
}

function corsBaseList(): string[] {
  const betterAuth = process.env.BETTER_AUTH_URL?.replace(/\/$/, '');
  return [
    'http://localhost:4000',
    'http://localhost:8081',
    'https://expo.clustercluster.de',
    ...(betterAuth ? [betterAuth] : []),
    ...parseExtraOrigins(),
  ];
}

/** Hono CORS: allow origin string or null (no Origin header). */
export function resolveCorsOrigin(origin: string | null): string | null {
  if (!origin) return null;
  if (corsBaseList().includes(origin)) return origin;
  if (isLanLikeDevOrigin(origin)) return origin;
  authDebug('CORS: rejected origin', { origin });
  return null;
}

export function getTrustedStaticOrigins(isProduction: boolean): string[] {
  const base = isProduction
    ? [
        'https://expo.clustercluster.de',
        'https://appleid.apple.com',
        'empathy-link://',
      ]
    : [
        'http://localhost:8081',
        'https://expo.clustercluster.de',
        'https://appleid.apple.com',
        'empathy-link://',
      ];
  return [...base, ...parseExtraOrigins()];
}

/** Better Auth trustedOrigins: static list + dynamic dev origins when Origin matches DEV patterns. */
export function buildTrustedOrigins(
  request: Request | undefined,
  isProduction: boolean
): string[] {
  const staticOrigins = getTrustedStaticOrigins(isProduction);
  if (!request) return staticOrigins;
  const origin = request.headers.get('origin');
  authDebug('trustedOrigins request', {
    origin: origin ?? '(no origin header)',
    method: request.method,
    url: request.url,
  });
  if (!isProduction && origin && isLanLikeDevOrigin(origin)) {
    authDebug('trustedOrigins: static + dynamic dev origin', { origin });
    return [...staticOrigins, origin];
  }
  authDebug('trustedOrigins: static only', {
    origin: origin ?? '(none)',
    mayCause403: !!origin && !staticOrigins.includes(origin),
  });
  return staticOrigins;
}

/**
 * Canonical public API URL for Better Auth baseURL.fallback (OAuth redirect_uri).
 * Production: BETTER_AUTH_URL or BACKEND_URL.
 * Development: TAILSCALE_BACKEND_URL, else BETTER_AUTH_URL (non-prod domain), else BACKEND_URL (non-prod), else omit (request host).
 */
export function resolvePublicApiUrl(): string | undefined {
  const isProduction = process.env.NODE_ENV === 'production';
  const clean = (s: string) => s.replace(/\/$/, '');

  if (isProduction) {
    const u = clean(process.env.BETTER_AUTH_URL || process.env.BACKEND_URL || '');
    return u || undefined;
  }

  const tailscale = process.env.TAILSCALE_BACKEND_URL?.trim()
    ? clean(process.env.TAILSCALE_BACKEND_URL!)
    : '';
  const betterAuth = process.env.BETTER_AUTH_URL?.trim()
    ? clean(process.env.BETTER_AUTH_URL!)
    : '';
  const backend = process.env.BACKEND_URL?.trim() ? clean(process.env.BACKEND_URL!) : '';

  if (tailscale) return tailscale;
  if (betterAuth && !betterAuth.includes(PROD_DOMAIN)) return betterAuth;
  if (backend && !backend.includes(PROD_DOMAIN)) return backend;
  return undefined;
}
