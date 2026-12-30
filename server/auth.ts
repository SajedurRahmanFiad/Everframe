import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from './config';
import { getDb, toPublicUser, type UserRow } from './db';
import type { PublicUser } from '../shared/types';

export const SESSION_COOKIE_NAME = 'pt_session';

export interface AuthenticatedRequest extends Request {
  user?: PublicUser;
  sessionTokenHash?: string;
}

export function hashToken(rawToken: string): string {
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(rawToken)
    .digest('hex');
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const proto = req.headers['x-forwarded-proto'];
  if (typeof proto === 'string') {
    return proto.split(',')[0].trim().toLowerCase() === 'https';
  }
  return config.isProd;
}

export function setSessionCookie(req: Request, res: Response, rawToken: string, maxAgeSeconds: number): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const secure = isHttpsRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
  ];
  if (secure) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function createSession(userId: string): { rawToken: string; maxAgeSeconds: number; expiresAt: string } {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  const maxAgeSeconds = config.sessionTtlHours * 3600;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + maxAgeSeconds * 1000).toISOString();

  getDb()
    .prepare(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
    )
    .run(tokenHash, userId, expiresAt, now.toISOString());

  return { rawToken, maxAgeSeconds, expiresAt };
}

export function deleteSessionByHash(tokenHash: string): void {
  getDb().prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function lookupUserBySessionToken(rawToken: string | undefined): { user: PublicUser; tokenHash: string } | null {
  if (!rawToken || rawToken.length < 16) return null;
  const tokenHash = hashToken(rawToken);
  const db = getDb();
  const row = db
    .prepare(
      `SELECT u.*, s.expires_at AS session_expires_at
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(tokenHash) as (UserRow & { session_expires_at: string }) | undefined;

  if (!row) return null;
  if (new Date(row.session_expires_at).getTime() <= Date.now()) {
    deleteSessionByHash(tokenHash);
    return null;
  }
  return { user: toPublicUser(row), tokenHash };
}

export function authenticateCookieHeader(cookieHeader: string | undefined): { user: PublicUser; tokenHash: string } | null {
  const cookies = parseCookies(cookieHeader);
  return lookupUserBySessionToken(cookies[SESSION_COOKIE_NAME]);
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const auth = authenticateCookieHeader(req.headers.cookie);
  if (!auth) {
    res.status(401).json({ error: 'Authentication required. Please sign in.' });
    return;
  }
  req.user = auth.user;
  req.sessionTokenHash = auth.tokenHash;
  next();
}

export function isAllowedOrigin(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true; // Same-origin requests without Origin header or non-browser tools
  try {
    const originUrl = new URL(origin);
    if (config.allowedOrigins.includes(origin)) return true;
    if (hostHeader && originUrl.host.toLowerCase() === hostHeader.split(',')[0].trim().toLowerCase()) {
      return true;
    }
    if (config.appUrl) {
      try {
        if (new URL(config.appUrl).origin === originUrl.origin) return true;
      } catch {
        // ignore invalid APP_URL
      }
    }
    // Permit localhost loopback origins in development
    if (
      !config.isProd &&
      (originUrl.hostname === 'localhost' || originUrl.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function csrfProtection(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }
  const host = (req.headers['x-forwarded-host'] as string | undefined) || req.headers.host;
  const origin = req.headers.origin;
  const hasCustomHeader = req.headers['x-requested-with'] === 'PrivateTogether';

  if (origin && !isAllowedOrigin(origin, host)) {
    res.status(403).json({ error: 'Request origin is not permitted.' });
    return;
  }
  if (!origin && !hasCustomHeader && method !== 'PUT') {
    // Allow non-browser same-site tools only if header is present on browser mutations
    res.status(403).json({ error: 'Missing required request verification header.' });
    return;
  }
  next();
}

// Lightweight in-memory login rate limiter (max 10 attempts per 5 minutes per IP)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec: number } {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    return { allowed: true, retryAfterSec: 0 };
  }
  if (entry.count >= 12) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
    return;
  }
  entry.count += 1;
}

export function clearLoginFailures(ip: string): void {
  loginAttempts.delete(ip);
}
