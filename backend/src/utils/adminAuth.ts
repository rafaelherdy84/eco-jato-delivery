import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { google } from 'googleapis';
import { env } from '../config/env.js';

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface AdminUserInfo {
  email?: string;
  name?: string;
  picture?: string;
  authMethod: 'google' | 'password';
}

export interface AdminSessionPayload extends AdminUserInfo {
  role: 'admin';
  iat: number;
  exp: number;
}

function signPayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', env.admin.sessionSecret)
    .update(payloadB64)
    .digest('base64url');
}

export function verifyAdminPassword(candidate: string): boolean {
  if (!env.admin.allowPasswordLogin) return false;
  const expected = env.admin.password;
  if (!expected || !candidate) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function verifyGoogleAdminCredential(idToken: string): Promise<{
  email: string;
  name: string;
  picture: string;
}> {
  if (!env.admin.googleClientId) {
    throw new Error('Login com Google não está configurado neste servidor (GOOGLE_OAUTH_CLIENT_ID ausente).');
  }
  if (env.admin.allowedEmails.length === 0) {
    throw new Error('Nenhum e-mail autorizado configurado em ADMIN_ALLOWED_EMAILS.');
  }

  const client = new google.auth.OAuth2(env.admin.googleClientId);
  const ticket = await client.verifyIdToken({
    idToken,
    audience: env.admin.googleClientId,
  });

  const payload = ticket.getPayload();
  if (!payload || !payload.email) {
    throw new Error('Token do Google inválido ou sem e-mail.');
  }
  if (!payload.email_verified) {
    throw new Error('A conta Google precisa ter o e-mail verificado.');
  }

  const normalizedEmail = payload.email.trim().toLowerCase();
  if (!env.admin.allowedEmails.includes(normalizedEmail)) {
    const err = new Error(
      `Acesso negado: a conta ${normalizedEmail} não está autorizada no painel gestor.`
    ) as Error & { statusCode?: number };
    err.statusCode = 403;
    throw err;
  }

  return {
    email: normalizedEmail,
    name: String(payload.name || normalizedEmail),
    picture: String(payload.picture || ''),
  };
}

export function createAdminSessionToken(
  user: AdminUserInfo = { authMethod: 'password', name: 'Gestor' }
): { token: string; expiresAt: string; user: AdminUserInfo } {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = JSON.stringify({
    role: 'admin',
    authMethod: user.authMethod,
    email: user.email || '',
    name: user.name || 'Gestor',
    picture: user.picture || '',
    iat: Date.now(),
    exp,
    nonce: crypto.randomBytes(8).toString('hex'),
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const signature = signPayload(payloadB64);
  return {
    token: `${payloadB64}.${signature}`,
    expiresAt: new Date(exp).toISOString(),
    user,
  };
}

export function decodeAdminSessionToken(token: string): AdminSessionPayload | null {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, signature] = token.split('.');
  if (!payloadB64 || !signature) return null;

  const expectedSig = signPayload(payloadB64);
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<AdminSessionPayload>;
    if (decoded.role !== 'admin') return null;
    if (typeof decoded.exp !== 'number' || decoded.exp < Date.now()) return null;
    return {
      role: 'admin',
      authMethod: decoded.authMethod === 'google' ? 'google' : 'password',
      email: decoded.email || undefined,
      name: decoded.name || 'Gestor',
      picture: decoded.picture || undefined,
      iat: Number(decoded.iat || 0),
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

export function verifyAdminSessionToken(token: string): boolean {
  return decodeAdminSessionToken(token) !== null;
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
  const session = decodeAdminSessionToken(token);
  if (!session) {
    res.status(401).json({
      error: 'Sessão administrativa ausente ou expirada. Faça login novamente.',
      code: 'ADMIN_UNAUTHORIZED',
    });
    return;
  }
  (req as Request & { adminUser?: AdminSessionPayload }).adminUser = session;
  next();
}
