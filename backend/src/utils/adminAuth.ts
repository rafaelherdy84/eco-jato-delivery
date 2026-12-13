import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function signPayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', env.admin.sessionSecret)
    .update(payloadB64)
    .digest('base64url');
}

export function verifyAdminPassword(candidate: string): boolean {
  const expected = env.admin.password;
  if (!expected || !candidate) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function createAdminSessionToken(): { token: string; expiresAt: string } {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = JSON.stringify({
    role: 'admin',
    iat: Date.now(),
    exp,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const signature = signPayload(payloadB64);
  return {
    token: `${payloadB64}.${signature}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function verifyAdminSessionToken(token: string): boolean {
  if (!token || !token.includes('.')) return false;
  const [payloadB64, signature] = token.split('.');
  if (!payloadB64 || !signature) return false;

  const expectedSig = signPayload(payloadB64);
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return false;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      role?: string;
      exp?: number;
    };
    if (decoded.role !== 'admin') return false;
    if (typeof decoded.exp !== 'number' || decoded.exp < Date.now()) return false;
    return true;
  } catch {
    return false;
  }
}

export function extractBearerToken(req: Request): string {
  const auth = req.header('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = req.header('x-admin-token');
  if (headerToken) return headerToken.trim();
  if (typeof req.query.token === 'string') return req.query.token.trim();
  return '';
}

export function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req);
  if (!verifyAdminSessionToken(token)) {
    res.status(401).json({
      error: 'Sessão administrativa ausente ou expirada. Faça login novamente.',
      code: 'ADMIN_UNAUTHORIZED',
    });
    return;
  }
  next();
}
