import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../config/env.js';
import {
  ALL_WASHER_FIELD_EXTRAS,
  INACTIVE_BOOKING_STATUSES,
} from '../config/catalog.js';
import { getBelemNow } from '../utils/dateNormalizer.js';
import { getBillingCycleRange } from '../utils/billingCycle.js';
import {
  createWasherOtp,
  createWasherSessionToken,
  requireWasherAuth,
  verifyWasherMagicToken,
  verifyWasherOtp,
  type WasherSessionPayload,
} from '../utils/washerAuth.js';
import { maskCustomerName } from '../utils/customerAuth.js';
import {
  REQUIRED_PHOTOS_PER_STAGE,
  sheetsService,
  type AgendamentoRecord,
  type OsPhotoRecord,
  type WasherExtraChargeRecord,
} from '../services/sheetsService.js';
import { mercadoPagoService } from '../services/mercadopago.js';
import { notificationService } from '../services/notificationService.js';
import {
  PhotosRequiredError,
  confirmExtraPaymentAndDispatch,
  createWasherFieldExtraWithPix,
  ensureFreshFieldExtraPix,
  generateOrSendBookingCharge,
  handleWasherOperationalAction,
  notifyCustomerWasherArrivedAction,
} from '../services/bookingOrchestrator.js';

import { createRateLimiter } from '../utils/rateLimiter.js';

const MAX_PHOTO_BYTES = 4 * 1024 * 1024; // 4 MB decoded

const washerOtpRequestLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 8,
  keyPrefix: 'washer-otp-req',
  message: 'Muitas solicitações de código. Aguarde alguns minutos antes de tentar novamente.',
});

const washerOtpVerifyLimiter = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 15,
  keyPrefix: 'washer-otp-verify',
  message: 'Muitas tentativas de verificação. Aguarde alguns minutos.',
});

function hasValidImageMagicBytes(buffer: Buffer, mimeType: string): boolean {
  if (buffer.length < 12) return false;
  // JPEG: FF D8 FF
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (mimeType === 'image/png') {
    return (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  // WebP: RIFF .... WEBP
  if (mimeType === 'image/webp') {
    return (
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

const uploadPhotoSchema = z.object({
  stage: z.enum(['before', 'after']),
  imageDataUrl: z.string().min(40, 'Imagem inválida.'),
});

const createFieldExtraSchema = z.object({
  extras: z.array(z.string().min(1)).min(1, 'Selecione pelo menos um serviço extra.'),
});

/**
 * Remove o telefone/WhatsApp do cliente antes de devolver qualquer dado ao lavador.
 * Garante privacidade e impede contato direto ou pagamentos fora da Eco Jato.
 */
function sanitizeBookingForWasher<T extends AgendamentoRecord>(booking: T): Omit<T, 'Cliente_Whats'> {
  const { Cliente_Whats: _omitted, ...safe } = booking;
  return safe;
}

function sanitizeExtraForWasher<T extends WasherExtraChargeRecord>(
  extra: T
): Omit<T, 'clienteWhats' | 'pixCopiaCola'> {
  const { clienteWhats: _omittedWhats, pixCopiaCola: _omittedPix, ...safe } = extra;
  return safe;
}

function getWasherSession(req: Request): WasherSessionPayload {
  return (req as Request & { washerSession: WasherSessionPayload }).washerSession;
}

function formatPhotoForClient(photo: OsPhotoRecord) {
  return {
    ...photo,
    relativeUrl: `/api/photos/${encodeURIComponent(photo.osCode)}/${encodeURIComponent(photo.filename)}`,
  };
}

function decodeImageDataUrl(dataUrl: string): { buffer: Buffer; mimeType: string } {
  const match = dataUrl
    .trim()
    .match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match) {
    throw new Error('Formato de imagem não suportado. Envie JPG, PNG ou WebP.');
  }
  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0) {
    throw new Error('Arquivo de imagem vazio.');
  }
  if (buffer.length > MAX_PHOTO_BYTES) {
    throw new Error('Imagem muito grande (máximo 4 MB). Tente novamente com resolução menor.');
  }
  if (!hasValidImageMagicBytes(buffer, mimeType)) {
    throw new Error('Conteúdo do arquivo não corresponde a uma imagem válida (JPG, PNG ou WebP).');
  }
  return { buffer, mimeType };
}

export function createWasherRouter(): Router {
  const router = Router();

  // ===========================================================================
  // Autenticação do Lavador (Código WhatsApp 4 dígitos + Link Mágico)
  // ===========================================================================

  router.post('/auth/request-code', washerOtpRequestLimiter, async (req: Request, res: Response) => {
    try {
      const phone = String(req.body?.phone || '').trim();
      if (phone.replace(/\D/g, '').length < 8) {
        res.status(400).json({ error: 'Informe seu número de WhatsApp cadastrado com DDD.' });
        return;
      }

      const washer = await sheetsService.findLavadorByPhone(phone);
      if (!washer) {
        res.status(404).json({
          error:
            'WhatsApp não localizado entre os lavadores ativos. Peça ao gestor para verificar seu cadastro.',
        });
        return;
      }

      const otp = createWasherOtp(washer.ID_Moto, washer.Telefone);
      if (!otp.ok) {
        res.status(429).json({
          error: `Aguarde ${otp.retryAfterSeconds}s antes de pedir um novo código.`,
          retryAfterSeconds: otp.retryAfterSeconds,
        });
        return;
      }

      await notificationService.sendWasherOtpWhatsApp({
        washer,
        code: otp.code,
        expiresInMinutes: otp.expiresInMinutes,
      });

      res.json({
        ok: true,
        idMoto: washer.ID_Moto,
        maskedName: maskCustomerName(`${washer.Nome} ${washer.Sobrenome}`.trim()),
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

  router.post('/auth/verify-code', washerOtpVerifyLimiter, async (req: Request, res: Response) => {
    try {
      const phone = String(req.body?.phone || '').trim();
      const code = String(req.body?.code || '').trim();
      if (!phone || !code) {
        res.status(400).json({ error: 'Informe o WhatsApp e o código de 4 dígitos.' });
        return;
      }

      const check = verifyWasherOtp(phone, code);
      if (!check.ok) {
        res.status(401).json({ error: check.reason });
        return;
      }

      const washer = await sheetsService.findLavadorByMotoIdExact(check.idMoto);
      if (!washer || washer.Status !== 'ativo') {
        res.status(403).json({ error: 'Cadastro de lavador inativo ou removido.' });
        return;
      }

      const session = createWasherSessionToken(washer);
      res.json({
        ok: true,
        token: session.token,
        expiresAt: session.expiresAt,
        washer,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao validar o código.',
      });
    }
  });

  router.get('/auth/magic', async (req: Request, res: Response) => {
    try {
      const token = String(req.query.w || '').trim();
      const verified = verifyWasherMagicToken(token);
      if (!verified) {
        res.status(401).json({ error: 'Link de acesso do lavador inválido ou expirado.' });
        return;
      }

      const washers = await sheetsService.listLavadores();
      const washer = washers.find(
        (w) => w.ID_Moto.toUpperCase() === verified.idMoto.toUpperCase()
      );
      if (!washer || washer.Status !== 'ativo') {
        res.status(403).json({ error: 'Lavador não encontrado ou inativo.' });
        return;
      }

      const session = createWasherSessionToken(washer);
      res.json({
        ok: true,
        token: session.token,
        expiresAt: session.expiresAt,
        washer,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao abrir acesso direto.',
      });
    }
  });

  // Todas as rotas abaixo exigem sessão válida de lavador ATIVO (revogação imediata se desativado no /admin)
  router.use(requireWasherAuth);
  router.use(async (req: Request, res: Response, next) => {
    try {
      const session = getWasherSession(req);
      const washers = await sheetsService.listLavadores();
      const active = washers.find(
        (w) => w.ID_Moto.toUpperCase() === session.idMoto.toUpperCase() && w.Status === 'ativo'
      );
      if (!active) {
        res.status(403).json({
          error: 'Seu acesso de lavador foi desativado pela gestão. Entre em contato com a Eco Jato.',
          code: 'WASHER_INACTIVE',
        });
        return;
      }
      next();
    } catch {
      res.status(500).json({ error: 'Erro ao validar status do lavador.' });
    }
  });

  // ===========================================================================
  // Perfil, Catálogo de Extras em Campo & Agenda do Lavador
  // ===========================================================================

  router.get('/me', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const washer = await sheetsService.findLavadorByMotoIdExact(session.idMoto);
      if (!washer || washer.Status !== 'ativo') {
        res.status(403).json({
          error: 'Seu acesso de lavador foi desativado pela gestão.',
          code: 'WASHER_INACTIVE',
        });
        return;
      }
      const nowBelem = getBelemNow();
      const currentCycle = getBillingCycleRange(undefined);
      res.json({
        ok: true,
        demoMode: env.demoMode,
        todayIso: nowBelem.isoDate,
        belemTime: nowBelem.isoDateTime,
        washer,
        requiredPhotosPerStage: REQUIRED_PHOTOS_PER_STAGE,
        fieldExtrasCatalog: ALL_WASHER_FIELD_EXTRAS,
        currentCycle,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar perfil do lavador.',
      });
    }
  });

  router.get('/schedule', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const todayIso = getBelemNow().isoDate;
      const [allBookings, allPhotos, allExtras] = await Promise.all([
        sheetsService.listAgendamentos(),
        sheetsService.listOsPhotos(),
        sheetsService.listWasherExtraCharges({ unidadeMoto: session.idMoto }),
      ]);

      const myBookings = allBookings.filter(
        (b) =>
          b.Unidade_Moto.toUpperCase() === session.idMoto.toUpperCase() &&
          !INACTIVE_BOOKING_STATUSES.has(b.Status_OS.toLowerCase()) &&
          !INACTIVE_BOOKING_STATUSES.has(b.Status_Pagamento.toLowerCase()) &&
          b.Status_OS.toLowerCase() !== 'aguardando_pagamento'
      );

      const enrich = async (b: (typeof myBookings)[number]) => {
        const photos = allPhotos
          .filter((p) => p.osCode.toUpperCase() === b.ID_OS.toUpperCase())
          .map(formatPhotoForClient);
        const beforePhotos = photos.filter((p) => p.stage === 'before');
        const afterPhotos = photos.filter((p) => p.stage === 'after');
        const fieldExtras = allExtras
          .filter((e) => e.osCode.toUpperCase() === b.ID_OS.toUpperCase())
          .map((e) => sanitizeExtraForWasher(e));
        const payMeta = await sheetsService.getOsPaymentMeta(b.ID_OS);
        const paymentMode = sheetsService.inferPaymentMode(b, payMeta);

        return {
          ...sanitizeBookingForWasher(b),
          paymentMode,
          chargeSentAt: payMeta?.chargeSentAt || null,
          photos,
          beforePhotosCount: beforePhotos.length,
          afterPhotosCount: afterPhotos.length,
          requiredPerStage: REQUIRED_PHOTOS_PER_STAGE,
          readyToComplete:
            beforePhotos.length >= REQUIRED_PHOTOS_PER_STAGE &&
            afterPhotos.length >= REQUIRED_PHOTOS_PER_STAGE,
          fieldExtras,
        };
      };

      const today = await Promise.all(
        myBookings
          .filter((b) => b.Data_Servico === todayIso)
          .sort((a, b) => a.Horario.localeCompare(b.Horario))
          .map(enrich)
      );

      const upcoming = await Promise.all(
        myBookings
          .filter((b) => b.Data_Servico > todayIso)
          .sort((a, b) =>
            a.Data_Servico === b.Data_Servico
              ? a.Horario.localeCompare(b.Horario)
              : a.Data_Servico.localeCompare(b.Data_Servico)
          )
          .map(enrich)
      );

      const recentPast = await Promise.all(
        myBookings
          .filter((b) => b.Data_Servico < todayIso)
          .sort((a, b) =>
            a.Data_Servico === b.Data_Servico
              ? b.Horario.localeCompare(a.Horario)
              : b.Data_Servico.localeCompare(a.Data_Servico)
          )
          .slice(0, 10)
          .map(enrich)
      );

      res.json({
        todayIso,
        today,
        upcoming,
        recentPast,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar agenda do lavador.',
      });
    }
  });

  // ===========================================================================
  // Relatório do Ciclo Mensal (Último Dia Útil)
  // ===========================================================================

  router.get('/cycle', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const cycleParam = typeof req.query.cycle === 'string' ? req.query.cycle : undefined;
      const report = await sheetsService.getWasherCycleReport(session.idMoto, cycleParam);
      const safeReport = {
        ...report,
        bookings: report.bookings.map((b) => ({
          ...sanitizeBookingForWasher(b),
          fieldExtras: b.fieldExtras.map((e) => sanitizeExtraForWasher(e)),
        })),
        extraCharges: report.extraCharges.map((e) => sanitizeExtraForWasher(e)),
      };
      res.json({ ok: true, report: safeReport });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar extrato do ciclo.',
      });
    }
  });

  // ===========================================================================
  // Operação da OS (A Caminho / Cheguei no Local / Fotos 4+4 / Concluir)
  // ===========================================================================

  router.post('/os/:osCode/notify-arrival', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const result = await notifyCustomerWasherArrivedAction({
        osCode,
        idMoto: session.idMoto,
      });
      res.json({
        ok: true,
        sent: result.sent,
        chargeSent: result.chargeSent,
        osCode: result.record.ID_OS,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao avisar chegada ao cliente.',
      });
    }
  });

  router.post('/os/:osCode/send-charge', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const result = await generateOrSendBookingCharge({
        osCode,
        trigger: 'manual',
        idMoto: session.idMoto,
      });
      res.json({
        ok: true,
        alreadyPaid: result.alreadyPaid,
        sentWhatsApp: result.sentWhatsApp,
        qrCodeBase64: result.pix?.qrCodeBase64 || null,
        booking: sanitizeBookingForWasher(result.record),
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao enviar cobrança oficial pela Eco Jato.',
      });
    }
  });

  router.post('/os/:osCode/status', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const status = String(req.body?.status || '').trim().toLowerCase();

      if (status !== 'em_deslocamento' && status !== 'concluido') {
        res.status(400).json({ error: 'Status permitido: em_deslocamento ou concluido.' });
        return;
      }

      const existing = await sheetsService.findAgendamentoByOsCode(osCode);
      if (!existing) {
        res.status(404).json({ error: `OS ${osCode} não encontrada.` });
        return;
      }
      if (existing.Unidade_Moto.toUpperCase() !== session.idMoto.toUpperCase()) {
        res.status(403).json({ error: 'Esta OS pertence a outra unidade móvel.' });
        return;
      }

      const result = await handleWasherOperationalAction({
        osCode: existing.ID_OS,
        status,
        requirePhotos: true,
      });

      res.json({
        ok: true,
        changed: result.changed,
        chargeSent: Boolean(result.chargeSent),
        booking: sanitizeBookingForWasher(result.record),
      });
    } catch (error) {
      if (error instanceof PhotosRequiredError) {
        res.status(400).json({
          error: error.message,
          code: error.code,
          photoSummary: {
            ...error.photoSummary,
            photos: error.photoSummary.photos.map(formatPhotoForClient),
          },
        });
        return;
      }
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao atualizar status da OS.',
      });
    }
  });

  router.post('/os/:osCode/photos', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const osCode = String(req.params.osCode || '').trim().toUpperCase();

      const parsed = uploadPhotoSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Dados da foto inválidos.' });
        return;
      }

      const existing = await sheetsService.findAgendamentoByOsCode(osCode);
      if (!existing) {
        res.status(404).json({ error: `OS ${osCode} não encontrada.` });
        return;
      }
      if (existing.Unidade_Moto.toUpperCase() !== session.idMoto.toUpperCase()) {
        res.status(403).json({ error: 'Esta OS pertence a outra unidade móvel.' });
        return;
      }
      const existingOsLower = existing.Status_OS.toLowerCase();
      if (
        existingOsLower === 'concluido' ||
        existingOsLower === 'aguardando_pagamento' ||
        INACTIVE_BOOKING_STATUSES.has(existingOsLower)
      ) {
        res.status(400).json({
          error: `Não é possível enviar fotos para uma OS com status "${existing.Status_OS}".`,
        });
        return;
      }

      const { buffer, mimeType } = decodeImageDataUrl(parsed.data.imageDataUrl);
      const saved = await sheetsService.saveOsPhoto({
        osCode: existing.ID_OS,
        stage: parsed.data.stage,
        buffer,
        mimeType,
        uploadedByMoto: session.idMoto,
      });

      res.status(201).json({
        ok: true,
        photo: formatPhotoForClient(saved.photo),
        summary: {
          ...saved.summary,
          photos: saved.summary.photos.map(formatPhotoForClient),
        },
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Não foi possível salvar a foto.',
      });
    }
  });

  router.delete('/os/:osCode/photos/:photoId', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const photoId = String(req.params.photoId || '').trim();

      const existing = await sheetsService.findAgendamentoByOsCode(osCode);
      if (!existing) {
        res.status(404).json({ error: `OS ${osCode} não encontrada.` });
        return;
      }
      if (existing.Unidade_Moto.toUpperCase() !== session.idMoto.toUpperCase()) {
        res.status(403).json({ error: 'Esta OS pertence a outra unidade móvel.' });
        return;
      }
      if (existing.Status_OS.toLowerCase() === 'concluido') {
        res.status(400).json({ error: 'Não é possível remover fotos de uma OS já concluída.' });
        return;
      }

      const result = await sheetsService.deleteOsPhoto(existing.ID_OS, photoId);
      res.json({
        ok: true,
        deleted: result.deleted,
        summary: {
          ...result.summary,
          photos: result.summary.photos.map(formatPhotoForClient),
        },
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao remover foto.',
      });
    }
  });

  // ===========================================================================
  // Venda de Extras em Campo + Geração de Link Pix (Comissão Imediata)
  // ===========================================================================

  router.post('/os/:osCode/extras', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const parsed = createFieldExtraSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Selecione ao menos um extra.' });
        return;
      }

      const result = await createWasherFieldExtraWithPix({
        osCode,
        idMoto: session.idMoto,
        extras: parsed.data.extras,
      });

      res.status(201).json({
        ok: true,
        extraCharge: sanitizeExtraForWasher(result.extraCharge),
        sentWhatsApp: result.sentWhatsApp,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Não foi possível gerar o Pix do extra.',
      });
    }
  });

  router.post('/extras/:extraId/send-whatsapp', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const extraId = String(req.params.extraId || '').trim().toUpperCase();
      let extraCharge = await sheetsService.getWasherExtraChargeById(extraId);
      if (!extraCharge) {
        res.status(404).json({ error: 'Cobrança extra não encontrada.' });
        return;
      }
      if (extraCharge.unidadeMoto.toUpperCase() !== session.idMoto.toUpperCase()) {
        res.status(403).json({ error: 'Esta cobrança pertence a outra unidade.' });
        return;
      }
      if (extraCharge.statusPagamento !== 'aguardando_pagamento') {
        res.status(400).json({
          error:
            extraCharge.statusPagamento === 'pago'
              ? 'Esta cobrança extra já foi paga.'
              : 'Esta cobrança extra não está mais ativa.',
        });
        return;
      }
      // Garante que o Pix não esteja expirado antes de reenviar pelo WhatsApp oficial
      extraCharge = (await ensureFreshFieldExtraPix(extraId)) || extraCharge;
      if (extraCharge.statusPagamento === 'pago') {
        res.status(400).json({ error: 'Esta cobrança extra já foi confirmada como paga!' });
        return;
      }

      const record = await sheetsService.findAgendamentoByOsCode(extraCharge.osCode);
      if (!record) {
        res.status(404).json({ error: 'OS vinculada não encontrada.' });
        return;
      }

      const paymentUrl = `${env.baseUrl}/pagar-extra/${encodeURIComponent(extraCharge.id)}`;
      await notificationService.sendCustomerExtraPaymentLinkWhatsApp({
        record,
        extraCharge,
        paymentUrl,
      });

      res.json({ ok: true, sentViaEcoJato: true });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao enviar cobrança pelo WhatsApp da Eco Jato.',
      });
    }
  });

  router.get('/extras/:extraId', async (req: Request, res: Response) => {
    try {
      const session = getWasherSession(req);
      const extraId = String(req.params.extraId || '').trim().toUpperCase();
      let extraCharge = await sheetsService.getWasherExtraChargeById(extraId);
      if (!extraCharge) {
        res.status(404).json({ error: 'Cobrança extra não encontrada.' });
        return;
      }
      if (extraCharge.unidadeMoto.toUpperCase() !== session.idMoto.toUpperCase()) {
        res.status(403).json({ error: 'Esta cobrança pertence a outra unidade.' });
        return;
      }

      // Live Mercado Pago status fallback when webhook is delayed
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
          // Ignore polling check errors
        }
      }

      res.json({
        ok: true,
        extraCharge: sanitizeExtraForWasher(extraCharge),
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao consultar cobrança extra.',
      });
    }
  });

  return router;
}
