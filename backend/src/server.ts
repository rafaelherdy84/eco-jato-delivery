import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Request, type Response } from 'express';
import cors from 'cors';
import { z } from 'zod';
import { env, normalizeBasePath } from './config/env.js';
import {
  BASE_SERVICES,
  EXTRA_SERVICES,
  MONTHLY_FIXED_SALARY_GOAL,
  STANDARD_SLOTS,
  formatBRL,
} from './config/catalog.js';
import { formatISOToBR, getBelemNow } from './utils/dateNormalizer.js';
import { verifyActionToken, type WasherActionStatus } from './utils/actionLinks.js';
import {
  createCustomerOtp,
  maskCustomerName,
  verifyCustomerMagicToken,
  verifyCustomerOtp,
} from './utils/customerAuth.js';
import { buildWasherPortalMagicLink } from './utils/washerAuth.js';
import { sheetsService } from './services/sheetsService.js';
import { mercadoPagoService } from './services/mercadopago.js';
import { calendarService } from './services/calendarService.js';
import { notificationService } from './services/notificationService.js';
import {
  PhotosRequiredError,
  buildBookingPaymentUrl,
  confirmExtraPaymentAndDispatch,
  confirmPaymentAndDispatch,
  createBookingWithPix,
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

const createBookingSchema = z.object({
  clienteNome: z.string().min(2, 'Informe seu nome completo.'),
  clienteWhats: z.string().min(8, 'Informe um WhatsApp válido com DDD.'),
  endereco: z.string().min(5, 'Informe o endereço completo em Belém ou Ananindeua.'),
  veiculo: z.string().min(2, 'Informe o modelo do veículo.'),
  placa: z.string().min(6, 'Informe a placa do veículo.'),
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
  const accent = params.ok ? '#0D5C4A' : '#B91C1C';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${params.title} — Eco Jato Delivery</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #F1F7F5; color: #102A24; margin: 0; padding: 24px; display: flex; min-height: 100vh; align-items: center; justify-content: center; box-sizing: border-box; }
    .card { background: #FFF; max-width: 440px; width: 100%; border-radius: 18px; padding: 28px; box-shadow: 0 12px 32px rgba(13,92,74,0.12); border-top: 6px solid ${accent}; }
    h1 { margin: 0 0 8px; font-size: 22px; color: ${accent}; }
    p { margin: 0 0 12px; line-height: 1.5; color: #36524B; }
    .box { background: #F4FAF8; border-radius: 10px; padding: 14px; font-size: 14px; white-space: pre-line; }
    .cta { display: inline-block; margin-top: 16px; background: #0D5C4A; color: #FFF; text-decoration: none; padding: 12px 18px; border-radius: 10px; font-weight: 700; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${params.title}</h1>
    <p>${params.subtitle}</p>
    ${params.details ? `<div class="box">${params.details}</div>` : ''}
    ${params.ctaUrl && params.ctaLabel ? `<a class="cta" href="${params.ctaUrl}">${params.ctaLabel}</a>` : ''}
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
  rawMessage?: Record<string, unknown>;
} {
  // Format 1: Evolution API v2 (messages.upsert)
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
    const msg = body.data.message || {};
    const hasImage = Boolean(msg.imageMessage);
    const text = String(
      msg.conversation ||
        msg.extendedTextMessage?.text ||
        msg.imageMessage?.caption ||
        msg.buttonsResponseMessage?.selectedDisplayText ||
        ''
    ).trim();
    if ((!text && !hasImage) || (text && isAutomatedVerificationMessage(text))) {
      return { ignore: true };
    }

    // Prefer real phone JID (@s.whatsapp.net) when WhatsApp delivers a @lid identifier
    const preferredJid =
      remoteJid.endsWith('@lid') && remoteJidAlt.endsWith('@s.whatsapp.net')
        ? remoteJidAlt
        : remoteJid;

    return {
      ignore: false,
      phone: preferredJid.replace(/@.*$/, ''),
      text,
      profileName: body.data.pushName ? String(body.data.pushName) : undefined,
      messageId: String(key.id || ''),
      hasImage,
      rawMessage: hasImage ? body.data : undefined,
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

function resolveRequestBasePath(req: Request): string {
  if (req.baseUrl) {
    return normalizeBasePath(req.baseUrl);
  }
  const forwarded = req.header('x-forwarded-prefix');
  if (forwarded && /^\/[a-zA-Z0-9/_-]+$/.test(forwarded.trim())) {
    return normalizeBasePath(forwarded);
  }
  return '';
}

function sendFrontendHtml(res: Response, filePath: string, basePath: string): void {
  let html = fs.readFileSync(filePath, 'utf-8');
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

export function createApp(options?: { basePath?: string }): express.Express {
  const app = express();
  const configuredBasePath = normalizeBasePath(
    options?.basePath !== undefined ? options.basePath : env.basePath
  );

  app.set('trust proxy', 1);
  app.use(cors());
  app.use(express.json({ limit: '6mb' }));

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
      const [washers, settings] = await Promise.all([
        sheetsService.getActiveLavadores(),
        sheetsService.getOperationalSettings(),
      ]);
      const nowBelem = getBelemNow();
      res.json({
        demoMode: env.demoMode,
        todayBelem: nowBelem.isoDate,
        monthlyCommissionGoal: MONTHLY_FIXED_SALARY_GOAL,
        slots: STANDARD_SLOTS,
        baseServices: BASE_SERVICES,
        extraServices: EXTRA_SERVICES,
        primaryWasher: washers[0] || null,
        settings,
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
      const availability = await sheetsService.consultarHorariosDisponiveis(dateParam);
      res.json(availability);
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Data inválida.',
      });
    }
  });

  router.post('/api/coupons/validate', async (req: Request, res: Response) => {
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

  router.post('/api/customers/request-code', async (req: Request, res: Response) => {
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

  router.post('/api/customers/verify-code', async (req: Request, res: Response) => {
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

  router.post('/api/bookings', async (req: Request, res: Response) => {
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
      const osCode = String(req.params.osCode || '').trim();
      const record = await sheetsService.findAgendamentoByOsOrPhone(osCode);
      if (!record) {
        res.status(404).json({ error: `Agendamento ${osCode} não encontrado.` });
        return;
      }

      const washer = await sheetsService.findLavadorByMotoId(record.Unidade_Moto);
      const cachedPix = mercadoPagoService.getCachedPix(record.ID_OS);

      res.json({
        osCode: record.ID_OS,
        statusPagamento: record.Status_Pagamento,
        statusOs: record.Status_OS,
        booking: record,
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
      let record = await sheetsService.findAgendamentoByOsOrPhone(osCode);
      if (!record) {
        res.status(404).json({ error: `Ordem de Serviço ${osCode} não encontrada.` });
        return;
      }

      const meta = await sheetsService.getOsPaymentMeta(record.ID_OS);
      const paymentMode = sheetsService.inferPaymentMode(record, meta);
      let payLower = record.Status_Pagamento.toLowerCase();

      // Verifica status ao vivo no Mercado Pago caso webhook tenha atrasado
      if (
        payLower !== 'pago' &&
        payLower !== 'approved' &&
        record.MP_Payment_ID &&
        !mercadoPagoService.isDemo()
      ) {
        try {
          const mp = await mercadoPagoService.getPaymentById(record.MP_Payment_ID);
          if (mp && mp.status === 'approved') {
            const confirmed = await confirmPaymentAndDispatch({
              idOs: record.ID_OS,
              mpPaymentId: mp.id,
            });
            record = confirmed.record;
            payLower = record.Status_Pagamento.toLowerCase();
          }
        } catch {
          // ignore transient poll error
        }
      }

      let pixCopiaCola = meta?.pixCopiaCola || mercadoPagoService.getCachedPix(record.ID_OS)?.pixCopiaCola || '';
      let qrCodeBase64 = meta?.qrCodeBase64 || mercadoPagoService.getCachedPix(record.ID_OS)?.qrCodeBase64 || '';

      // Se a OS ainda está em aberto e sem QR Code gerado, cria Pix oficial na hora
      if (
        payLower !== 'pago' &&
        payLower !== 'approved' &&
        record.Status_OS.toLowerCase() !== 'cancelado' &&
        !pixCopiaCola
      ) {
        const freshPix = await mercadoPagoService.createPixPayment({
          osCode: record.ID_OS,
          amount: record.Valor_Total,
          description: `Eco Jato Delivery (${record.ID_OS}) - ${record.Servico}`,
          payerName: record.Cliente_Nome,
        });
        record = await sheetsService.updateAgendamento(record.ID_OS, {
          MP_Payment_ID: freshPix.mpPaymentId,
        });
        pixCopiaCola = freshPix.pixCopiaCola;
        qrCodeBase64 = freshPix.qrCodeBase64;
        await sheetsService.setOsPaymentMeta(record.ID_OS, {
          paymentMode,
          paymentUrl: buildBookingPaymentUrl(record.ID_OS),
          pixCopiaCola,
          qrCodeBase64,
        });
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
          valorTotal: record.Valor_Total,
          statusPagamento: record.Status_Pagamento,
          statusOs: record.Status_OS,
          paymentMode,
          pixCopiaCola,
          qrCodeBase64,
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
      let extraCharge = await sheetsService.getWasherExtraChargeById(extraId);
      if (!extraCharge) {
        res.status(404).json({ error: 'Link de pagamento extra não encontrado.' });
        return;
      }

      // Live Mercado Pago fallback check when polling
      if (
        extraCharge.statusPagamento === 'aguardando_pagamento' &&
        extraCharge.mpPaymentId &&
        !mercadoPagoService.isDemo()
      ) {
        try {
          const mp = await mercadoPagoService.getPaymentById(extraCharge.mpPaymentId);
          if (mp && mp.status === 'approved') {
            const confirmed = await confirmExtraPaymentAndDispatch({
              extraId: extraCharge.id,
              mpPaymentId: mp.id,
            });
            extraCharge = confirmed.extraCharge;
          }
        } catch {
          // Ignore polling lookup errors
        }
      }

      const record = await sheetsService.findAgendamentoByOsOrPhone(extraCharge.osCode);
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
      const dataId = String(
        req.body?.data?.id || req.query['data.id'] || req.query.id || ''
      ).trim();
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

  router.post('/api/webhooks/whatsapp', async (req: Request, res: Response) => {
    try {
      if (env.whatsapp.webhookSecret) {
        const receivedSecret =
          req.header('x-webhook-secret') || String(req.query.secret || '');
        if (receivedSecret !== env.whatsapp.webhookSecret) {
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
        void notificationService.sendWhatsAppPresence(parsed.phone, 'composing', 3000);
        const washerReply = await handleWasherIncomingWhatsApp({
          washer: matchedWasher,
          text: parsed.text || '',
          hasImage: parsed.hasImage,
          rawMessage: parsed.rawMessage,
        });
        await notificationService.sendWhatsAppBubbles(parsed.phone, washerReply.bubbles);
        res.status(200).json({
          ok: true,
          mode: 'washer',
          idMoto: matchedWasher.ID_Moto,
          action: washerReply.action,
          bubblesSent: washerReply.bubbles.length,
        });
        return;
      }

      // Se for cliente enviando mídia sem texto, ignorar silenciosamente
      if (!parsed.text) {
        res.status(200).json({ ignored: true });
        return;
      }

      // 2. Fluxo normal de atendimento consultivo ao CLIENTE
      // Mostra "digitando..." imediatamente no WhatsApp do cliente enquanto a IA processa
      void notificationService.sendWhatsAppPresence(parsed.phone, 'composing', 4500);

      let reply;
      try {
        reply = await whatsappAgentService.handleIncomingMessage({
          phone: parsed.phone,
          text: parsed.text,
          profileName: parsed.profileName,
        });
      } catch (agentErr) {
        void notificationService.sendWhatsAppPresence(parsed.phone, 'paused', 100);
        throw agentErr;
      }

      // 1. Envia as bolhas humanizadas com "digitando..." proporcional ao tamanho do texto
      await notificationService.sendWhatsAppBubbles(parsed.phone, reply.bubbles);

      // 2. Se gerou Pix, envia o código Pix Copia e Cola em uma mensagem ISOLADA
      if (reply.isolatedPixCode) {
        await notificationService.sendWhatsAppText(parsed.phone, reply.isolatedPixCode, {
          typingDelayMs: 900,
        });
      }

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
  router.use(express.static(frontendDir, { index: false }));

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
