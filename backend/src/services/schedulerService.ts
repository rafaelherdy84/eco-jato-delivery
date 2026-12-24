import { INACTIVE_BOOKING_STATUSES } from '../config/catalog.js';
import { getBelemNow } from '../utils/dateNormalizer.js';
import { generateOrSendBookingCharge } from './bookingOrchestrator.js';
import { notificationService } from './notificationService.js';
import { sheetsService } from './sheetsService.js';

const MAX_DAILY_BRIEFING_ATTEMPTS_PER_WASHER = 2;

export interface DailyBriefingDispatchResult {
  skipped: boolean;
  dateIso: string;
  sentCount: number;
  results: Array<{
    idMoto: string;
    washerName: string;
    phone: string;
    bookingsCount: number;
    status: 'sent' | 'skipped' | 'no_phone' | 'error';
    error?: string;
  }>;
}

/**
 * Envia o resumo diário da agenda de hoje (07:50 Belém) no WhatsApp de cada lavador ativo.
 * Idempotente POR LAVADOR (evita tempestade de retentativas a cada 30s quando um número falha
 * e evita reenvios duplicados em reinícios do servidor).
 */
export async function sendDailyWasherBriefings(options?: {
  referenceDate?: Date;
  force?: boolean;
  idMoto?: string;
}): Promise<DailyBriefingDispatchResult> {
  const ref = options?.referenceDate ?? new Date();
  const todayIso = getBelemNow(ref).isoDate;
  const force = Boolean(options?.force);

  const [washers, allBookings] = await Promise.all([
    sheetsService.getActiveLavadores(),
    sheetsService.listAgendamentos(),
  ]);

  const targetWashers = options?.idMoto
    ? washers.filter((w) => w.ID_Moto.toUpperCase() === options.idMoto!.trim().toUpperCase())
    : washers;

  // Exclui cancelados/expirados E agendamentos "aguardando_pagamento" (Pix antecipado ainda não pago)
  const todayActiveBookings = allBookings.filter((b) => {
    if (b.Data_Servico !== todayIso) return false;
    const osLower = b.Status_OS.toLowerCase();
    const payLower = b.Status_Pagamento.toLowerCase();
    if (INACTIVE_BOOKING_STATUSES.has(osLower) || INACTIVE_BOOKING_STATUSES.has(payLower)) {
      return false;
    }
    if (osLower === 'aguardando_pagamento') return false;
    return true;
  });

  const results: DailyBriefingDispatchResult['results'] = [];
  let sentCount = 0;
  let processedAny = false;

  for (const washer of targetWashers) {
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const washerBookings = todayActiveBookings
      .filter((b) => b.Unidade_Moto.toUpperCase() === washer.ID_Moto.toUpperCase())
      .sort((a, b) => a.Horario.localeCompare(b.Horario));

    if (!force) {
      const prior = await sheetsService.getDailyBriefingWasherState(washer.ID_Moto, todayIso);
      if (prior && prior.status === 'sent') {
        results.push({
          idMoto: washer.ID_Moto,
          washerName,
          phone: washer.Telefone || '',
          bookingsCount: washerBookings.length,
          status: 'skipped',
        });
        continue;
      }
      if (prior && prior.status === 'failed' && prior.attempts >= MAX_DAILY_BRIEFING_ATTEMPTS_PER_WASHER) {
        results.push({
          idMoto: washer.ID_Moto,
          washerName,
          phone: washer.Telefone || '',
          bookingsCount: washerBookings.length,
          status: 'skipped',
          error: `Máximo de ${MAX_DAILY_BRIEFING_ATTEMPTS_PER_WASHER} tentativas atingido hoje (${prior.lastError || 'falha anterior'}).`,
        });
        continue;
      }
    }

    processedAny = true;

    if (!washer.Telefone) {
      await sheetsService.recordDailyBriefingWasherAttempt({
        idMoto: washer.ID_Moto,
        isoDate: todayIso,
        status: 'failed',
        error: 'Telefone não cadastrado',
      });
      results.push({
        idMoto: washer.ID_Moto,
        washerName,
        phone: '',
        bookingsCount: washerBookings.length,
        status: 'no_phone',
      });
      continue;
    }

    try {
      await notificationService.notifyWasherDailyScheduleWhatsApp({
        washer,
        dateIso: todayIso,
        bookings: washerBookings,
      });
      sentCount += 1;
      await sheetsService.recordDailyBriefingWasherAttempt({
        idMoto: washer.ID_Moto,
        isoDate: todayIso,
        status: 'sent',
      });
      results.push({
        idMoto: washer.ID_Moto,
        washerName,
        phone: washer.Telefone,
        bookingsCount: washerBookings.length,
        status: 'sent',
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Erro ao enviar WhatsApp';
      const isPermanentInvalidNumber = /"exists"\s*:\s*false/i.test(msg);
      console.error(`[Scheduler] Falha ao enviar resumo 07:50 para ${washer.ID_Moto}:`, msg);
      await sheetsService.recordDailyBriefingWasherAttempt({
        idMoto: washer.ID_Moto,
        isoDate: todayIso,
        status: 'failed',
        error: msg.slice(0, 220),
        forceAttempts: isPermanentInvalidNumber ? MAX_DAILY_BRIEFING_ATTEMPTS_PER_WASHER : undefined,
      });
      results.push({
        idMoto: washer.ID_Moto,
        washerName,
        phone: washer.Telefone,
        bookingsCount: washerBookings.length,
        status: 'error',
        error: msg,
      });
    }
  }

  if (!options?.idMoto && sentCount > 0) {
    await sheetsService.setLastDailyBriefingDate(todayIso);
  }

  return {
    skipped: !processedAny,
    dateIso: todayIso,
    sentCount,
    results,
  };
}

/**
 * Envia lembrete automático (~2h antes) para clientes com lavagem confirmada hoje
 * (reduz no-shows e lembra da torneira + tomada 110V).
 */
export async function sendUpcomingPreWashReminders(referenceDate: Date = new Date()): Promise<number> {
  const belem = getBelemNow(referenceDate);
  const nowMinutes = belem.hour * 60 + belem.minute;
  const all = await sheetsService.listAgendamentos();
  let sent = 0;

  for (const record of all) {
    if (record.Data_Servico !== belem.isoDate) continue;
    const osLower = record.Status_OS.toLowerCase();
    const payLower = record.Status_Pagamento.toLowerCase();
    if (osLower !== 'confirmado' || INACTIVE_BOOKING_STATUSES.has(payLower)) continue;

    const [hh, mm] = record.Horario.split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;
    const slotMinutes = hh * 60 + mm;
    const diffMinutes = slotMinutes - nowMinutes;

    // Dispara quando faltam entre 95 e 135 minutos (~2h antes)
    if (diffMinutes < 95 || diffMinutes > 135) continue;

    const meta = await sheetsService.getOsPaymentMeta(record.ID_OS);
    if (meta?.preWashReminderSentAt) continue;

    try {
      const washer = await sheetsService.findLavadorByMotoId(record.Unidade_Moto);
      await notificationService.sendCustomerPreWashReminderWhatsApp({ record, washer });
      await sheetsService.setOsPaymentMeta(record.ID_OS, {
        preWashReminderSentAt: belem.isoDateTime,
      });
      sent += 1;
    } catch (err) {
      console.error(`[Scheduler] Falha ao enviar lembrete pré-lavagem da OS ${record.ID_OS}:`, err);
    }
  }

  return sent;
}

/**
 * Envia 1 lembrete gentil com Pix atualizado para lavagens pós-pagas concluídas há >2h ainda em aberto.
 */
export async function sendPostpaidOverdueReminders(referenceDate: Date = new Date()): Promise<number> {
  const belem = getBelemNow(referenceDate);
  const all = await sheetsService.listAgendamentos();
  const nowMs = referenceDate.getTime();
  let sent = 0;

  for (const record of all) {
    if (record.Status_OS.toLowerCase() !== 'concluido') continue;
    const payLower = record.Status_Pagamento.toLowerCase();
    if (payLower !== 'pos_pago_pendente' && payLower !== 'pendente_no_local') continue;

    const meta = await sheetsService.getOsPaymentMeta(record.ID_OS);
    if (meta?.postpaidReminderSentAt) continue;

    // Mede as 2h a partir da conclusão real (completedAt), com fallback para chargeSentAt
    const referenceTsStr = meta?.completedAt || meta?.chargeSentAt;
    if (!referenceTsStr) continue;

    const refMs = sheetsService.parseBelemDateTimeMs(referenceTsStr);
    if (!refMs || nowMs - refMs < 2 * 60 * 60 * 1000) continue;

    try {
      const charge = await generateOrSendBookingCharge({
        osCode: record.ID_OS,
        trigger: 'manual',
        skipWhatsApp: true,
      });
      if (!charge.alreadyPaid && charge.pix) {
        const amountToCharge = await sheetsService.getRemainingOsChargeAmount(record);
        await notificationService.sendCustomerPostpaidOverdueReminderWhatsApp({
          record,
          paymentUrl: charge.paymentUrl,
          pixCopiaCola: charge.pix.pixCopiaCola,
          amountToCharge,
        });
        await sheetsService.setOsPaymentMeta(record.ID_OS, {
          postpaidReminderSentAt: belem.isoDateTime,
        });
        sent += 1;
      }
    } catch (err) {
      console.error(`[Scheduler] Falha ao enviar lembrete pós-pago da OS ${record.ID_OS}:`, err);
    }
  }

  return sent;
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let maintenanceTimer: ReturnType<typeof setInterval> | null = null;
let briefingInFlight = false;
let maintenanceInFlight = false;

export function startOperationalScheduler(): void {
  if (schedulerTimer) return;

  const checkMorningTick = async () => {
    if (briefingInFlight) return;
    const now = new Date();
    const belem = getBelemNow(now);
    const minuteOfDay = belem.hour * 60 + belem.minute;
    // Janela ampliada 07:50 até 09:30 (recupera caso haja deploy/restart às 07:50) com idempotência por lavador
    if (minuteOfDay >= 7 * 60 + 50 && minuteOfDay <= 9 * 60 + 30) {
      briefingInFlight = true;
      try {
        const res = await sendDailyWasherBriefings({ referenceDate: now, force: false });
        if (!res.skipped) {
          console.log(
            `[Scheduler] Resumo diário 07:50 (${res.dateIso}) enviado para ${res.sentCount} lavador(es).`
          );
        }
      } catch (error) {
        console.error('[Scheduler] Erro no disparo automático 07:50:', error);
      } finally {
        briefingInFlight = false;
      }
    }
  };

  const runMaintenanceTick = async () => {
    if (maintenanceInFlight) return;
    maintenanceInFlight = true;
    try {
      const now = new Date();
      // 1. Auto-expira reservas Pix antecipado >30min (libera horários automaticamente!)
      const expired = await sheetsService.expireStalePendingBookings(30, now);
      if (expired.expiredCount > 0) {
        console.log(
          `[Scheduler] ${expired.expiredCount} reserva(s) Pix expirada(s) (>30min) liberadas: ${expired.expiredOsCodes.join(', ')}`
        );
      }

      // 2. Lembretes pré-lavagem (~2h antes) e pós-pago em aberto (>2h pós-conclusão)
      const [preWashCount, postpaidCount] = await Promise.all([
        sendUpcomingPreWashReminders(now),
        sendPostpaidOverdueReminders(now),
      ]);
      if (preWashCount > 0) {
        console.log(`[Scheduler] ${preWashCount} lembrete(s) pré-lavagem enviados.`);
      }
      if (postpaidCount > 0) {
        console.log(`[Scheduler] ${postpaidCount} lembrete(s) gentis de pós-pago enviados.`);
      }

      // 3. Snapshot diário rotativo do banco JSON (últimos 14 dias no Volume)
      const backup = await sheetsService.createDailyBackupSnapshot(now);
      if (backup.created) {
        console.log(
          `[Scheduler] Backup diário criado: ${backup.filename} (${backup.totalSnapshots} snapshots).`
        );
      }
    } catch (error) {
      console.error('[Scheduler] Erro na rotina de manutenção periódica:', error);
    } finally {
      maintenanceInFlight = false;
    }
  };

  schedulerTimer = setInterval(() => {
    void checkMorningTick();
  }, 60_000);
  schedulerTimer.unref?.();

  maintenanceTimer = setInterval(() => {
    void runMaintenanceTick();
  }, 10 * 60 * 1000);
  maintenanceTimer.unref?.();

  // Check initial startup (e cria backup diário ao subir o servidor)
  void checkMorningTick();
  void runMaintenanceTick();
  console.log(
    '⏰ Scheduler operacional ativo: resumo 07:50 (por lavador), auto-expiração Pix >30min, lembretes e backup diário.'
  );
}

export function stopOperationalScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
}
