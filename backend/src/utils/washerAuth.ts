import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../config/env.js';
import { getPhoneMatchKeyBR, normalizePhoneBR } from './dateNormalizer.js';

const WASHER_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 dias logado no celular
const WASHER_MAGIC_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
const WASHER_OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos
const WASHER_OTP_COOLDOWN_MS = 45 * 1000;
const WASHER_OTP_MAX_ATTEMPTS = 5;

export interface WasherSessionPayload {
  role: 'washer';
  idMoto: string;
  nome: string;
  iat: number;
  exp: number;
}

interface WasherOtpEntry {
  code: string;
  idMoto: string;
  phone: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

const washerOtpStore = new Map<string, WasherOtpEntry>();

function signWasherPayload(purpose: 'session' | 'magic', payloadB64: string): string {
  return crypto
    .createHmac('sha256', env.admin.sessionSecret)
    .update(`washer-${purpose}:${payloadB64}`)
    .digest('base64url');
}

export function createWasherSessionToken(washer: {
  ID_Moto: string;
  Nome: string;
  Sobrenome?: string;
}): { token: string; expiresAt: string } {
  const exp = Date.now() + WASHER_SESSION_TTL_MS;
  const nome = `${washer.Nome} ${washer.Sobrenome || ''}`.trim();
  const payload = JSON.stringify({
    role: 'washer',
    idMoto: washer.ID_Moto,
    nome,
    iat: Date.now(),
    exp,
    nonce: crypto.randomBytes(6).toString('hex'),
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = signWasherPayload('session', payloadB64);
  return {
    token: `${payloadB64}.${sig}`,
    expiresAt: new Date(exp).toISOString(),
  };
}

export function decodeWasherSessionToken(token: string): WasherSessionPayload | null {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;

  const expected = signWasherPayload('session', payloadB64);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<WasherSessionPayload>;
    if (parsed.role !== 'washer' || !parsed.idMoto) return null;
    if (typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return {
      role: 'washer',
      idMoto: parsed.idMoto,
      nome: parsed.nome || parsed.idMoto,
      iat: Number(parsed.iat || 0),
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function signWasherMagicToken(idMoto: string): string {
  const payload = JSON.stringify({
    m: idMoto.trim().toUpperCase(),
    exp: Date.now() + WASHER_MAGIC_TTL_MS,
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = signWasherPayload('magic', payloadB64).slice(0, 28);
  return `${payloadB64}.${sig}`;
}

export function verifyWasherMagicToken(token: string): { idMoto: string } | null {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;

  const expected = signWasherPayload('magic', payloadB64).slice(0, 28);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      m?: string;
      exp?: number;
    };
    if (!parsed.m || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
    return { idMoto: parsed.m };
  } catch {
    return null;
  }
}

export function buildWasherPortalMagicLink(idMoto: string, osCode?: string): string {
  const token = signWasherMagicToken(idMoto);
  const osQuery = osCode ? `&os=${encodeURIComponent(osCode)}` : '';
  return `${env.baseUrl}/lavador?w=${encodeURIComponent(token)}${osQuery}`;
}

export function createWasherOtp(
  idMoto: string,
  phoneRaw: string,
  now = Date.now()
): { ok: true; code: string; expiresInMinutes: number } | { ok: false; retryAfterSeconds: number } {
  for (const [k, entry] of washerOtpStore.entries()) {
    if (entry.expiresAt < now) washerOtpStore.delete(k);
  }

  const key = getPhoneMatchKeyBR(phoneRaw) || idMoto;
  const existing = washerOtpStore.get(key);
  if (existing && now - existing.createdAt < WASHER_OTP_COOLDOWN_MS) {
    return {
      ok: false,
      retryAfterSeconds: Math.ceil((WASHER_OTP_COOLDOWN_MS - (now - existing.createdAt)) / 1000),
    };
  }

  const code = String(crypto.randomInt(1000, 10000));
  washerOtpStore.set(key, {
    code,
    idMoto,
    phone: normalizePhoneBR(phoneRaw),
    createdAt: now,
    expiresAt: now + WASHER_OTP_TTL_MS,
    attempts: 0,
  });

  return { ok: true, code, expiresInMinutes: Math.round(WASHER_OTP_TTL_MS / 60000) };
}

export function verifyWasherOtp(
  phoneRaw: string,
  candidateCode: string,
  now = Date.now()
): { ok: true; idMoto: string } | { ok: false; reason: string } {
  for (const [k, entry] of washerOtpStore.entries()) {
    if (entry.expiresAt < now) washerOtpStore.delete(k);
  }

  const key = getPhoneMatchKeyBR(phoneRaw);
  const entry = washerOtpStore.get(key);
  if (!entry || entry.expiresAt < now) {
    return { ok: false, reason: 'Código expirado ou não solicitado. Peça um novo código.' };
  }

  const cleaned = String(candidateCode || '').replace(/\D/g, '');
  if (cleaned.length !== 4) {
    return { ok: false, reason: 'Digite o código de 4 dígitos enviado no seu WhatsApp.' };
  }

  entry.attempts += 1;
  if (entry.attempts > WASHER_OTP_MAX_ATTEMPTS) {
    washerOtpStore.delete(key);
    return { ok: false, reason: 'Muitas tentativas incorretas. Solicite um novo código.' };
  }

  const a = Buffer.from(cleaned, 'utf8');
  const b = Buffer.from(entry.code, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const remaining = WASHER_OTP_MAX_ATTEMPTS - entry.attempts;
    return {
      ok: false,
      reason:
        remaining > 0
          ? `Código incorreto. Restam ${remaining} tentativa(s).`
          : 'Código incorreto. Solicite um novo código.',
    };
  }

  washerOtpStore.delete(key);
  return { ok: true, idMoto: entry.idMoto };
}

export function extractWasherToken(req: Request): string {
  const auth = req.header('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const h = req.header('x-washer-token');
  if (h) return h.trim();
  if (typeof req.query.token === 'string') return req.query.token.trim();
  return '';
}

export function requireWasherAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractWasherToken(req);
  const session = decodeWasherSessionToken(token);
  if (!session) {
    res.status(401).json({
      error: 'Sessão do lavador expirada ou ausente. Faça login novamente.',
      code: 'WASHER_UNAUTHORIZED',
    });
    return;
  }
  (req as Request & { washerSession?: WasherSessionPayload }).washerSession = session;
  next();
}
