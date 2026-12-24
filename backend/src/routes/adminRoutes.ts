import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { env, hasGoogleCredentials } from '../config/env.js';
import {
  BASE_SERVICES,
  EXTRA_SERVICES,
  MONTHLY_FIXED_SALARY_GOAL,
  STANDARD_SLOTS,
  INACTIVE_BOOKING_STATUSES,
} from '../config/catalog.js';
import {
  createAdminSessionToken,
  requireAdminAuth,
  verifyAdminPassword,
  verifyGoogleAdminCredential,
  type AdminSessionPayload,
} from '../utils/adminAuth.js';
import { buildWasherActionLinks } from '../utils/actionLinks.js';
import { getBelemNow, normalizeDateToISO } from '../utils/dateNormalizer.js';
import { getBillingCycleKeyForDate } from '../utils/billingCycle.js';
import { createRateLimiter } from '../utils/rateLimiter.js';
import { REQUIRED_PHOTOS_PER_STAGE, sheetsService } from '../services/sheetsService.js';
import { mercadoPagoService } from '../services/mercadopago.js';
import { calendarService } from '../services/calendarService.js';
import { notificationService } from '../services/notificationService.js';
import { sendDailyWasherBriefings } from '../services/schedulerService.js';
import {
  confirmPaymentAndDispatch,
  createBookingWithPix,
  generateOrSendBookingCharge,
  handleWasherOperationalAction,
} from '../services/bookingOrchestrator.js';

const adminLoginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 15,
  keyPrefix: 'admin-login',
  message: 'Muitas tentativas de login. Aguarde 15 minutos e tente novamente.',
});

const loginSchema = z.object({
  password: z.string().min(1, 'Informe a senha administrativa.'),
});

const googleLoginSchema = z.object({
  credential: z.string().min(20, 'Credencial Google inválida.'),
});

const blockSchema = z.object({
  data: z.string().min(4, 'Informe a data.'),
  periodo: z.string().optional(),
  periodos: z.array(z.string()).optional(),
  motivo: z.string().optional().default('Bloqueio operacional'),
});

const couponSchema = z.object({
  codigo: z.string().min(3, 'Código deve ter no mínimo 3 caracteres.'),
  tipo: z.enum(['PORCENTAGEM', 'FIXO']),
  valor: z.coerce.number().positive('Valor deve ser positivo.'),
  status: z.enum(['ativo', 'inativo']).optional().default('ativo'),
});

const washerSchema = z.object({
  ID_Moto: z.string().optional(),
  Nome: z.string().min(2, 'Informe o nome do lavador.'),
  Sobrenome: z.string().optional().default(''),
  Telefone: z.string().optional().default(''),
  Moto_Modelo: z.string().min(2, 'Informe o modelo da moto/unidade.'),
  Cor: z.string().optional().default(''),
  Placa: z.string().optional().default(''),
  Foto_URL: z.string().optional().default(''),
  Status: z.enum(['ativo', 'inativo']).optional().default('ativo'),
  Email: z.string().optional().default(''),
});

const manualBookingSchema = z.object({
  clienteNome: z.string().min(2, 'Informe o nome do cliente.'),
  clienteWhats: z.string().min(8, 'Informe o WhatsApp com DDD.'),
  endereco: z.string().min(5, 'Informe o endereço completo.'),
  veiculo: z.string().min(2, 'Informe o modelo do veículo.'),
  placa: z.string().min(6, 'Informe a placa do veículo.'),
  servico: z.string().min(3, 'Selecione o serviço base.'),
  extras: z.array(z.string()).optional().default([]),
  data: z.string().min(4, 'Informe a data.'),
  horario: z.string().min(4, 'Informe o horário.'),
  cupom: z.string().optional(),
  unidadeMoto: z.string().optional(),
  markAsPaid: z.boolean().optional().default(false),
  paymentMode: z.enum(['antecipado', 'antes_servico', 'apos_lavagem']).optional(),
});

const updateBookingSchema = z.object({
  data: z.string().optional(),
  horario: z.string().optional(),
  unidadeMoto: z.string().optional(),
  endereco: z.string().optional(),
  veiculo: z.string().optional(),
  placa: z.string().optional(),
  statusOs: z.string().optional(),
  statusPagamento: z.string().optional(),
});

function getIntegrationsSnapshot() {
  return {
    demoMode: env.demoMode,
    storage: sheetsService.isDemoStorage() ? 'demo-local' : 'google-sheets',
    googleSheetsConfigured: Boolean(env.google.sheetId && hasGoogleCredentials()),
    googleCalendarConfigured: Boolean(env.google.calendarId && hasGoogleCredentials()),
    mercadoPagoConfigured: Boolean(env.mercadoPago.accessToken),
    geminiConfigured: Boolean(env.gemini.apiKey),
    geminiModel: env.gemini.model,
    whatsappProvider: env.whatsapp.provider,
    smtpConfigured: Boolean(env.email.host && env.email.user),
    timezone: env.timezone,
    belemTime: getBelemNow().isoDateTime,
  };
}

export function createAdminRouter(): Router {
  const router = Router();

  // ===========================================================================
  // Public Auth Routes
  // ===========================================================================

  router.get('/auth/info', (_req: Request, res: Response) => {
    const googleEnabled = Boolean(env.admin.googleClientId && env.admin.allowedEmails.length > 0);
    const passwordEnabled = Boolean(env.admin.allowPasswordLogin && env.admin.password);
    res.json({
      demoMode: env.demoMode,
      googleEnabled,
      googleClientId: googleEnabled ? env.admin.googleClientId : null,
      passwordEnabled,
      defaultPasswordHint:
        env.demoMode && passwordEnabled && env.admin.password === 'ecojato2026'
          ? 'ecojato2026'
          : null,
    });
  });

  router.post('/login', adminLoginLimiter, (req: Request, res: Response) => {
    if (!env.admin.allowPasswordLogin) {
      res.status(403).json({
        error: 'O login por senha está desativado. Utilize o botão "Entrar com Google".',
      });
      return;
    }

    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Informe a senha.' });
      return;
    }

    if (!verifyAdminPassword(parsed.data.password)) {
      res.status(401).json({ error: 'Senha incorreta. Tente novamente.' });
      return;
    }

    const session = createAdminSessionToken({ authMethod: 'password', name: 'Gestor' });
    res.json({
      ok: true,
      token: session.token,
      expiresAt: session.expiresAt,
      user: session.user,
      integrations: getIntegrationsSnapshot(),
    });
  });

  router.post('/login/google', adminLoginLimiter, async (req: Request, res: Response) => {
    const parsed = googleLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Credencial Google inválida.' });
      return;
    }

    try {
      const googleUser = await verifyGoogleAdminCredential(parsed.data.credential);
      const session = createAdminSessionToken({
        authMethod: 'google',
        email: googleUser.email,
        name: googleUser.name,
        picture: googleUser.picture,
      });

      res.json({
        ok: true,
        token: session.token,
        expiresAt: session.expiresAt,
        user: session.user,
        integrations: getIntegrationsSnapshot(),
      });
    } catch (error) {
      const statusCode =
        (error as { statusCode?: number })?.statusCode ||
        (env.admin.googleClientId ? 401 : 503);
      res.status(statusCode).json({
        error:
          error instanceof Error
            ? error.message
            : 'Falha ao validar sua conta Google.',
      });
    }
  });

  // All routes below require valid admin token
  router.use(requireAdminAuth);

  // ===========================================================================
  // Session & Executive Dashboard Overview
  // ===========================================================================

  router.get('/session', (req: Request, res: Response) => {
    const adminUser = (req as Request & { adminUser?: AdminSessionPayload }).adminUser;
    res.json({
      ok: true,
      user: adminUser
        ? {
            email: adminUser.email,
            name: adminUser.name,
            picture: adminUser.picture,
            authMethod: adminUser.authMethod,
          }
        : null,
      integrations: getIntegrationsSnapshot(),
    });
  });

  router.get('/dashboard', async (req: Request, res: Response) => {
    try {
      const monthParam = typeof req.query.month === 'string' ? req.query.month : undefined;
      const [analytics, settings] = await Promise.all([
        sheetsService.getDashboardAnalytics(monthParam),
        sheetsService.getOperationalSettings(),
      ]);
      res.json({
        analytics,
        settings,
        integrations: getIntegrationsSnapshot(),
        catalog: {
          baseServices: BASE_SERVICES,
          extraServices: EXTRA_SERVICES,
          slots: STANDARD_SLOTS,
          monthlyGoal: MONTHLY_FIXED_SALARY_GOAL,
        },
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar dashboard.',
      });
    }
  });

  router.get('/settings', async (_req: Request, res: Response) => {
    try {
      const settings = await sheetsService.getOperationalSettings();
      res.json({ ok: true, settings });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar configurações.',
      });
    }
  });

  router.patch('/settings', async (req: Request, res: Response) => {
    try {
      const patch: Record<string, boolean> = {};
      if (typeof req.body?.allowBookingWithoutPrepayment === 'boolean') {
        patch.allowBookingWithoutPrepayment = req.body.allowBookingWithoutPrepayment;
      }
      if (typeof req.body?.allowPostpaidForNewCustomers === 'boolean') {
        patch.allowPostpaidForNewCustomers = req.body.allowPostpaidForNewCustomers;
      }
      if (typeof req.body?.autoChargeOnEnRoute === 'boolean') {
        patch.autoChargeOnEnRoute = req.body.autoChargeOnEnRoute;
      }
      const settings = await sheetsService.updateOperationalSettings(patch);
      res.json({ ok: true, settings });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao atualizar configurações.',
      });
    }
  });

  // ===========================================================================
  // Agendamentos (Bookings) Management
  // ===========================================================================

  router.get('/bookings', async (req: Request, res: Response) => {
    try {
      const statusFilter = String(req.query.status || '').trim().toLowerCase();
      const paymentFilter = String(req.query.payment || '').trim().toLowerCase();
      const dateFilter = String(req.query.date || '').trim();
      const monthFilter = String(req.query.month || '').trim();
      const washerFilter = String(req.query.washer || '').trim().toUpperCase();
      const search = String(req.query.search || '').trim().toLowerCase();

      const [all, allPhotos, allFieldExtras] = await Promise.all([
        sheetsService.listAgendamentos(),
        sheetsService.listOsPhotos(),
        sheetsService.listWasherExtraCharges(),
      ]);
      const nowMs = Date.now();
      const staleThresholdMs = nowMs - 30 * 60 * 1000;

      const filtered = all
        .filter((item) => {
          if (statusFilter && statusFilter !== 'todos') {
            if (item.Status_OS.toLowerCase() !== statusFilter) return false;
          }
          if (paymentFilter && paymentFilter !== 'todos') {
            const payLower = item.Status_Pagamento.toLowerCase();
            if (paymentFilter === 'pendente_geral') {
              const isUnpaid =
                payLower === 'aguardando_pagamento' ||
                payLower === 'pendente_no_local' ||
                payLower === 'pos_pago_pendente';
              if (!isUnpaid || INACTIVE_BOOKING_STATUSES.has(item.Status_OS.toLowerCase())) {
                return false;
              }
            } else if (paymentFilter === 'pago') {
              if (payLower !== 'pago' && payLower !== 'approved') return false;
            } else if (payLower !== paymentFilter) {
              return false;
            }
          }
          if (dateFilter) {
            try {
              const iso = normalizeDateToISO(dateFilter);
              if (item.Data_Servico !== iso) return false;
            } catch {
              // ignore invalid date filter
            }
          }
          if (monthFilter && /^\d{4}-\d{2}$/.test(monthFilter)) {
            if (!item.Data_Servico || getBillingCycleKeyForDate(item.Data_Servico) !== monthFilter) {
              return false;
            }
          }
          if (washerFilter && washerFilter !== 'TODOS') {
            if (item.Unidade_Moto.toUpperCase() !== washerFilter) return false;
          }
          if (search) {
            const haystack = [
              item.ID_OS,
              item.Cliente_Nome,
              item.Cliente_Whats,
              item.Endereco,
              item.Veiculo,
              item.Placa,
              item.Servico,
              item.Cupom_Aplicado,
              item.Unidade_Moto,
            ]
              .join(' ')
              .toLowerCase();
            if (!haystack.includes(search)) return false;
          }
          return true;
        })
        .map((item) => {
          const links = buildWasherActionLinks(item.ID_OS);
          const createdMs = sheetsService.parseBelemDateTimeMs(item.Data_Criacao);
          const isStalePending =
            item.Status_Pagamento.toLowerCase() === 'aguardando_pagamento' &&
            !INACTIVE_BOOKING_STATUSES.has(item.Status_OS.toLowerCase()) &&
            createdMs !== null &&
            createdMs <= staleThresholdMs;

          const itemPhotos = allPhotos.filter(
            (p) => p.osCode.toUpperCase() === item.ID_OS.toUpperCase()
          );
          const beforeCount = itemPhotos.filter((p) => p.stage === 'before').length;
          const afterCount = itemPhotos.filter((p) => p.stage === 'after').length;
          const itemFieldExtras = allFieldExtras.filter(
            (e) => e.osCode.toUpperCase() === item.ID_OS.toUpperCase()
          );

          return {
            ...item,
            isStalePending,
            photosCount: {
              before: beforeCount,
              after: afterCount,
              requiredPerStage: REQUIRED_PHOTOS_PER_STAGE,
              readyToComplete:
                beforeCount >= REQUIRED_PHOTOS_PER_STAGE &&
                afterCount >= REQUIRED_PHOTOS_PER_STAGE,
            },
            fieldExtras: itemFieldExtras,
            actionLinks: {
              aCaminhoUrl: links.aCaminhoUrl,
              concluirUrl: links.concluirUrl,
            },
          };
        })
        .sort((a, b) => {
          const dateCmp = b.Data_Servico.localeCompare(a.Data_Servico);
          if (dateCmp !== 0) return dateCmp;
          return b.Horario.localeCompare(a.Horario);
        });

      res.json({
        total: filtered.length,
        bookings: filtered,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao listar agendamentos.',
      });
    }
  });

  router.post('/bookings', async (req: Request, res: Response) => {
    try {
      const parsed = manualBookingSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: parsed.error.issues[0]?.message || 'Verifique os dados do agendamento.',
        });
        return;
      }

      const { markAsPaid, ...bookingInput } = parsed.data;
      // Quando o admin já marca como pago, evita gerar Pix órfão no Mercado Pago e evita disparos contraditórios
      const created = markAsPaid
        ? await createBookingWithPix(
            { ...bookingInput, paymentMode: 'antecipado' },
            new Date(),
            { skipPixAndSideEffects: true }
          )
        : await createBookingWithPix(bookingInput);

      let confirmedDispatch = null;
      if (markAsPaid) {
        confirmedDispatch = await confirmPaymentAndDispatch({
          idOs: created.osCode,
          mpPaymentId: `MANUAL-ADMIN-${Date.now()}`,
        });
      }

      res.status(201).json({
        ok: true,
        osCode: created.osCode,
        booking: confirmedDispatch ? confirmedDispatch.record : created.record,
        pix: created.pix,
        confirmedImmediately: Boolean(confirmedDispatch),
        commission: confirmedDispatch ? confirmedDispatch.commission : created.commission,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Não foi possível criar o agendamento.',
      });
    }
  });

  router.patch('/bookings/:osCode', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim();
      const parsed = updateBookingSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Dados inválidos.' });
        return;
      }

      const updated = await sheetsService.rescheduleOrUpdateAgendamento(osCode, parsed.data);
      res.json({ ok: true, booking: updated });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao atualizar agendamento.',
      });
    }
  });

  router.post('/bookings/:osCode/confirm-payment', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim();
      const existing = await sheetsService.findAgendamentoByOsOrPhone(osCode);
      if (!existing) {
        res.status(404).json({ error: `OS ${osCode} não encontrada.` });
        return;
      }

      if (existing.MP_Payment_ID && env.demoMode) {
        mercadoPagoService.markDemoPaymentApproved(existing.MP_Payment_ID);
      }

      const dispatch = await confirmPaymentAndDispatch({
        idOs: existing.ID_OS,
        mpPaymentId: existing.MP_Payment_ID || `ADMIN-CONFIRMED-${Date.now()}`,
      });

      res.json({
        ok: true,
        alreadyConfirmed: dispatch.alreadyConfirmed,
        booking: dispatch.record,
        commission: dispatch.commission,
        calendarEvent: dispatch.calendarEvent || null,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao confirmar pagamento.',
      });
    }
  });

  router.post('/bookings/:osCode/send-charge', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const result = await generateOrSendBookingCharge({
        osCode,
        trigger: 'manual',
      });
      res.json({
        ok: true,
        alreadyPaid: result.alreadyPaid,
        sentWhatsApp: result.sentWhatsApp,
        paymentUrl: result.paymentUrl,
        booking: result.record,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao enviar cobrança Pix.',
      });
    }
  });

  router.get('/bookings/:osCode/photos', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim().toUpperCase();
      const summary = await sheetsService.getOsPhotoSummary(osCode);
      res.json({
        ok: true,
        ...summary,
        photos: summary.photos.map((p) => ({
          ...p,
          relativeUrl: `/api/photos/${encodeURIComponent(p.osCode)}/${encodeURIComponent(p.filename)}`,
        })),
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao carregar fotos da OS.',
      });
    }
  });

  router.post('/bookings/:osCode/status', async (req: Request, res: Response) => {
    try {
      const osCode = String(req.params.osCode || '').trim();
      const status = String(req.body?.status || '').trim().toLowerCase();

      if (status === 'em_deslocamento' || status === 'concluido') {
        const result = await handleWasherOperationalAction({
          osCode,
          status,
          requirePhotos: false,
        });
        res.json({ ok: true, changed: result.changed, booking: result.record });
        return;
      }

      if (status === 'cancelado') {
        const record = await sheetsService.cancelAgendamento(osCode);
        res.json({ ok: true, changed: true, booking: record });
        return;
      }

      res.status(400).json({
        error: 'Status inválido. Use: em_deslocamento, concluido ou cancelado.',
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao atualizar status da OS.',
      });
    }
  });

  router.post('/bookings/expire-stale', async (req: Request, res: Response) => {
    try {
      const maxAgeMinutes = Math.max(5, Number(req.body?.maxAgeMinutes || 30));
      const result = await sheetsService.expireStalePendingBookings(maxAgeMinutes);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao expirar Pix pendentes.',
      });
    }
  });

  // ===========================================================================
  // Bloqueios (Dias, Períodos e Horários Individuais)
  // ===========================================================================

  router.get('/blocks', async (_req: Request, res: Response) => {
    try {
      const blocks = await sheetsService.listBloqueios();
      res.json({ blocks });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao listar bloqueios.',
      });
    }
  });

  router.get('/blocks/day', async (req: Request, res: Response) => {
    try {
      const dateParam = String(req.query.date || 'hoje');
      const isoDate = normalizeDateToISO(dateParam);
      const [availability, allBlocks, allBookings, activeWashers] = await Promise.all([
        sheetsService.consultarHorariosDisponiveis(isoDate),
        sheetsService.listBloqueios(),
        sheetsService.listAgendamentos(),
        sheetsService.getActiveLavadores(),
      ]);

      const dayBlocks = allBlocks.filter((b) => b.Data === isoDate);
      const activeDayBookings = allBookings.filter(
        (a) =>
          a.Data_Servico === isoDate &&
          !INACTIVE_BOOKING_STATUSES.has(a.Status_OS.toLowerCase()) &&
          !INACTIVE_BOOKING_STATUSES.has(a.Status_Pagamento.toLowerCase())
      );

      const slotsDetail = STANDARD_SLOTS.map((slot) => {
        const slotBookings = activeDayBookings.filter((a) => a.Horario === slot);
        const directBlock = dayBlocks.find((b) => b.Periodo === slot) || null;
        const blockedInfo = availability.blockedSlots.find((b) => b.slot === slot) || null;
        return {
          slot,
          available: availability.availableSlots.includes(slot),
          directBlock,
          blockedReason: blockedInfo?.reason || null,
          bookingsCount: slotBookings.length,
          capacity: Math.max(1, activeWashers.length),
          bookings: slotBookings.map((b) => ({
            ID_OS: b.ID_OS,
            Cliente_Nome: b.Cliente_Nome,
            Veiculo: b.Veiculo,
            Unidade_Moto: b.Unidade_Moto,
            Status_OS: b.Status_OS,
          })),
        };
      });

      res.json({
        date: isoDate,
        dayBlockedReason: availability.dayBlockedReason || null,
        hasFullDayBlock: dayBlocks.some((b) => b.Periodo === 'DIA_TODO'),
        hasMorningBlock: dayBlocks.some((b) => b.Periodo === 'MANHA'),
        hasAfternoonBlock: dayBlocks.some((b) => b.Periodo === 'TARDE'),
        dayBlocks,
        slots: slotsDetail,
      });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao consultar grade do dia.',
      });
    }
  });

  router.post('/blocks', async (req: Request, res: Response) => {
    try {
      const parsed = blockSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Dados inválidos.' });
        return;
      }

      const targets =
        parsed.data.periodos && parsed.data.periodos.length > 0
          ? parsed.data.periodos
          : parsed.data.periodo
            ? [parsed.data.periodo]
            : [];

      if (targets.length === 0) {
        res.status(400).json({ error: 'Informe ao menos um período ou horário para bloquear.' });
        return;
      }

      const created = [];
      for (const p of targets) {
        const rec = await sheetsService.upsertBloqueio({
          data: parsed.data.data,
          periodo: p,
          motivo: parsed.data.motivo,
        });
        created.push(rec);
      }

      res.status(201).json({ ok: true, blocks: created });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao salvar bloqueio.',
      });
    }
  });

  router.delete('/blocks', async (req: Request, res: Response) => {
    try {
      const data = String(req.body?.data || req.query.data || '').trim();
      const periodo = String(req.body?.periodo || req.query.periodo || '').trim();
      if (!data || !periodo) {
        res.status(400).json({ error: 'Informe "data" e "periodo" para remover o bloqueio.' });
        return;
      }

      const result = await sheetsService.deleteBloqueio(data, periodo);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao remover bloqueio.',
      });
    }
  });

  // ===========================================================================
  // Cupons CRUD
  // ===========================================================================

  router.get('/coupons', async (_req: Request, res: Response) => {
    try {
      const analytics = await sheetsService.getDashboardAnalytics();
      res.json({ coupons: analytics.couponStats });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao listar cupons.',
      });
    }
  });

  router.post('/coupons', async (req: Request, res: Response) => {
    try {
      const parsed = couponSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Dados inválidos.' });
        return;
      }

      const coupon = await sheetsService.upsertCupom(parsed.data);
      res.status(201).json({ ok: true, coupon });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao salvar cupom.',
      });
    }
  });

  router.patch('/coupons/:codigo/toggle', async (req: Request, res: Response) => {
    try {
      const codigo = String(req.params.codigo || '').trim();
      const coupon = await sheetsService.toggleCupomStatus(codigo);
      res.json({ ok: true, coupon });
    } catch (error) {
      res.status(404).json({
        error: error instanceof Error ? error.message : 'Cupom não encontrado.',
      });
    }
  });

  router.delete('/coupons/:codigo', async (req: Request, res: Response) => {
    try {
      const codigo = String(req.params.codigo || '').trim();
      const result = await sheetsService.deleteCupom(codigo);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao excluir cupom.',
      });
    }
  });

  // ===========================================================================
  // Lavadores CRUD + Progresso Meta 50
  // ===========================================================================

  router.get('/washers', async (req: Request, res: Response) => {
    try {
      const monthParam = typeof req.query.month === 'string' ? req.query.month : undefined;
      const [washers, analytics] = await Promise.all([
        sheetsService.listLavadores(),
        sheetsService.getDashboardAnalytics(monthParam),
      ]);

      const progressMap = new Map(analytics.washerProgress.map((p) => [p.ID_Moto, p]));
      const enriched = washers.map((w) => ({
        ...w,
        metrics: progressMap.get(w.ID_Moto) || null,
      }));

      res.json({
        monthKey: analytics.monthKey,
        cycleRange: analytics.cycleRange,
        washers: enriched,
      });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao listar lavadores.',
      });
    }
  });

  router.post('/washers/send-daily-briefing', async (req: Request, res: Response) => {
    try {
      const idMoto = req.body?.idMoto ? String(req.body.idMoto).trim().toUpperCase() : undefined;
      const result = await sendDailyWasherBriefings({
        force: true,
        idMoto,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Erro ao enviar resumo diário.',
      });
    }
  });

  router.post('/washers', async (req: Request, res: Response) => {
    try {
      const parsed = washerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Dados inválidos.' });
        return;
      }

      const washer = await sheetsService.upsertLavador(parsed.data);
      res.status(201).json({ ok: true, washer });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao salvar lavador.',
      });
    }
  });

  router.patch('/washers/:idMoto/toggle', async (req: Request, res: Response) => {
    try {
      const idMoto = String(req.params.idMoto || '').trim();
      const washer = await sheetsService.toggleLavadorStatus(idMoto);
      res.json({ ok: true, washer });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao alterar status do lavador.',
      });
    }
  });

  router.delete('/washers/:idMoto', async (req: Request, res: Response) => {
    try {
      const idMoto = String(req.params.idMoto || '').trim();
      const result = await sheetsService.deleteLavador(idMoto);
      res.json({ ok: true, ...result });
    } catch (error) {
      res.status(400).json({
        error: error instanceof Error ? error.message : 'Erro ao excluir lavador.',
      });
    }
  });

  // ===========================================================================
  // Operação & Logs (Notificações + Agenda + Saúde das Integrações)
  // ===========================================================================

  router.get('/logs', (_req: Request, res: Response) => {
    res.json({
      integrations: getIntegrationsSnapshot(),
      notifications: notificationService.getOutboxLog().slice(-40).reverse(),
      calendarEvents: calendarService.getDemoEventsLog().slice(-30).reverse(),
    });
  });

  router.get('/backup', async (_req: Request, res: Response) => {
    try {
      const snapshot = await sheetsService.getDatabaseBackupPayload();
      const filename = `ecojato-backup-${getBelemNow().isoDate}.json`;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(JSON.stringify(snapshot, null, 2));
    } catch (error) {
      res.status(500).json({
        error: error instanceof Error ? error.message : 'Falha ao gerar backup do banco.',
      });
    }
  });

  return router;
}
