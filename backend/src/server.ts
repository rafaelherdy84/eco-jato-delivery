import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { assertProductionSecretsSafe, env, normalizeBasePath } from './config/env.js';
import {
  BASE_SERVICES,
  EXTRA_SERVICES,
  INACTIVE_BOOKING_STATUSES,
  MONTHLY_FIXED_SALARY_GOAL,
  STANDARD_SLOTS,
  formatBRL,
} from './config/catalog.js';
import { formatISOToBR, getBelemNow } from './utils/dateNormalizer.js';
import { verifyActionToken, type WasherActionStatus } from './utils/actionLinks.js';
import { createRateLimiter } from './utils/rateLimiter.js';
import {
  createCustomerOtp,
  maskCustomerName,
  verifyCustomerMagicToken,
  verifyCustomerOtp,
} from './utils/customerAuth.js';
import { buildWasherPortalMagicLink } from './utils/washerAuth.js';
import { sheetsService } from './services/sheetsService.js';
import { isPixExpired, mercadoPagoService } from './services/mercadopago.js';
import { calendarService } from './services/calendarService.js';
import { notificationService } from './services/notificationService.js';
import {
  PhotosRequiredError,
  buildBookingPaymentUrl,
  confirmExtraPaymentAndDispatch,
  confirmPaymentAndDispatch,
  createBookingWithPix,
  ensureFreshFieldExtraPix,
  generateOrSendBookingCharge,
  handleWasherOperationalAction,
} from './services/bookingOrchestrator.js';
import { whatsappAgentService } from './services/whatsappAgent.js';
import { handleWasherIncomingWhatsApp } from './services/washerWhatsappService.js';
import { startOperationalScheduler } from './services/schedulerService.js';
import { createAdminRouter } from './routes/adminRoutes.js';
import { createWasherRouter } from './routes/washerRoutes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const processedWhatsappMsgIds = new Map<string, number>();

function isDuplicateWhatsappMessage(msgId: string): boolean {
  if (!msgId) return false;
  const now = Date.now();
  for (const [id, ts] of processedWhatsappMsgIds.entries()) {
    if (now - ts > 10 * 60 * 1000) processedWhatsappMsgIds.delete(id);
  }
  if (processedWhatsappMsgIds.has(msgId)) return true;
  processedWhatsappMsgIds.set(msgId, now);
  return false;
}

function escapeHtmlServer(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const createBookingSchema = z.object({
  clienteNome: z.string().min(2, 'Informe seu nome completo.'),
  clienteWhats: z.string().min(8, 'Informe um WhatsApp válido com DDD.'),
  endereco: z.string().min(5, 'Informe o endereço completo em Belém ou Ananindeua.'),
  veiculo: z.string().min(2, 'Informe o modelo do veículo.'),
  placa: z
    .string()
    .refine(
      (v) => v.replace(/[^A-Za-z0-9]/g, '').length >= 7,
      'Informe a placa completa do veículo (7 caracteres).'
    ),
  servico: z.string().min(3, 'Selecione um serviço base.'),
  extras: z.array(z.string()).optional().default([]),
  data: z.string().min(4, 'Selecione a data do atendimento.'),
  horario: z.string().min(4, 'Selecione um horário disponível.'),
  cupom: z.string().optional(),
  paymentMode: z.enum(['antecipado', 'antes_servico', 'apos_lavagem']).optional(),
});

const validateCouponSchema = z.object({
  codigo: z.string().min(1, 'Informe o código do cupom.'),
  valorBruto: z.number().positive('Valor bruto inválido.'),
});

function renderWasherActionHtml(params: {
  ok: boolean;
  title: string;
  subtitle: string;
  details?: string;
  ctaUrl?: string;
  ctaLabel?: string;
}): string {
  const accent = params.ok ? '#054A26' : '#B91C1C';
  const safeTitle = escapeHtmlServer(params.title);
  const safeSubtitle = escapeHtmlServer(params.subtitle);
  const safeDetails = params.details ? escapeHtmlServer(params.details) : '';
  const safeCtaUrl = params.ctaUrl ? escapeHtmlServer(params.ctaUrl) : '';
  const safeCtaLabel = params.ctaLabel ? escapeHtmlServer(params.ctaLabel) : '';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} — Eco Jato Delivery</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #F4F7F6; color: #0A2417; margin: 0; padding: 24px; display: flex; min-height: 100vh; align-items: center; justify-content: center; box-sizing: border-box; }
    .card { background: #FFF; max-width: 440px; width: 100%; border-radius: 18px; padding: 28px; box-shadow: 0 12px 32px rgba(5,74,38,0.12); border-top: 6px solid ${accent}; }
    h1 { margin: 0 0 8px; font-size: 22px; color: ${accent}; }
    p { margin: 0 0 12px; line-height: 1.5; color: #375246; }
    .box { background: #F2FAF6; border-radius: 10px; padding: 14px; font-size: 14px; white-space: pre-line; }
    .cta { display: inline-block; margin-top: 16px; background: #054A26; color: #FFF; text-decoration: none; padding: 12px 18px; border-radius: 10px; font-weight: 700; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <p>${safeSubtitle}</p>
    ${safeDetails ? `<div class="box">${safeDetails}</div>` : ''}
    ${safeCtaUrl && safeCtaLabel ? `<a class="cta" href="${safeCtaUrl}">${safeCtaLabel}</a>` : ''}
  </div>
</body>
</html>`;
}

function isAutomatedVerificationMessage(text: string): boolean {
  const norm = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return (
    /\b(codigo de verificacao|codigo do instagram|codigo do facebook|codigo de seguranca|verification code|security code|one-time password|nao compartilhe|do not share)\b/.test(
      norm
    ) || /^\d{4,8}\s+(e|is)\s+(seu|your)\s+(codigo|code)\b/.test(norm)
  );
}

/**
 * Extracts phone, text, profileName, messageId from Evolution API v2 or Z-API webhook payloads.
 */
function parseWhatsAppWebhook(body: Record<string, any>): {
  ignore: boolean;
  phone?: string;
  text?: string;
  profileName?: string;
  messageId?: string;
  hasImage?: boolean;
  hasAudio?: boolean;
  location?: { lat: number; lng: number; name?: string; address?: string };
  rawMessage?: Record<string, unknown>;
} {
  // Format 1: Evolution API v2 (only process messages.upsert when event field is present)
  if (body?.event && String(body.event).toLowerCase() !== 'messages.upsert') {
    return { ignore: true };
  }

  if (body?.data?.key) {
    const key = body.data.key;
    if (key.fromMe) return { ignore: true };
    const remoteJid = String(key.remoteJid || '');
    const remoteJidAlt = String(key.remoteJidAlt || '');
    if (
      !remoteJid ||
      remoteJid.endsWith('@g.us') ||
      remoteJid.endsWith('@newsletter') ||
      remoteJid === 'status@broadcast'
    ) {
      return { ignore: true };
    }
    // Desembrulha mensagens temporárias (Disappearing Messages) e visualização única do Baileys/Evolution
    let msg = body.data.message || {};
    for (let depth = 0; depth < 4; depth++) {
      if (msg?.ephemeralMessage?.message) {
        msg = msg.ephemeralMessage.message;
      } else if (msg?.viewOnceMessage?.message) {
        msg = msg.viewOnceMessage.message;
      } else if (msg?.viewOnceMessageV2?.message) {
        msg = msg.viewOnceMessageV2.message;
      } else if (msg?.documentWithCaptionMessage?.message) {
        msg = msg.documentWithCaptionMessage.message;
      } else {
        break;
      }
    }
    const hasImage = Boolean(msg.imageMessage);
    const hasAudio = Boolean(msg.audioMessage);
    const locMsg = msg.locationMessage;
    const location =
      locMsg && typeof locMsg.degreesLatitude === 'number' && typeof locMsg.degreesLongitude === 'number'
        ? {
            lat: locMsg.degreesLatitude,
            lng: locMsg.degreesLongitude,
            name: locMsg.name ? String(locMsg.name) : undefined,
            address: locMsg.address ? String(locMsg.address) : undefined,
          }
        : undefined;

    const text = String(
      msg.conversation ||
        msg.extendedTextMessage?.text ||
        msg.imageMessage?.caption ||
        msg.buttonsResponseMessage?.selectedDisplayText ||
        ''
    ).trim();
    if ((!text && !hasImage && !hasAudio && !location) || (text && isAutomatedVerificationMessage(text))) {
      return { ignore: true };
    }

    // Prefer real phone JID (@s.whatsapp.net) when WhatsApp delivers a @lid identifier
    const preferredJid =
      remoteJid.endsWith('@lid') && remoteJidAlt.endsWith('@s.whatsapp.net')
        ? remoteJidAlt
        : remoteJid;

    // Se ainda restou apenas um @lid interno da Meta sem telefone real, ignora para não gravar LID falso como WhatsApp
    if (preferredJid.endsWith('@lid')) {
      return { ignore: true };
    }

    return {
      ignore: false,
      phone: preferredJid.replace(/@.*$/, ''),
      text,
      profileName: body.data.pushName ? String(body.data.pushName) : undefined,
      messageId: String(key.id || ''),
      hasImage,
      hasAudio,
      location,
      rawMessage: hasImage || hasAudio ? body.data : undefined,
    };
  }

  // Format 2: Z-API (ReceivedCallback)
  if (body?.phone && (body?.text?.message || typeof body?.message === 'string')) {
    if (body.fromMe || body.isGroup) return { ignore: true };
    const text = String(body.text?.message || body.message || '').trim();
    if (!text || isAutomatedVerificationMessage(text)) return { ignore: true };

    return {
      ignore: false,
      phone: String(body.phone),
      text,
      profileName: body.senderName ? String(body.senderName) : undefined,
      messageId: String(body.messageId || body.zaapId || ''),
    };
  }

  return { ignore: true };
}

const htmlTemplateCache = new Map<string, string>();

function readHtmlTemplate(filePath: string): string {
  if (env.nodeEnv === 'production') {
    const cached = htmlTemplateCache.get(filePath);
    if (cached) return cached;
    const raw = fs.readFileSync(filePath, 'utf-8');
    htmlTemplateCache.set(filePath, raw);
    return raw;
  }
  return fs.readFileSync(filePath, 'utf-8');
}

function resolveRequestBasePath(req: Request): string {
  if (req.baseUrl) {
    return normalizeBasePath(req.baseUrl);
  }
  const forwarded = req.header('x-forwarded-prefix');
  if (forwarded && /^\/[a-zA-Z0-9/_-]+$/.test(forwarded.trim())) {
    const normalized = normalizeBasePath(forwarded);
    // Só aceita x-forwarded-prefix se corresponder ao basePath configurado (evita spoofing)
    if (!env.basePath || normalized === env.basePath) {
      return normalized;
    }
  }
  return '';
}

function sendFrontendHtml(res: Response, filePath: string, basePath: string): void {
  let html = readHtmlTemplate(filePath);
  const injection = `<script>window.__ECOJATO_BASE__ = ${JSON.stringify(basePath)};</script>`;
  html = html.replace('</head>', `  ${injection}\n</head>`);
  if (basePath) {
    html = html
      .replaceAll('href="/styles.css"', `href="${basePath}/styles.css"`)
      .replaceAll('src="/app.js"', `src="${basePath}/app.js"`)
      .replaceAll('href="/admin.css"', `href="${basePath}/admin.css"`)
      .replaceAll('src="/admin.js"', `src="${basePath}/admin.js"`)
      .replaceAll('href="/lavador.css"', `href="${basePath}/lavador.css"`)
      .replaceAll('src="/lavador.js"', `src="${basePath}/lavador.js"`)
      .replaceAll('href="/assets/', `href="${basePath}/assets/`)
      .replaceAll('src="/assets/', `src="${basePath}/assets/`)
      .replaceAll('href="/lavador"', `href="${basePath}/lavador"`)
      .replaceAll('href="/admin"', `href="${basePath}/admin"`)
      .replaceAll('href="/"', `href="${basePath}/"`);
  }
  res.type('html').send(html);
}

function getAllowedCorsOrigins(): Set<string> {
  const allowed = new Set<string>(['http://localhost:3000', 'http://127.0.0.1:3000']);
  try {
    const parsed = new URL(env.baseUrl);
    allowed.add(parsed.origin);
  } catch {
    // ignore
  }
  return allowed;
}

export function createApp(options?: { basePath?: string }): express.Express {
  const app = express();
  const configuredBasePath = normalizeBasePath(
    options?.basePath !== undefined ? options.basePath : env.basePath
  );

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const allowedOrigins = getAllowedCorsOrigins();
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || env.demoMode || allowedOrigins.has(origin) || origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:')) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      credentials: false,
    })
  );

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '6mb' }));

  const bookingCreateLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 15,
    keyPrefix: 'booking-create',
    message: 'Muitas tentativas de agendamento em sequência. Aguarde alguns minutos.',
  });

  const customerOtpReqLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 8,
    keyPrefix: 'cust-otp-req',
    message: 'Muitas solicitações de código. Aguarde alguns minutos.',
  });

  const customerOtpVerifyLimiter = createRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 15,
    keyPrefix: 'cust-otp-verify',
    message: 'Muitas tentativas de verificação. Aguarde alguns minutos.',
  });

  const couponValidateLimiter = createRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 30,
    keyPrefix: 'coupon-validate',
  });

  const router = express.Router();

  // ===========================================================================
  // Health & Catalog Endpoints
  // ===========================================================================

  router.get('/api/health', (req: Request, res: Response) => {
    const nowBelem = getBelemNow();
    res.json({
      status: 'ok',
      service: 'eco-jato-delivery-api',
      belemTime: nowBelem.isoDateTime,
      basePath: resolveRequestBasePath(req) || configuredBasePath || '/',
      demoMode: env.demoMode,
      storage: sheetsService.isDemoStorage() ? 'demo-local' : 'google-sheets',
      aiEngine: env.gemini.apiKey ? env.gemini.model : 'demo-fallback',
      whatsappProvider: env.whatsapp.provider,
    });
  });

  router.get('/api/catalog', async (_req: Request, res: Response) => {
    try {
      const nowBelem = getBelemNow();
      const [washers, settings, firstAvailable] = await Promise.all([
        sheetsService.getActiveLavadores(),
        sheetsService.getOperationalSettings(),
        sheetsService.findFirstAvailableDate(nowBelem.isoDate, 14),
      ]);
      const primary = washers[0]
        ? {
            ID_Moto: washers[0].ID_Moto,
            Nome: washers[0].Nome,
            Sobrenome: washers[0].Sobrenome,
            Moto_Modelo: washers[0].Moto_Modelo,
            Cor: washers[0].Cor,
            Foto_URL: washers[0].Foto_URL,
          }
        : null;
      res.json({
        demoMode: env.demoMode,
        todayBelem: nowBelem.isoDate,
        monthlyCommissionGoal: MONTHLY_FIXED_SALARY_GOAL,
        slots: STANDARD_SLOTS,
        baseServices: BASE_SERVICES,
        extraServices: EXTRA_SERVICES,
        primaryWasher: primary,
        settings,
        firstAvailable,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar catálogo.',
      });
    }
  });

  router.get('/api/customers/eligibility', async (req: Request, res: Response) => {
    try {
      const phone = String(req.query.phone || '').trim();
      const [settings, isNewCustomer] = await Promise.all([
        sheetsService.getOperationalSettings(),
        phone.replace(/\D/g, '').length >= 8
          ? sheetsService.isNewCustomerPhone(phone)
          : Promise.resolve(true),
      ]);
      res.json({
        ok: true,
        isNewCustomer,
        postpaidEnabled: settings.allowPostpaidForNewCustomers,
        postpaidEligible: settings.allowPostpaidForNewCustomers && isNewCustomer,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao verificar elegibilidade.',
      });
    }
  });

  // ===========================================================================
  // Availability & Coupons
  // ===========================================================================

  router.get('/api/availability', async (req: Request, res: Response) => {
    try {
      const dateParam = String(req.query.date || 'hoje');
      const autoNext = req.query.autoNext === '1' || req.query.autoNext === 'true';
      if (autoNext) {
        const result = await sheetsService.findFirstAvailableDate(dateParam, 14);
        res.json({
          ...result.availability,
          autoSelectedDate: result.selectedDate,
          checkedDays: result.checkedDays,
        });
        return;
      }
      const availability = await sheetsService.consultarHorariosDisponiveis(dateParam);
      res.json(availability);
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Data inválida.',
      });
    }
  });

  router.post('/api/coupons/validate', couponValidateLimiter, async (req: Request, res: Response) => {
    try {
      const parsed = validateCouponSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Dados inválidos.' });
        return;
      }

      const result = await sheetsService.validarCupom(
        parsed.data.codigo,
        parsed.data.valorBruto
      );
      res.json(result);
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao validar cupom.',
      });
    }
  });

  // ===========================================================================
  // Returning Customer Autofill (4-digit WhatsApp OTP & Signed Magic Link)
  // ===========================================================================

  router.post('/api/customers/request-code', customerOtpReqLimiter, async (req: Request, res: Response) => {
    try {
      const phone = String(req.body?.phone || '').trim();
      if (phone.replace(/\D/g, '').length < 8) {
        res.status(400).json({ error: 'Informe um WhatsApp válido com DDD.' });
        return;
      }

      const profile = await sheetsService.findCustomerProfileByPhone(phone);
      if (!profile) {
        res.status(404).json({
          found: false,
          error:
            'Ainda não encontramos cadastro com este WhatsApp. Preencha seus dados abaixo uma única vez — salvaremos automaticamente para as próximas lavagens!',
        });
        return;
      }

      const otp = createCustomerOtp(profile.clienteWhats);
      if (!otp.ok) {
        res.status(429).json({
          error: `Aguarde ${otp.retryAfterSeconds}s antes de solicitar um novo código.`,
          retryAfterSeconds: otp.retryAfterSeconds,
        });
        return;
      }

      await notificationService.sendCustomerOtpWhatsApp({
        phone: profile.clienteWhats,
        name: profile.clienteNome,
        code: otp.code,
        expiresInMinutes: otp.expiresInMinutes,
      });

      res.json({
        ok: true,
        maskedName: maskCustomerName(profile.clienteNome),
        expiresInMinutes: otp.expiresInMinutes,
        ...(env.demoMode ? { demoCode: otp.code } : {}),
      });
    } catch (error) {
      res.status(500).json({
        error:
          error instanceof Error
            ? error.message
            : 'Não foi possível enviar o código no WhatsApp agora.',
      });
    }
  });

  router.post('/api/customers/verify-code', customerOtpVerifyLimiter, async (req: Request, res: Response) => {
    try {
      const phone = String(req.body?.phone || '').trim();
      const code = String(req.body?.code || '').trim();
      if (!phone || !code) {
        res.status(400).json({ error: 'Informe o WhatsApp e o código de 4 dígitos.' });
        return;
      }

      const check = verifyCustomerOtp(phone, code);
      if (!check.ok) {
        res.status(401).json({ error: check.reason });
        return;
      }

      const profile = await sheetsService.findCustomerProfileByPhone(phone);
      if (!profile) {
        res.status(404).json({ error: 'Cadastro não encontrado.' });
        return;
      }

      res.json({ ok: true, profile });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao validar o código.',
      });
    }
  });

  router.get('/api/customers/magic', async (req: Request, res: Response) => {
    try {
      const token = String(req.query.c || '').trim();
      const verified = verifyCustomerMagicToken(token);
      if (!verified) {
        res.status(401).json({ error: 'Link de acesso rápido inválido ou expirado.' });
        return;
      }

      const profile = await sheetsService.findCustomerProfileByPhone(verified.phone);
      if (!profile) {
        res.status(404).json({ error: 'Cadastro do cliente não encontrado.' });
        return;
      }

      res.json({ ok: true, profile });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar dados salvos.',
      });
    }
  });

  // ===========================================================================
  // Bookings & Pix Payment Polling
  // ===========================================================================

  router.post('/api/bookings', bookingCreateLimiter, async (req: Request, res: Response) => {
    try {
      const parsed = createBookingSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Verifique os campos obrigatórios.',
          details: parsed.error.issues,
        });
        return;
      }

      const result = await createBookingWithPix(parsed.data);
      res.status(result.reusedExisting ? 200 : 201).json({
        osCode: result.osCode,
        reusedExisting: result.reusedExisting,
        paymentMode: result.paymentMode,
        paymentUrl: result.paymentUrl,
        booking: result.record,
        washer: {
          idMoto: result.washer.ID_Moto,
          nome: `${result.washer.Nome} ${result.washer.Sobrenome}`.trim(),
          motoModelo: result.washer.Moto_Modelo,
          cor: result.washer.Cor,
          placa: result.washer.Placa,
          fotoUrl: result.washer.Foto_URL,
        },
        commissionProgress: result.commission.operationalLabel,
        pix: result.pix
          ? {
              mpPaymentId: result.pix.mpPaymentId,
              status: result.pix.status,
              pixCopiaCola: result.pix.pixCopiaCola,
              qrCodeBase64: result.pix.qrCodeBase64,
              expiresAt: result.pix.expiresAt,
              isDemo: result.pix.isDemo,
            }
          : null,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Não foi possível criar o agendamento.',
      });
    }
  });

  router.get('/api/bookings/:osCode', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      let record = await sheetsService.findAgendamentoByOsCode(osCode);
      if (!record) {
        res.status(404).json({ error: `Agendamento ${osCode} não encontrado.` });
        return;
      }

      // Fallback ao vivo no Mercado Pago para não deixar o QR Code travado caso o webhook atrase
      const payLower = record.Status_Pagamento.toLowerCase();
      if (
        payLower !== 'pago' &&
        payLower !== 'approved' &&
        !INACTIVE_BOOKING_STATUSES.has(record.Status_OS.toLowerCase()) &&
        record.MP_Payment_ID &&
        !mercadoPagoService.isDemo()
      ) {
        try {
          const mp = await mercadoPagoService.getPaymentById(record.MP_Payment_ID);
          if (mp && mp.status === 'approved') {
            const expected = await sheetsService.getRemainingOsChargeAmount(record);
            if (!mp.transactionAmount || mp.transactionAmount >= expected - 0.02) {
              const confirmed = await confirmPaymentAndDispatch({
                idOs: record.ID_OS,
                mpPaymentId: mp.id,
              });
              record = confirmed.record;
            }
          }
        } catch {
          // ignore transient poll error
        }
      }

      const washer = await sheetsService.findLavadorByMotoId(record.Unidade_Moto);
      const cachedPix = mercadoPagoService.getCachedPix(record.ID_OS);
      const firstName = record.Cliente_Nome.trim().split(/\s+/)[0] || 'Cliente';

      // Blindagem de privacidade: NUNCA expõe Cliente_Whats, Endereco, Comissao_Lavador ou MP_Payment_ID em rota pública
      res.json({
        osCode: record.ID_OS,
        statusPagamento: record.Status_Pagamento,
        statusOs: record.Status_OS,
        booking: {
          ID_OS: record.ID_OS,
          Data_Servico: record.Data_Servico,
          Horario: record.Horario,
          Cliente_Nome: firstName,
          Veiculo: record.Veiculo,
          Placa: record.Placa,
          Servico: record.Servico,
          Extras_Adicionais: record.Extras_Adicionais,
          Valor_Total: record.Valor_Total,
          Status_Pagamento: record.Status_Pagamento,
          Status_OS: record.Status_OS,
          Unidade_Moto: record.Unidade_Moto,
          Cupom_Aplicado: record.Cupom_Aplicado,
        },
        washer: {
          idMoto: washer.ID_Moto,
          nome: `${washer.Nome} ${washer.Sobrenome}`.trim(),
          motoModelo: washer.Moto_Modelo,
          cor: washer.Cor,
          placa: washer.Placa,
          fotoUrl: washer.Foto_URL,
        },
        pix: cachedPix || null,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao consultar agendamento.',
      });
    }
  });

  // ===========================================================================
  // Fotos das OS & Checkout Público de Serviços Extras em Campo
  // ===========================================================================

  router.get('/api/photos/:osCode/:filename', (req: Request, res: Response) => {
    const osCode = String(req.params.osCode || '').trim();
    const filename = String(req.params.filename || '').trim();
    const filePath = sheetsService.getPhotoFilePath(osCode, filename);
    if (!filePath) {
      res.status(404).json({ error: 'Foto não encontrada.' });
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.sendFile(filePath);
  });

  router.get('/api/public/bookings/:osCode/payment', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      let record = await sheetsService.findAgendamentoByOsCode(osCode);
      if (!record) {
        res.status(404).json({ error: `Ordem de Serviço ${osCode} não encontrada.` });
        return;
      }

      const meta = await sheetsService.getOsPaymentMeta(record.ID_OS);
      const paymentMode = sheetsService.inferPaymentMode(record, meta);
      let payLower = record.Status_Pagamento.toLowerCase();
      const osLower = record.Status_OS.toLowerCase();
      const isInactive =
        INACTIVE_BOOKING_STATUSES.has(osLower) || INACTIVE_BOOKING_STATUSES.has(payLower);

      // Verifica status ao vivo no Mercado Pago caso webhook tenha atrasado
      if (
        !isInactive &&
        payLower !== 'pago' &&
        payLower !== 'approved' &&
        record.MP_Payment_ID &&
        !mercadoPagoService.isDemo()
      ) {
        try {
          const mp = await mercadoPagoService.getPaymentById(record.MP_Payment_ID);
          if (mp && mp.status === 'approved') {
            const expected = await sheetsService.getRemainingOsChargeAmount(record);
            if (!mp.transactionAmount || mp.transactionAmount >= expected - 0.02) {
              const confirmed = await confirmPaymentAndDispatch({
                idOs: record.ID_OS,
                mpPaymentId: mp.id,
              });
              record = confirmed.record;
              payLower = record.Status_Pagamento.toLowerCase();
            }
          }
        } catch {
          // ignore transient poll error
        }
      }

      const cachedPix = mercadoPagoService.getCachedPix(record.ID_OS);
      const metaValid = Boolean(meta?.pixCopiaCola && !isPixExpired(meta?.pixExpiresAt));
      let pixCopiaCola = cachedPix?.pixCopiaCola || (metaValid ? meta?.pixCopiaCola || '' : '');
      let qrCodeBase64 = cachedPix?.qrCodeBase64 || (metaValid ? meta?.qrCodeBase64 || '' : '');
      const remainingAmount = await sheetsService.getRemainingOsChargeAmount(record);

      // Se a OS ainda está ativa, em aberto e sem Pix válido (ou Pix anterior expirou), gera um Pix oficial atualizado!
      if (!isInactive && payLower !== 'pago' && payLower !== 'approved' && !pixCopiaCola) {
        const charge = await generateOrSendBookingCharge({
          osCode: record.ID_OS,
          trigger: 'manual',
          skipWhatsApp: true,
        });
        record = charge.record;
        payLower = record.Status_Pagamento.toLowerCase();
        pixCopiaCola = charge.pix?.pixCopiaCola || '';
        qrCodeBase64 = charge.pix?.qrCodeBase64 || '';
      }

      const firstName = record.Cliente_Nome.trim().split(/\s+/)[0] || 'Cliente';
      res.json({
        ok: true,
        demoMode: env.demoMode,
        booking: {
          osCode: record.ID_OS,
          clientePrimeiroNome: firstName,
          veiculo: record.Veiculo,
          placa: record.Placa,
          servico: record.Servico,
          extras: record.Extras_Adicionais || '',
          dataServico: record.Data_Servico,
          horario: record.Horario,
          valorTotal: payLower === 'pago' || payLower === 'approved' ? record.Valor_Total : remainingAmount,
          statusPagamento: record.Status_Pagamento,
          statusOs: record.Status_OS,
          paymentMode,
          pixCopiaCola: isInactive ? '' : pixCopiaCola,
          qrCodeBase64: isInactive ? '' : qrCodeBase64,
        },
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar pagamento da OS.',
      });
    }
  });

  router.get('/api/public/extras/:extraId', async (req: Request, res: Response) => {
    try {
      const extraId = String(req.params.extraId || '').trim().toUpperCase();
      const extraCharge = await ensureFreshFieldExtraPix(extraId);
      if (!extraCharge) {
        res.status(404).json({ error: 'Link de pagamento extra não encontrado.' });
        return;
      }

      const record = await sheetsService.findAgendamentoByOsCode(extraCharge.osCode);
      const firstName = extraCharge.clienteNome.trim().split(/\s+/)[0] || 'Cliente';

      res.json({
        ok: true,
        demoMode: env.demoMode,
        extra: {
          id: extraCharge.id,
          osCode: extraCharge.osCode,
          clientePrimeiroNome: firstName,
          veiculo: record?.Veiculo || '',
          placa: record?.Placa || '',
          dataServico: extraCharge.dataServico,
          extras: extraCharge.extras,
          valorTotal: extraCharge.valorTotal,
          statusPagamento: extraCharge.statusPagamento,
          pixCopiaCola: extraCharge.pixCopiaCola,
          qrCodeBase64: extraCharge.qrCodeBase64,
          createdAt: extraCharge.createdAt,
          paidAt: extraCharge.paidAt || null,
        },
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar pagamento extra.',
      });
    }
  });

  // ===========================================================================
  // Washer Operational Links (Google Calendar & Email: A Caminho / Concluir)
  // ===========================================================================

  router.get('/api/os/:osCode/action', async (req: Request, res: Response) => {
    const osCode = String(req.params.osCode || '').trim();
    const status = String(req.query.status || '').trim() as WasherActionStatus;
    const token = String(req.query.token || '').trim();

    if (status !== 'em_deslocamento' && status !== 'concluido') {
      res.status(400).send(
        renderWasherActionHtml({
          ok: false,
          title: 'Ação inválida',
          subtitle: 'Use status=em_deslocamento ou status=concluido.',
        })
      );
      return;
    }

    if (!verifyActionToken(osCode, status, token)) {
      res.status(403).send(
        renderWasherActionHtml({
          ok: false,
          title: 'Link não autorizado',
          subtitle: 'Assinatura de segurança inválida para esta Ordem de Serviço.',
        })
      );
      return;
    }

    try {
      const result = await handleWasherOperationalAction({
        osCode,
        status,
        requirePhotos: true,
      });
      const title =
        status === 'em_deslocamento'
          ? '🛵 Status atualizado: A Caminho!'
          : '✅ Lavagem Concluída!';
      const subtitle = result.changed
        ? 'Planilha atualizada e cliente avisado automaticamente pelo WhatsApp.'
        : 'Este status já estava registrado anteriormente.';

      res.send(
        renderWasherActionHtml({
          ok: true,
          title,
          subtitle,
          details: `OS: ${result.record.ID_OS}\nCliente: ${result.record.Cliente_Nome}\nVeículo: ${result.record.Veiculo} (${result.record.Placa})\nData: ${formatISOToBR(result.record.Data_Servico)} às ${result.record.Horario}\nValor: ${formatBRL(result.record.Valor_Total)}`,
        })
      );
    } catch (error) {
      if (error instanceof PhotosRequiredError) {
        const record = await sheetsService.findAgendamentoByOsOrPhone(osCode);
        const portalUrl = record
          ? buildWasherPortalMagicLink(record.Unidade_Moto, record.ID_OS)
          : `${env.baseUrl}/lavador`;
        res.status(400).send(
          renderWasherActionHtml({
            ok: false,
            title: '📸 Fotos obrigatórias pendentes',
            subtitle: error.message,
            details: `Antes: ${error.photoSummary.beforeCount}/4 fotos\nDepois: ${error.photoSummary.afterCount}/4 fotos\n\nEnvie as fotos pelo seu Painel do Lavador para liberar a conclusão.`,
            ctaUrl: portalUrl,
            ctaLabel: '📲 Abrir Painel do Lavador e Enviar Fotos',
          })
        );
        return;
      }

      res.status(404).send(
        renderWasherActionHtml({
          ok: false,
          title: 'Erro ao atualizar OS',
          subtitle: error instanceof Error ? error.message : 'OS não encontrada.',
        })
      );
    }
  });

  // ===========================================================================
  // Webhook: Mercado Pago (Confirmação Automática Pix com Trava Anti-Duplicidade)
  // ===========================================================================

  router.post('/api/webhooks/mercadopago', async (req: Request, res: Response) => {
    try {
      const queryDataId = String(req.query['data.id'] || req.query.id || '').trim();
      const bodyDataId = String(req.body?.data?.id || '').trim();
      // MP v2 HMAC usa preferencialmente o query param data.id
      const dataId = queryDataId || bodyDataId;
      const topic = String(
        req.body?.type || req.body?.topic || req.query.topic || req.query.type || ''
      ).toLowerCase();

      if (topic && !topic.includes('payment')) {
        res.status(200).json({ ignored: true, reason: `topic=${topic}` });
        return;
      }

      if (!dataId) {
        res.status(200).json({ ignored: true, reason: 'missing payment id' });
        return;
      }

      const validSig = mercadoPagoService.verifyWebhookSignature({
        xSignature: req.header('x-signature'),
        xRequestId: req.header('x-request-id'),
        dataId,
      });

      if (!validSig) {
        res.status(401).json({ error: 'Assinatura Mercado Pago inválida.' });
        return;
      }

      // Always verify authoritative payment status directly against Mercado Pago API
      const paymentInfo = await mercadoPagoService.getPaymentById(dataId);
      if (!paymentInfo) {
        res.status(200).json({ ignored: true, reason: 'payment not found' });
        return;
      }

      if (paymentInfo.status !== 'approved') {
        res.status(200).json({
          processed: false,
          paymentId: paymentInfo.id,
          status: paymentInfo.status,
        });
        return;
      }

      // Detecta se o pagamento Pix é de um Serviço Extra em campo (EXT-...)
      const extRef = (paymentInfo.externalReference || '').trim().toUpperCase();
      const matchedExtra =
        extRef.startsWith('EXT-')
          ? await sheetsService.getWasherExtraChargeById(extRef)
          : await sheetsService.findWasherExtraChargeByPaymentId(paymentInfo.id);

      if (matchedExtra) {
        if (
          paymentInfo.transactionAmount > 0 &&
          paymentInfo.transactionAmount < matchedExtra.valorTotal - 0.02
        ) {
          console.error(
            `[Webhook MercadoPago] Valor divergente no extra ${matchedExtra.id}: pago=${paymentInfo.transactionAmount}, esperado=${matchedExtra.valorTotal}`
          );
          res.status(200).json({ processed: false, reason: 'amount_mismatch' });
          return;
        }
        const extraDispatch = await confirmExtraPaymentAndDispatch({
          extraId: matchedExtra.id,
          mpPaymentId: paymentInfo.id,
        });
        res.status(200).json({
          processed: true,
          kind: 'field_extra',
          alreadyConfirmed: extraDispatch.alreadyConfirmed,
          extraId: extraDispatch.extraCharge.id,
          osCode: extraDispatch.record.ID_OS,
          commissionCredited: extraDispatch.extraCharge.comissaoLavador,
        });
        return;
      }

      const targetOs = extRef
        ? await sheetsService.findAgendamentoByOsCode(extRef)
        : (await sheetsService.listAgendamentos()).find((a) => a.MP_Payment_ID === paymentInfo.id) || null;
      if (!targetOs) {
        res.status(200).json({
          ignored: true,
          reason: 'booking_not_found',
          paymentId: paymentInfo.id,
          externalReference: extRef || null,
        });
        return;
      }
      if (paymentInfo.transactionAmount > 0) {
        const expectedAmount = await sheetsService.getRemainingOsChargeAmount(targetOs);
        if (paymentInfo.transactionAmount < expectedAmount - 0.02) {
          console.error(
            `[Webhook MercadoPago] Valor divergente na OS ${targetOs.ID_OS}: pago=${paymentInfo.transactionAmount}, esperado=${expectedAmount}`
          );
          res.status(200).json({ processed: false, reason: 'amount_mismatch' });
          return;
        }
      }

      const dispatch = await confirmPaymentAndDispatch({
        idOs: paymentInfo.externalReference || undefined,
        mpPaymentId: paymentInfo.id,
      });

      res.status(200).json({
        processed: true,
        alreadyConfirmed: dispatch.alreadyConfirmed,
        osCode: dispatch.record.ID_OS,
        commissionRecorded: dispatch.record.Comissao_Lavador,
        commissionLabel: dispatch.commission.operationalLabel,
      });
    } catch (error) {
      console.error('[Webhook MercadoPago] Erro:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao processar webhook Pix.',
      });
    }
  });

  // ===========================================================================
  // Webhook: WhatsApp (Evolution API / Z-API) -> Canal do Lavador OU Agente IA Cliente
  // ===========================================================================

  const customerDebounceBuffers = new Map<
    string,
    { texts: string[]; profileName?: string; timer: ReturnType<typeof setTimeout> }
  >();

  const processCustomerMessageAndReply = async (params: {
    phone: string;
    text: string;
    profileName?: string;
  }) => {
    void notificationService.sendWhatsAppPresence(params.phone, 'composing', 4500);
    let reply;
    try {
      reply = await whatsappAgentService.handleIncomingMessage({
        phone: params.phone,
        text: params.text,
        profileName: params.profileName,
      });
    } catch (agentErr) {
      void notificationService.sendWhatsAppPresence(params.phone, 'paused', 100);
      throw agentErr;
    }

    await notificationService.sendWhatsAppBubbles(params.phone, reply.bubbles);
    if (reply.isolatedPixCode) {
      await notificationService.sendWhatsAppText(params.phone, reply.isolatedPixCode, {
        typingDelayMs: 900,
      });
    }
    return reply;
  };

  router.post('/api/webhooks/whatsapp', async (req: Request, res: Response) => {
    try {
      if (env.whatsapp.webhookSecret) {
        const receivedSecret =
          req.header('x-webhook-secret') || String(req.query.secret || '');
        const a = Buffer.from(receivedSecret, 'utf8');
        const b = Buffer.from(env.whatsapp.webhookSecret, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          res.status(401).json({ error: 'Webhook secret inválido.' });
          return;
        }
      }

      const parsed = parseWhatsAppWebhook(req.body || {});
      if (parsed.ignore || !parsed.phone) {
        res.status(200).json({ ignored: true });
        return;
      }

      if (parsed.messageId && isDuplicateWhatsappMessage(parsed.messageId)) {
        res.status(200).json({ ignored: true, reason: 'duplicate_message_id' });
        return;
      }

      // 1. Verifica primeiro se quem enviou a mensagem é um LAVADOR ATIVO cadastrado
      const matchedWasher = await sheetsService.findLavadorByPhone(parsed.phone);
      if (matchedWasher) {
        const runWasher = async () => {
          void notificationService.sendWhatsAppPresence(parsed.phone!, 'composing', 3000);
          const washerReply = await handleWasherIncomingWhatsApp({
            washer: matchedWasher,
            text: parsed.text || '',
            hasImage: parsed.hasImage,
            rawMessage: parsed.rawMessage,
          });
          await notificationService.sendWhatsAppBubbles(parsed.phone!, washerReply.bubbles);
          return washerReply;
        };

        // Em produção com Evolution API, responde 200 imediatamente para evitar timeout/reenvio
        if (!env.demoMode && env.whatsapp.provider === 'evolution') {
          res.status(200).json({ ok: true, mode: 'washer', queued: true, idMoto: matchedWasher.ID_Moto });
          void runWasher().catch(async (err) => {
            console.error('[Webhook WhatsApp Washer Async] Erro:', err);
            const msg = err instanceof Error ? err.message : 'Erro ao processar comando.';
            try {
              await notificationService.sendWhatsAppText(parsed.phone!, `⚠️ ${msg}`);
            } catch {
              // ignore secondary failure
            }
          });
          return;
        }

        const washerReply = await runWasher();
        res.status(200).json({
          ok: true,
          mode: 'washer',
          idMoto: matchedWasher.ID_Moto,
          action: washerReply.action,
          bubblesSent: washerReply.bubbles.length,
        });
        return;
      }

      // 2. Normaliza entrada do CLIENTE (texto, áudio transcrito via Gemini, pin de localização ou imagem)
      const resolveCustomerText = async (): Promise<{ text: string; directReply?: string }> => {
        if (parsed.text) {
          return { text: parsed.text };
        }
        if (parsed.location) {
          const parts = [
            parsed.location.name,
            parsed.location.address,
            `(${parsed.location.lat.toFixed(5)}, ${parsed.location.lng.toFixed(5)})`,
          ].filter(Boolean);
          return { text: `Enviei minha localização no WhatsApp: ${parts.join(' — ')}` };
        }
        if (parsed.hasAudio && parsed.rawMessage) {
          const audioMedia = await notificationService.downloadWhatsAppMediaBase64(
            parsed.rawMessage,
            'audio/ogg'
          );
          if (audioMedia) {
            const transcript = await whatsappAgentService.transcribeAudioWithGemini(
              audioMedia.buffer,
              audioMedia.mimeType
            );
            if (transcript) {
              return { text: transcript };
            }
          }
          return {
            text: '',
            directReply:
              'Recebi seu áudio! 🎙️ Por enquanto consigo te atender ainda mais rápido por mensagem de texto — pode escrever rapidinho o modelo do carro, bairro e dia que você prefere? 😊',
          };
        }
        if (parsed.hasImage) {
          return {
            text: '',
            directReply:
              'Recebi sua imagem! 📸 Se for comprovante de Pix, fique tranquilo(a) que nosso sistema confirma automaticamente assim que o Mercado Pago compensa (em poucos segundos). Se precisar de alguma ajuda, pode me escrever por aqui! 💚',
          };
        }
        return { text: '' };
      };

      // Em produção com Evolution API: ACK 200 rápido + debounce de 3s para agrupar mensagens picadas!
      if (!env.demoMode && env.whatsapp.provider === 'evolution') {
        res.status(200).json({ ok: true, mode: 'customer', queued: true });
        void (async () => {
          try {
            const resolved = await resolveCustomerText();
            if (resolved.directReply) {
              await notificationService.sendWhatsAppText(parsed.phone!, resolved.directReply);
              return;
            }
            if (!resolved.text) return;

            const phoneKey = parsed.phone!;
            void notificationService.sendWhatsAppPresence(phoneKey, 'composing', 4500);
            const existingBuf = customerDebounceBuffers.get(phoneKey);
            if (existingBuf) {
              clearTimeout(existingBuf.timer);
              existingBuf.texts.push(resolved.text);
              if (parsed.profileName) existingBuf.profileName = parsed.profileName;
            }
            const buf = existingBuf || {
              texts: [resolved.text],
              profileName: parsed.profileName,
              timer: setTimeout(() => {}, 0),
            };
            buf.timer = setTimeout(() => {
              customerDebounceBuffers.delete(phoneKey);
              const combinedText = buf.texts.join('\n');
              void processCustomerMessageAndReply({
                phone: phoneKey,
                text: combinedText,
                profileName: buf.profileName,
              }).catch(async (err) => {
                console.error('[Webhook WhatsApp Customer Async] Erro:', err);
                try {
                  await notificationService.sendWhatsAppText(
                    phoneKey,
                    'Opa, tive uma instabilidade momentânea aqui! Pode enviar sua mensagem novamente ou agendar direto pelo site: ' +
                      env.baseUrl
                  );
                } catch {
                  // ignore secondary failure
                }
              });
            }, 3000);
            customerDebounceBuffers.set(phoneKey, buf);
          } catch (err) {
            console.error('[Webhook WhatsApp Async Prep] Erro:', err);
          }
        })();
        return;
      }

      // Modo Demo / Testes: execução síncrona determinística
      const resolved = await resolveCustomerText();
      if (resolved.directReply) {
        await notificationService.sendWhatsAppText(parsed.phone, resolved.directReply);
        res.status(200).json({ ok: true, mode: 'customer_media_ack', bubblesSent: 1 });
        return;
      }
      if (!resolved.text) {
        res.status(200).json({ ignored: true });
        return;
      }

      const reply = await processCustomerMessageAndReply({
        phone: parsed.phone,
        text: resolved.text,
        profileName: parsed.profileName,
      });

      res.status(200).json({
        ok: true,
        mode: 'customer',
        bubblesSent: reply.bubbles.length,
        isolatedPixSent: Boolean(reply.isolatedPixCode),
        osCode: reply.osCode || null,
        toolCallsExecuted: reply.toolCallsExecuted,
      });
    } catch (error) {
      console.error('[Webhook WhatsApp] Erro:', error);
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro no agente WhatsApp.',
      });
    }
  });

  // ===========================================================================
  // Demo / Local Testing Endpoints (disponíveis apenas quando DEMO_MODE=true)
  // ===========================================================================

  if (env.demoMode) {
    router.post('/api/demo/confirm-pix/:osCode', async (req: Request, res: Response) => {
      try {
        const osCode = String(req.params.osCode || '').trim();
        const existing = await sheetsService.findAgendamentoByOsOrPhone(osCode);
        if (!existing) {
          res.status(404).json({ error: `OS ${osCode} não encontrada.` });
          return;
        }

        if (existing.MP_Payment_ID) {
          mercadoPagoService.markDemoPaymentApproved(existing.MP_Payment_ID);
        }

        const dispatch = await confirmPaymentAndDispatch({
          idOs: existing.ID_OS,
          mpPaymentId: existing.MP_Payment_ID || `DEMO-CONFIRMED-${Date.now()}`,
        });

        res.json({
          ok: true,
          alreadyConfirmed: dispatch.alreadyConfirmed,
          record: dispatch.record,
          commission: dispatch.commission,
          calendarEvent: dispatch.calendarEvent || null,
        });
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : 'Erro ao simular confirmação Pix.',
        });
      }
    });

    router.post('/api/demo/whatsapp-chat', async (req: Request, res: Response) => {
      try {
        const phone = String(req.body?.phone || '5591988887777');
        const text = String(req.body?.text || '').trim();
        const profileName = req.body?.profileName
          ? String(req.body.profileName)
          : 'Visitante';

        if (!text) {
          res.status(400).json({ error: 'Envie uma mensagem em "text".' });
          return;
        }

        const reply = await whatsappAgentService.handleIncomingMessage({
          phone,
          text,
          profileName,
        });

        res.json(reply);
      } catch (error) {
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Erro no simulador WhatsApp.',
        });
      }
    });

    router.post('/api/demo/confirm-extra-pix/:extraId', async (req: Request, res: Response) => {
      try {
        const extraId = String(req.params.extraId || '').trim().toUpperCase();
        const extra = await sheetsService.getWasherExtraChargeById(extraId);
        if (!extra) {
          res.status(404).json({ error: `Cobrança extra ${extraId} não encontrada.` });
          return;
        }
        if (extra.mpPaymentId) {
          mercadoPagoService.markDemoPaymentApproved(extra.mpPaymentId);
        }
        const dispatch = await confirmExtraPaymentAndDispatch({
          extraId: extra.id,
          mpPaymentId: extra.mpPaymentId || `DEMO-EXT-${Date.now()}`,
        });
        res.json({
          ok: true,
          alreadyConfirmed: dispatch.alreadyConfirmed,
          extraCharge: dispatch.extraCharge,
          record: dispatch.record,
        });
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : 'Erro ao confirmar Pix do extra.',
        });
      }
    });

    router.get('/api/demo/inspector', async (_req: Request, res: Response) => {
      const agendamentos = await sheetsService.listAgendamentos();
      res.json({
        agendamentos,
        calendarEvents: calendarService.getDemoEventsLog(),
        notifications: notificationService.getOutboxLog().slice(-20),
      });
    });
  }

  // ===========================================================================
  // Washer Portal API (/api/washer/*) & Admin Management Dashboard API (/api/admin/*)
  // ===========================================================================

  router.use('/api/washer', createWasherRouter());
  router.use('/api/admin', createAdminRouter());

  // ===========================================================================
  // Static Frontend Serving (Zero iframe / Google Sites scroll traps!)
  // ===========================================================================

  const frontendDir = path.resolve(__dirname, '../../frontend');

  // Impede servir *.html crus pelo express.static (forçando a injeção de BASE_PATH /ecojato) preservando query string
  router.get(/^\/(index|admin|lavador|pagar-os|pagar-extra)\.html$/i, (req: Request, res: Response) => {
    const base = resolveRequestBasePath(req);
    const qsIndex = req.originalUrl.indexOf('?');
    const qs = qsIndex >= 0 ? req.originalUrl.slice(qsIndex) : '';
    const name = req.path.replace(/^\/|\.html$/gi, '').toLowerCase();
    if (name === 'admin') {
      res.redirect(301, `${base}/admin${qs}`);
      return;
    }
    if (name === 'lavador') {
      res.redirect(301, `${base}/lavador${qs}`);
      return;
    }
    res.redirect(301, `${base}/${qs}`);
  });

  router.use(
    express.static(frontendDir, {
      index: false,
      extensions: [],
    })
  );

  router.get(['/admin', '/admin/*'], (req: Request, res: Response) => {
    sendFrontendHtml(res, path.join(frontendDir, 'admin.html'), resolveRequestBasePath(req));
  });

  router.get(['/lavador', '/lavador/*'], (req: Request, res: Response) => {
    sendFrontendHtml(res, path.join(frontendDir, 'lavador.html'), resolveRequestBasePath(req));
  });

  router.get('/pagar/:osCode', (req: Request, res: Response) => {
    sendFrontendHtml(res, path.join(frontendDir, 'pagar-os.html'), resolveRequestBasePath(req));
  });

  router.get('/pagar-extra/:extraId', (req: Request, res: Response) => {
    sendFrontendHtml(res, path.join(frontendDir, 'pagar-extra.html'), resolveRequestBasePath(req));
  });

  router.get('*', (req: Request, res: Response) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'Endpoint não encontrado.' });
      return;
    }
    // Arquivos estáticos ausentes (.map, .js, .css, imagens, fontes) devem retornar 404, nunca HTML 200
    if (/\.(map|js|css|png|jpg|jpeg|webp|svg|ico|json|woff2?|ttf)$/i.test(req.path)) {
      res.status(404).end();
      return;
    }
    sendFrontendHtml(res, path.join(frontendDir, 'index.html'), resolveRequestBasePath(req));
  });

  // Mount under configured subpath (e.g. /ecojato) AND root (for Railway healthcheck / direct preview)
  if (configuredBasePath) {
    app.use(configuredBasePath, router);
  }
  app.use('/', router);

  return app;
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution) {
  assertProductionSecretsSafe();
  const app = createApp();
  app.listen(env.port, '0.0.0.0', () => {
    console.log(`\n🚗 Eco Jato Delivery rodando em ${env.baseUrl} (porta ${env.port})`);
    if (env.basePath) {
      console.log(`   • Subcaminho ativo: ${env.basePath} (e raiz / para healthcheck)`);
    }
    console.log(`   • Modo Demo: ${env.demoMode ? 'ATIVO (banco local + Pix simulado)' : 'DESATIVADO (produção)'}`);
    console.log(`   • Fuso Horário: ${env.timezone} (${getBelemNow().isoDateTime})`);
    console.log(`   • IA WhatsApp: ${env.gemini.apiKey ? `Gemini (${env.gemini.model})` : 'Simulador Consultivo (adicione GEMINI_API_KEY)'}\n`);
    startOperationalScheduler();
  });
}
