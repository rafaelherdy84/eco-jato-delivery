import crypto from 'node:crypto';
import { env } from '../config/env.js';
import { getPhoneMatchKeyBR, normalizePhoneBR } from './dateNormalizer.js';

const MAGIC_LINK_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 dias
const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutos
const OTP_RESEND_COOLDOWN_MS = 45 * 1000; // 45 segundos
const OTP_MAX_ATTEMPTS = 5;

interface OtpEntry {
  code: string;
  phone: string;
  createdAt: number;
  expiresAt: number;
  attempts: number;
}

const otpStore = new Map<string, OtpEntry>();

function signMagicPayload(payloadB64: string): string {
  return crypto
    .createHmac('sha256', env.actionLinkSecret)
    .update(`customer-magic:${payloadB64}`)
    .digest('base64url')
    .slice(0, 28);
}

export function signCustomerMagicToken(phoneRaw: string): string {
  const phone = normalizePhoneBR(phoneRaw);
  const payload = JSON.stringify({
    p: phone,
    exp: Date.now() + MAGIC_LINK_TTL_MS,
  });
  const payloadB64 = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = signMagicPayload(payloadB64);
  return `${payloadB64}.${sig}`;
}

export function verifyCustomerMagicToken(token: string): { phone: string } | null {
  if (!token || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;

  const expected = signMagicPayload(payloadB64);
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      p?: string;
      exp?: number;
    };
    if (!parsed.p || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) {
      return null;
    }
    return { phone: parsed.p };
  } catch {
    return null;
  }
}

export function buildCustomerMagicLink(phoneRaw: string): string {
  const token = signCustomerMagicToken(phoneRaw);
  return `${env.baseUrl}/?c=${encodeURIComponent(token)}`;
}

function cleanupExpiredOtps(now: number): void {
  for (const [key, entry] of otpStore.entries()) {
    if (entry.expiresAt < now) {
      otpStore.delete(key);
    }
  }
}

export function createCustomerOtp(
  phoneRaw: string,
  now = Date.now()
): { ok: true; code: string; expiresInMinutes: number } | { ok: false; retryAfterSeconds: number } {
  cleanupExpiredOtps(now);
  const key = getPhoneMatchKeyBR(phoneRaw);
  const existing = otpStore.get(key);

  if (existing && now - existing.createdAt < OTP_RESEND_COOLDOWN_MS) {
    const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - existing.createdAt)) / 1000);
    return { ok: false, retryAfterSeconds };
  }

  const code = String(crypto.randomInt(1000, 10000));
  otpStore.set(key, {
    code,
    phone: normalizePhoneBR(phoneRaw),
    createdAt: now,
    expiresAt: now + OTP_TTL_MS,
    attempts: 0,
  });

  return { ok: true, code, expiresInMinutes: Math.round(OTP_TTL_MS / 60000) };
}

export function verifyCustomerOtp(
  phoneRaw: string,
  candidateCode: string,
  now = Date.now()
): { ok: true } | { ok: false; reason: string } {
  cleanupExpiredOtps(now);
  const key = getPhoneMatchKeyBR(phoneRaw);
  const entry = otpStore.get(key);

  if (!entry || entry.expiresAt < now) {
    return { ok: false, reason: 'Código expirado ou não solicitado. Peça um novo código.' };
  }

  const cleaned = String(candidateCode || '').replace(/\D/g, '');
  if (cleaned.length !== 4) {
    return { ok: false, reason: 'Informe o código de 4 dígitos enviado no seu WhatsApp.' };
  }

  entry.attempts += 1;
  if (entry.attempts > OTP_MAX_ATTEMPTS) {
    otpStore.delete(key);
    return { ok: false, reason: 'Muitas tentativas incorretas. Solicite um novo código.' };
  }

  const a = Buffer.from(cleaned, 'utf8');
  const b = Buffer.from(entry.code, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const remaining = OTP_MAX_ATTEMPTS - entry.attempts;
    return {
      ok: false,
      reason:
        remaining > 0
          ? `Código incorreto. Você ainda tem ${remaining} tentativa(s).`
          : 'Código incorreto. Solicite um novo código.',
    };
  }

  otpStore.delete(key);
  return { ok: true };
}

export function maskCustomerName(fullName: string): string {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'Cliente';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
}
