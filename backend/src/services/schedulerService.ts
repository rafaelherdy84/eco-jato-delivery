import { INACTIVE_BOOKING_STATUSES } from '../config/catalog.js';
import { getBelemNow } from '../utils/dateNormalizer.js';
import { notificationService } from './notificationService.js';
import { sheetsService } from './sheetsService.js';

export interface DailyBriefingDispatchResult {
  skipped: boolean;
  dateIso: string;
  sentCount: number;
  results: Array<{
    idMoto: string;
    washerName: string;
    phone: string;
    bookingsCount: number;
    status: 'sent' | 'no_phone' | 'error';
    error?: string;
  }>;
}

/**
 * Envia o resumo diário da agenda de hoje (07:50 Belém) no WhatsApp de cada lavador ativo.
 * Idempotente por dia quando force=false (evita disparos duplicados em reinícios do servidor).
 */
export async function sendDailyWasherBriefings(options?: {
  referenceDate?: Date;
  force?: boolean;
  idMoto?: string;
}): Promise<DailyBriefingDispatchResult> {
  const ref = options?.referenceDate ?? new Date();
  const todayIso = getBelemNow(ref).isoDate;
  const force = Boolean(options?.force);

  if (!force && !options?.idMoto) {
    const lastSent = await sheetsService.getLastDailyBriefingDate();
    if (lastSent === todayIso) {
      return {
        skipped: true,
        dateIso: todayIso,
        sentCount: 0,
        results: [],
      };
    }
  }

  const [washers, allBookings] = await Promise.all([
    sheetsService.getActiveLavadores(),
    sheetsService.listAgendamentos(),
  ]);

  const targetWashers = options?.idMoto
    ? washers.filter((w) => w.ID_Moto.toUpperCase() === options.idMoto!.trim().toUpperCase())
    : washers;

  const todayActiveBookings = allBookings.filter(
    (b) =>
      b.Data_Servico === todayIso &&
      !INACTIVE_BOOKING_STATUSES.has(b.Status_OS.toLowerCase()) &&
      !INACTIVE_BOOKING_STATUSES.has(b.Status_Pagamento.toLowerCase())
  );

  const results: DailyBriefingDispatchResult['results'] = [];
  let sentCount = 0;

  for (const washer of targetWashers) {
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const washerBookings = todayActiveBookings
      .filter((b) => b.Unidade_Moto === washer.ID_Moto)
      .sort((a, b) => a.Horario.localeCompare(b.Horario));

    if (!washer.Telefone) {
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
      results.push({
        idMoto: washer.ID_Moto,
        washerName,
        phone: washer.Telefone,
        bookingsCount: washerBookings.length,
        status: 'sent',
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Erro ao enviar WhatsApp';
      console.error(`[Scheduler] Falha ao enviar resumo 07:50 para ${washer.ID_Moto}:`, error);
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

  if (!options?.idMoto && (sentCount > 0 || targetWashers.length === 0)) {
    await sheetsService.setLastDailyBriefingDate(todayIso);
  }

  return {
    skipped: false,
    dateIso: todayIso,
    sentCount,
    results,
  };
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;
let briefingInFlight = false;

export function startOperationalScheduler(): void {
  if (schedulerTimer) return;

  const checkTick = async () => {
    if (briefingInFlight) return;
    const now = new Date();
    const belem = getBelemNow(now);
    // Janela de disparo: 07:50 até 07:58 (America/Belem, UTC-3) com idempotência por data
    if (belem.hour === 7 && belem.minute >= 50 && belem.minute <= 58) {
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

  schedulerTimer = setInterval(() => {
    void checkTick();
  }, 30_000);
  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }

  console.log('⏰ Scheduler operacional ativo: resumo diário dos lavadores às 07:50 (America/Belem).');
}
