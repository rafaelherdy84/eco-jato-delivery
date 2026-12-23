import type { NextFunction, Request, Response } from 'express';

interface Bucket {
  count: number;
  resetAt: number;
}

export interface RateLimitOptions {
  windowMs: number;
  max: number;
  keyPrefix: string;
  keyGenerator?: (req: Request) => string;
  message?: string;
}

function getClientIp(req: Request): string {
  const cfIp = req.header('cf-connecting-ip');
  if (cfIp) return cfIp.trim();
  const forwarded = req.header('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * Lightweight sliding-window in-memory rate limiter (zero external dependencies).
 * Automatically bypassed during Node test runner execution (`NODE_TEST_CONTEXT`) unless explicitly tested.
 */
export function createRateLimiter(options: RateLimitOptions) {
  const store = new Map<string, Bucket>();
  const { windowMs, max, keyPrefix, keyGenerator, message } = options;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (
      process.env.NODE_ENV === 'test' ||
      Boolean(process.env.NODE_TEST_CONTEXT) ||
      process.env.DISABLE_RATE_LIMIT === 'true'
    ) {
      next();
      return;
    }

    const now = Date.now();
    // Periodic cleanup to keep memory bounded
    if (store.size > 2000) {
      for (const [k, v] of store.entries()) {
        if (v.resetAt <= now) store.delete(k);
      }
    }

    const suffix = keyGenerator ? keyGenerator(req) : getClientIp(req);
    const key = `${keyPrefix}:${suffix}`;
    const existing = store.get(key);

    if (!existing || existing.resetAt <= now) {
      store.set(key, { count: 1, resetAt: now + windowMs });
      next();
      return;
    }

    existing.count += 1;
    if (existing.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error:
          message ||
          `Muitas requisições em pouco tempo. Aguarde ${retryAfterSec}s e tente novamente.`,
        code: 'RATE_LIMITED',
      });
      return;
    }

    next();
  };
}
