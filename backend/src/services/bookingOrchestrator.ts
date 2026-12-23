import { env } from '../config/env.js';
import {
  INACTIVE_BOOKING_STATUSES,
  formatBRL,
  resolveExtraService,
  type ExtraService,
} from '../config/catalog.js';
import { formatISOToBR } from '../utils/dateNormalizer.js';
import {
  REQUIRED_PHOTOS_PER_STAGE,
  sheetsService,
  type AgendamentoRecord,
  type CommissionCalculation,
  type CreateBookingInput,
  type LavadorRecord,
  type OsPhotoSummary,
  type PaymentMode,
  type WasherExtraChargeRecord,
} from './sheetsService.js';
import { getBelemNow } from '../utils/dateNormalizer.js';
import { isPixExpired, mercadoPagoService, type PixPaymentResult } from './mercadopago.js';
import { calendarService, type CalendarEventResult } from './calendarService.js';
import { notificationService } from './notificationService.js';
import type { WasherActionStatus } from '../utils/actionLinks.js';

async function settleAndLog(context: string, tasks: Array<Promise<unknown>>): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === 'rejected') {
      console.error(`[Orchestrator] Erro em efeito colateral (${context}):`, r.reason);
    }
  }
}

export interface CreateBookingWithPixResult {
  osCode: string;
  reusedExisting: boolean;
  paymentMode: PaymentMode;
  record: AgendamentoRecord;
  washer: LavadorRecord;
  commission: CommissionCalculation;
  pix: PixPaymentResult | null;
  paymentUrl: string;
  resumoFormatado: string;
}

export interface PaymentConfirmationDispatchResult {
  alreadyConfirmed: boolean;
  wasAlreadyScheduled?: boolean;
  latePaymentOnInactive?: boolean;
  record: AgendamentoRecord;
  washer: LavadorRecord;
  commission: CommissionCalculation;
  calendarEvent?: CalendarEventResult;
}

export interface BookingChargeDispatchResult {
  alreadyPaid: boolean;
  record: AgendamentoRecord;
  pix: PixPaymentResult | null;
  paymentUrl: string;
  sentWhatsApp: boolean;
}

export function buildBookingPaymentUrl(osCode: string): string {
  return `${env.baseUrl}/pagar/${encodeURIComponent(osCode.trim().toUpperCase())}`;
}

export async function createBookingWithPix(
  input: CreateBookingInput,
  referenceDate: Date = new Date()
): Promise<CreateBookingWithPixResult> {
  const { record, preview, reusedExisting } = await sheetsService.createAgendamento(
    input,
    referenceDate
  );

  const meta = await sheetsService.getOsPaymentMeta(record.ID_OS);
  const paymentMode = sheetsService.inferPaymentMode(record, meta);
  const paymentUrl = buildBookingPaymentUrl(record.ID_OS);

  let pix: PixPaymentResult | null = null;
  let updatedRecord = record;

  if (paymentMode === 'antecipado') {
    pix = mercadoPagoService.getCachedPix(record.ID_OS) || null;
    const nextAttempt = (meta?.pixAttempt || 0) + 1;

    if (!pix && meta?.pixCopiaCola && record.MP_Payment_ID && !isPixExpired(meta.pixExpiresAt)) {
      pix = {
        mpPaymentId: record.MP_Payment_ID,
        status: 'pending',
        pixCopiaCola: meta.pixCopiaCola,
        qrCodeBase64: meta.qrCodeBase64 || '',
        expiresAt: meta.pixExpiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        isDemo: mercadoPagoService.isDemo(),
      };
    }

    if (!pix && reusedExisting && record.MP_Payment_ID) {
      const existingPayment = await mercadoPagoService.getPaymentById(record.MP_Payment_ID);
      if (
        existingPayment?.status === 'pending' &&
        existingPayment.pixCopiaCola &&
        !isPixExpired(existingPayment.dateOfExpiration)
      ) {
        pix = {
          mpPaymentId: existingPayment.id,
          status: existingPayment.status,
          pixCopiaCola: existingPayment.pixCopiaCola,
          qrCodeBase64: existingPayment.qrCodeBase64 || '',
          expiresAt:
            existingPayment.dateOfExpiration || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          isDemo: mercadoPagoService.isDemo(),
        };
      }
    }

    let generatedNewPix = false;
    if (!pix) {
      const description = `Eco Jato Delivery (${record.ID_OS}) - ${record.Servico}`;
      const chargeAmount = await sheetsService.getRemainingOsChargeAmount(record);
      try {
        pix = await mercadoPagoService.createPixPayment({
          osCode: record.ID_OS,
          amount: chargeAmount,
          description,
          payerName: record.Cliente_Nome,
          attempt: nextAttempt,
          forceNew: nextAttempt > 1,
        });
        generatedNewPix = true;
      } catch (err) {
        // Evita OS órfã travando horário quando falha a geração inicial do Pix no Mercado Pago
        if (!reusedExisting && !record.MP_Payment_ID) {
          try {
            await sheetsService.cancelAgendamento(record.ID_OS);
          } catch {
            // best effort
          }
        }
        throw err;
      }
    }

    updatedRecord =
      record.MP_Payment_ID === pix.mpPaymentId
        ? record
        : await sheetsService.updateAgendamento(record.ID_OS, {
            MP_Payment_ID: pix.mpPaymentId,
          });

    await sheetsService.setOsPaymentMeta(updatedRecord.ID_OS, {
      paymentMode,
      paymentUrl,
      pixCopiaCola: pix.pixCopiaCola,
      qrCodeBase64: pix.qrCodeBase64,
      pixExpiresAt: pix.expiresAt,
      pixAttempt: generatedNewPix ? nextAttempt : meta?.pixAttempt || 1,
    });
  } else if (!reusedExisting) {
    // Agendamento sem pagamento antecipado (antes_servico ou apos_lavagem):
    // reserva garantida imediatamente + Agenda + avisos oficiais para lavador e cliente!
    await sheetsService.setOsPaymentMeta(updatedRecord.ID_OS, {
      paymentMode,
      paymentUrl,
    });

    try {
      await calendarService.createAppointmentEvent({
        record: updatedRecord,
        washer: preview.washer,
        commission: preview.commission,
      });
    } catch (err) {
      console.error('[Orchestrator] Erro ao criar evento no Google Agenda (sem antecipação):', err);
    }

    await settleAndLog(`deferred-booking:${updatedRecord.ID_OS}`, [
      notificationService.sendWasherConfirmationEmail({
        record: updatedRecord,
        washer: preview.washer,
        commission: preview.commission,
      }),
      notificationService.notifyWasherNewBookingWhatsApp({
        record: updatedRecord,
        washer: preview.washer,
        commission: preview.commission,
      }),
      notificationService.notifyCustomerBookingScheduledDeferred({
        record: updatedRecord,
        washer: preview.washer,
        paymentMode,
      }),
    ]);
  }

  const washerFullName = `${preview.washer.Nome} ${preview.washer.Sobrenome}`.trim();
  const extrasText = updatedRecord.Extras_Adicionais
    ? `\n✨ *Extras:* ${updatedRecord.Extras_Adicionais}`
    : '';
  const cupomText = updatedRecord.Cupom_Aplicado
    ? `\n🏷️ *Cupom:* ${updatedRecord.Cupom_Aplicado}`
    : '';

  const footerLine =
    paymentMode === 'apos_lavagem'
      ? `✨ *1ª Lavagem com Pagamento Posterior:* horário garantido! Você não paga nada agora — enviaremos o Pix oficial da Eco Jato aqui após concluirmos a lavagem. 💚`
      : paymentMode === 'antes_servico'
        ? `💳 *Pagamento sem antecipação:* horário garantido! Você não precisa pagar agora — enviaremos o Pix oficial da Eco Jato aqui antes de iniciar o serviço. 💚`
        : `Vou te mandar o código *Pix Copia e Cola* na próxima mensagem pra ficar bem fácil de copiar! Assim que o pagamento cair, já confirmo automaticamente por aqui. 💚`;

  const resumoFormatado = [
    `🧾 *Resumo do seu agendamento — Eco Jato Delivery*`,
    `• *OS:* ${updatedRecord.ID_OS}`,
    `• *Data/Horário:* ${formatISOToBR(updatedRecord.Data_Servico)} às ${updatedRecord.Horario}`,
    `• *Veículo:* ${updatedRecord.Veiculo} (${updatedRecord.Placa})`,
    `• *Endereço:* ${updatedRecord.Endereco}`,
    `• *Serviço:* ${updatedRecord.Servico}${extrasText}${cupomText}`,
    `• *Total via Pix:* ${formatBRL(updatedRecord.Valor_Total)}`,
    ``,
    `🛵 *Lavador:* ${washerFullName} (${preview.washer.Moto_Modelo} ${preview.washer.Cor})`,
    `💧 *Lembrete:* deixe 1 ponto de água (torneira) e 1 tomada 110V acessíveis no local.`,
    ``,
    footerLine,
  ].join('\n');

  return {
    osCode: updatedRecord.ID_OS,
    reusedExisting,
    paymentMode,
    record: updatedRecord,
    washer: preview.washer,
    commission: preview.commission,
    pix,
    paymentUrl,
    resumoFormatado,
  };
}

/**
 * Gera (ou reaproveita) o Pix oficial Mercado Pago da OS e dispara o link + Pix Copia e Cola
 * exclusivamente pelo WhatsApp oficial da Eco Jato para o cliente.
 */
export async function generateOrSendBookingCharge(params: {
  osCode: string;
  trigger: 'en_route' | 'arrival' | 'post_wash' | 'manual';
  idMoto?: string;
  skipWhatsApp?: boolean;
}): Promise<BookingChargeDispatchResult> {
  const existing = await sheetsService.findAgendamentoByOsCode(params.osCode);
  if (!existing) {
    throw new Error(`OS ${params.osCode} não encontrada.`);
  }
  if (params.idMoto && existing.Unidade_Moto.toUpperCase() !== params.idMoto.trim().toUpperCase()) {
    throw new Error('Esta OS pertence a outra unidade móvel.');
  }
  if (INACTIVE_BOOKING_STATUSES.has(existing.Status_OS.toLowerCase())) {
    throw new Error(`Não é possível cobrar uma OS com status ${existing.Status_OS}.`);
  }

  const paymentUrl = buildBookingPaymentUrl(existing.ID_OS);
  const payLower = existing.Status_Pagamento.toLowerCase();
  if (payLower === 'pago' || payLower === 'approved') {
    return {
      alreadyPaid: true,
      record: existing,
      pix: null,
      paymentUrl,
      sentWhatsApp: false,
    };
  }

  const meta = await sheetsService.getOsPaymentMeta(existing.ID_OS);
  const paymentMode = sheetsService.inferPaymentMode(existing, meta);
  const chargeAmount = await sheetsService.getRemainingOsChargeAmount(existing);
  const nextAttempt = (meta?.pixAttempt || 0) + 1;

  let pix = mercadoPagoService.getCachedPix(existing.ID_OS);

  if (!pix && meta?.pixCopiaCola && existing.MP_Payment_ID && !isPixExpired(meta.pixExpiresAt)) {
    pix = {
      mpPaymentId: existing.MP_Payment_ID,
      status: 'pending',
      pixCopiaCola: meta.pixCopiaCola,
      qrCodeBase64: meta.qrCodeBase64 || '',
      expiresAt: meta.pixExpiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      isDemo: mercadoPagoService.isDemo(),
    };
  }

  if (!pix && existing.MP_Payment_ID && !mercadoPagoService.isDemo()) {
    try {
      const mp = await mercadoPagoService.getPaymentById(existing.MP_Payment_ID);
      if (mp && mp.status === 'approved') {
        const confirmed = await confirmPaymentAndDispatch({
          idOs: existing.ID_OS,
          mpPaymentId: mp.id,
        });
        return {
          alreadyPaid: true,
          record: confirmed.record,
          pix: null,
          paymentUrl,
          sentWhatsApp: false,
        };
      }
      if (
        mp &&
        mp.status === 'pending' &&
        mp.pixCopiaCola &&
        !isPixExpired(mp.dateOfExpiration) &&
        Math.abs((mp.transactionAmount || 0) - chargeAmount) < 0.02
      ) {
        pix = {
          mpPaymentId: mp.id,
          status: mp.status,
          pixCopiaCola: mp.pixCopiaCola,
          qrCodeBase64: mp.qrCodeBase64 || '',
          expiresAt: mp.dateOfExpiration || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          isDemo: false,
        };
      }
    } catch {
      // Fall through and create fresh Pix
    }
  }

  let generatedNewPix = false;
  if (!pix) {
    const description = `Eco Jato Delivery (${existing.ID_OS}) - ${existing.Servico}`;
    pix = await mercadoPagoService.createPixPayment({
      osCode: existing.ID_OS,
      amount: chargeAmount,
      description,
      payerName: existing.Cliente_Nome,
      attempt: nextAttempt,
      forceNew: nextAttempt > 1,
    });
    generatedNewPix = true;
  }

  const updated =
    existing.MP_Payment_ID === pix.mpPaymentId
      ? existing
      : await sheetsService.updateAgendamento(existing.ID_OS, {
          MP_Payment_ID: pix.mpPaymentId,
        });

  await sheetsService.setOsPaymentMeta(updated.ID_OS, {
    paymentMode,
    paymentUrl,
    pixCopiaCola: pix.pixCopiaCola,
    qrCodeBase64: pix.qrCodeBase64,
    pixExpiresAt: pix.expiresAt,
    pixAttempt: generatedNewPix ? nextAttempt : meta?.pixAttempt || 1,
    ...(params.skipWhatsApp ? {} : { chargeSentAt: getBelemNow().isoDateTime }),
  });

  let sentWhatsApp = false;
  if (!params.skipWhatsApp) {
    try {
      await notificationService.sendCustomerBookingPaymentChargeWhatsApp({
        record: { ...updated, Valor_Total: chargeAmount },
        paymentUrl,
        pixCopiaCola: pix.pixCopiaCola,
        trigger: params.trigger,
      });
      sentWhatsApp = true;
    } catch (err) {
      console.error('[Orchestrator] Erro ao enviar cobrança Pix da OS pelo WhatsApp da Eco Jato:', err);
    }
  }

  return {
    alreadyPaid: false,
    record: updated,
    pix,
    paymentUrl,
    sentWhatsApp,
  };
}

export async function confirmPaymentAndDispatch(params: {
  idOs?: string;
  mpPaymentId?: string;
}): Promise<PaymentConfirmationDispatchResult> {
  const confirmation = await sheetsService.confirmBookingPayment(params);

  if (confirmation.alreadyConfirmed) {
    return {
      alreadyConfirmed: true,
      wasAlreadyScheduled: confirmation.wasAlreadyScheduled,
      latePaymentOnInactive: confirmation.latePaymentOnInactive,
      record: confirmation.record,
      washer: confirmation.washer,
      commission: confirmation.commission,
    };
  }

  // Se a OS já havia sido agendada sem antecipação (antes_servico / apos_lavagem),
  // Agenda e avisos de reserva já foram enviados no ato do agendamento -> envia só confirmação de pagamento!
  if (confirmation.wasAlreadyScheduled) {
    await settleAndLog(`payment-confirmed-deferred:${confirmation.record.ID_OS}`, [
      notificationService.notifyCustomerPaymentConfirmed({
        record: confirmation.record,
        washer: confirmation.washer,
      }),
      notificationService.notifyWasherBookingPaidWhatsApp({
        washer: confirmation.washer,
        record: confirmation.record,
      }),
    ]);

    return {
      alreadyConfirmed: false,
      wasAlreadyScheduled: true,
      record: confirmation.record,
      washer: confirmation.washer,
      commission: confirmation.commission,
    };
  }

  // Side effects run strictly ONCE thanks to atomic anti-duplicity guard in sheetsService
  let calendarEvent: CalendarEventResult | undefined;
  try {
    calendarEvent = await calendarService.createAppointmentEvent({
      record: confirmation.record,
      washer: confirmation.washer,
      commission: confirmation.commission,
    });
  } catch (err) {
    console.error('[Orchestrator] Erro ao criar evento no Google Agenda:', err);
  }

  await settleAndLog(`payment-confirmed:${confirmation.record.ID_OS}`, [
    notificationService.sendWasherConfirmationEmail({
      record: confirmation.record,
      washer: confirmation.washer,
      commission: confirmation.commission,
    }),
    notificationService.notifyWasherNewBookingWhatsApp({
      record: confirmation.record,
      washer: confirmation.washer,
      commission: confirmation.commission,
    }),
    notificationService.notifyCustomerPaymentConfirmed({
      record: confirmation.record,
      washer: confirmation.washer,
    }),
  ]);

  return {
    alreadyConfirmed: false,
    wasAlreadyScheduled: false,
    record: confirmation.record,
    washer: confirmation.washer,
    commission: confirmation.commission,
    calendarEvent,
  };
}

export class PhotosRequiredError extends Error {
  public readonly code = 'PHOTOS_REQUIRED';
  public readonly photoSummary: OsPhotoSummary;

  constructor(osCode: string, photoSummary: OsPhotoSummary) {
    super(
      `Para concluir a OS ${osCode}, envie pelo menos ${REQUIRED_PHOTOS_PER_STAGE} fotos ANTES e ${REQUIRED_PHOTOS_PER_STAGE} fotos DEPOIS (atual: ${photoSummary.beforeCount}/${REQUIRED_PHOTOS_PER_STAGE} antes, ${photoSummary.afterCount}/${REQUIRED_PHOTOS_PER_STAGE} depois).`
    );
    this.name = 'PhotosRequiredError';
    this.photoSummary = photoSummary;
  }
}

export async function handleWasherOperationalAction(params: {
  osCode: string;
  status: WasherActionStatus;
  requirePhotos?: boolean;
}): Promise<{
  record: AgendamentoRecord;
  washer: LavadorRecord;
  changed: boolean;
  chargeSent?: boolean;
}> {
  const existing = await sheetsService.findAgendamentoByOsCode(params.osCode);
  if (!existing) {
    throw new Error(`OS ${params.osCode} não encontrada.`);
  }

  const washer = await sheetsService.findLavadorByMotoId(existing.Unidade_Moto);
  if (existing.Status_OS === params.status) {
    return { record: existing, washer, changed: false, chargeSent: false };
  }

  const shouldCheckPhotos =
    params.status === 'concluido' && params.requirePhotos !== false;
  if (shouldCheckPhotos) {
    const photoSummary = await sheetsService.getOsPhotoSummary(existing.ID_OS);
    if (!photoSummary.readyToComplete) {
      throw new PhotosRequiredError(existing.ID_OS, photoSummary);
    }
  }

  const updated = await sheetsService.updateAgendamento(existing.ID_OS, {
    Status_OS: params.status,
  });

  let chargeSent = false;
  const meta = await sheetsService.getOsPaymentMeta(updated.ID_OS);
  const paymentMode = sheetsService.inferPaymentMode(updated, meta);
  const isUnpaid =
    updated.Status_Pagamento.toLowerCase() !== 'pago' &&
    updated.Status_Pagamento.toLowerCase() !== 'approved';

  if (params.status === 'em_deslocamento') {
    await notificationService.notifyCustomerWasherEnRoute({
      record: updated,
      washer,
    });
    // Se pagamento for antes do serviço (não pós-pago), dispara Pix oficial automaticamente ao sair a caminho!
    const settings = await sheetsService.getOperationalSettings();
    if (isUnpaid && paymentMode === 'antes_servico' && settings.autoChargeOnEnRoute) {
      try {
        const charge = await generateOrSendBookingCharge({
          osCode: updated.ID_OS,
          trigger: 'en_route',
        });
        chargeSent = charge.sentWhatsApp;
      } catch (err) {
        console.error('[Orchestrator] Falha ao enviar cobrança automática em deslocamento:', err);
      }
    }
  } else if (params.status === 'concluido') {
    await notificationService.notifyCustomerWashCompleted({
      record: updated,
    });
    // Se ainda não estiver pago (ex.: 1ª lavagem pós-paga), dispara cobrança Pix oficial automaticamente!
    if (isUnpaid) {
      try {
        const charge = await generateOrSendBookingCharge({
          osCode: updated.ID_OS,
          trigger: 'post_wash',
        });
        chargeSent = charge.sentWhatsApp;
      } catch (err) {
        console.error('[Orchestrator] Falha ao enviar cobrança pós-lavagem:', err);
      }
    }
  }

  return { record: updated, washer, changed: true, chargeSent };
}

const arrivalCooldownMap = new Map<string, number>();
const ARRIVAL_COOLDOWN_MS = 2 * 60 * 1000;

export async function notifyCustomerWasherArrivedAction(params: {
  osCode: string;
  idMoto: string;
}): Promise<{
  record: AgendamentoRecord;
  washer: LavadorRecord;
  sent: boolean;
  chargeSent: boolean;
}> {
  const existing = await sheetsService.findAgendamentoByOsCode(params.osCode);
  if (!existing) {
    throw new Error(`OS ${params.osCode} não encontrada.`);
  }
  if (existing.Unidade_Moto.toUpperCase() !== params.idMoto.trim().toUpperCase()) {
    throw new Error(`Esta OS pertence a outra unidade móvel.`);
  }
  if (INACTIVE_BOOKING_STATUSES.has(existing.Status_OS.toLowerCase())) {
    throw new Error(`Não é possível avisar chegada em uma OS ${existing.Status_OS}.`);
  }

  const now = Date.now();
  const last = arrivalCooldownMap.get(existing.ID_OS) || 0;
  if (now - last < ARRIVAL_COOLDOWN_MS) {
    const secs = Math.ceil((ARRIVAL_COOLDOWN_MS - (now - last)) / 1000);
    throw new Error(`Aviso de chegada já enviado recentemente. Aguarde ${secs}s para enviar novamente.`);
  }

  const washer = await sheetsService.findLavadorByMotoId(existing.Unidade_Moto);
  await notificationService.notifyCustomerWasherArrived({ record: existing, washer });
  arrivalCooldownMap.set(existing.ID_OS, now);

  let chargeSent = false;
  const meta = await sheetsService.getOsPaymentMeta(existing.ID_OS);
  const paymentMode = sheetsService.inferPaymentMode(existing, meta);
  const isUnpaid =
    existing.Status_Pagamento.toLowerCase() !== 'pago' &&
    existing.Status_Pagamento.toLowerCase() !== 'approved';

  // Se o pagamento for antes de iniciar e ainda estiver pendente, envia/reenvia o Pix oficial na chegada!
  if (isUnpaid && paymentMode === 'antes_servico') {
    try {
      const charge = await generateOrSendBookingCharge({
        osCode: existing.ID_OS,
        trigger: 'arrival',
      });
      chargeSent = charge.sentWhatsApp;
    } catch (err) {
      console.error('[Orchestrator] Falha ao enviar cobrança automática na chegada:', err);
    }
  }

  return { record: existing, washer, sent: true, chargeSent };
}

export interface CreateFieldExtraWithPixResult {
  extraCharge: WasherExtraChargeRecord;
  paymentUrl: string;
  record: AgendamentoRecord;
  sentWhatsApp: boolean;
}

export async function createWasherFieldExtraWithPix(
  params: {
    osCode: string;
    idMoto: string;
    extras: string[];
  },
  referenceDate: Date = new Date()
): Promise<CreateFieldExtraWithPixResult> {
  const record = await sheetsService.findAgendamentoByOsOrPhone(params.osCode);
  if (!record) {
    throw new Error(`OS ${params.osCode} não encontrada.`);
  }
  if (record.Unidade_Moto.toUpperCase() !== params.idMoto.trim().toUpperCase()) {
    throw new Error(`A OS ${record.ID_OS} não pertence à unidade ${params.idMoto}.`);
  }
  if (INACTIVE_BOOKING_STATUSES.has(record.Status_OS.toLowerCase())) {
    throw new Error(`Não é possível gerar cobrança extra para uma OS ${record.Status_OS}.`);
  }

  const resolvedExtras: ExtraService[] = [];
  const seen = new Set<string>();
  for (const raw of params.extras || []) {
    const resolved = resolveExtraService(raw, true);
    if (resolved && !seen.has(resolved.id)) {
      seen.add(resolved.id);
      resolvedExtras.push(resolved);
    }
  }
  if (resolvedExtras.length === 0) {
    throw new Error('Selecione pelo menos um serviço extra válido.');
  }

  const extraId = sheetsService.generateExtraChargeId(referenceDate);
  const valorTotal =
    Math.round(resolvedExtras.reduce((sum, e) => sum + e.price, 0) * 100) / 100;
  const extrasLabel = resolvedExtras.map((e) => e.officialName).join(' + ');

  const pix = await mercadoPagoService.createPixPayment({
    osCode: extraId,
    amount: valorTotal,
    description: `Eco Jato Extra (${record.ID_OS}) - ${extrasLabel}`,
    payerName: record.Cliente_Nome,
  });

  const extraCharge = await sheetsService.createWasherExtraCharge(
    {
      id: extraId,
      osCode: record.ID_OS,
      unidadeMoto: record.Unidade_Moto,
      clienteNome: record.Cliente_Nome,
      clienteWhats: record.Cliente_Whats,
      dataServico: record.Data_Servico,
      extras: resolvedExtras,
      mpPaymentId: pix.mpPaymentId,
      pixCopiaCola: pix.pixCopiaCola,
      qrCodeBase64: pix.qrCodeBase64,
    },
    referenceDate
  );

  const paymentUrl = `${env.baseUrl}/pagar-extra/${encodeURIComponent(extraCharge.id)}`;
  let sentWhatsApp = false;
  // Disparo SEMPRE automático pelo WhatsApp oficial da Eco Jato (o lavador nunca tem contato direto com o cliente)
  try {
    await notificationService.sendCustomerExtraPaymentLinkWhatsApp({
      record,
      extraCharge,
      paymentUrl,
    });
    sentWhatsApp = true;
  } catch (err) {
    console.error('[Orchestrator] Erro ao enviar link de extra no WhatsApp oficial da Eco Jato:', err);
  }

  return {
    extraCharge,
    paymentUrl,
    record,
    sentWhatsApp,
  };
}

export async function confirmExtraPaymentAndDispatch(
  params: { extraId?: string; mpPaymentId?: string },
  referenceDate: Date = new Date()
): Promise<{
  alreadyConfirmed: boolean;
  extraCharge: WasherExtraChargeRecord;
  record: AgendamentoRecord;
  washer: LavadorRecord;
}> {
  const result = await sheetsService.confirmWasherExtraChargePayment(params, referenceDate);
  if (result.alreadyConfirmed) {
    return result;
  }

  await Promise.allSettled([
    notificationService.notifyWasherExtraPaidWhatsApp({
      washer: result.washer,
      record: result.record,
      extraCharge: result.extraCharge,
    }),
    notificationService.notifyCustomerExtraPaidWhatsApp({
      record: result.record,
      extraCharge: result.extraCharge,
    }),
  ]);

  return result;
}
