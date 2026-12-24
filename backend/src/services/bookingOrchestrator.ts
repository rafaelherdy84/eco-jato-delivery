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
  referenceDate: Date = new Date(),
  options?: { skipPixAndSideEffects?: boolean }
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

  if (options?.skipPixAndSideEffects) {
    await sheetsService.setOsPaymentMeta(updatedRecord.ID_OS, {
      paymentMode,
      paymentUrl,
    });
  } else if (paymentMode === 'antecipado') {
    const chargeAmount = await sheetsService.getRemainingOsChargeAmount(record);
    const cachedCandidate = mercadoPagoService.getCachedPix(record.ID_OS) || null;
    if (
      cachedCandidate &&
      (!cachedCandidate.amount || Math.abs(cachedCandidate.amount - chargeAmount) < 0.01)
    ) {
      pix = cachedCandidate;
    }
    const nextAttempt = (meta?.pixAttempt || 0) + 1;

    if (
      !pix &&
      meta?.pixCopiaCola &&
      record.MP_Payment_ID &&
      !isPixExpired(meta.pixExpiresAt) &&
      (!meta.pixAmount || Math.abs(meta.pixAmount - chargeAmount) < 0.01)
    ) {
      pix = {
        mpPaymentId: record.MP_Payment_ID,
        status: 'pending',
        amount: chargeAmount,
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
        !isPixExpired(existingPayment.dateOfExpiration) &&
        (!existingPayment.transactionAmount ||
          Math.abs(existingPayment.transactionAmount - chargeAmount) < 0.01)
      ) {
        pix = {
          mpPaymentId: existingPayment.id,
          status: existingPayment.status,
          amount: existingPayment.transactionAmount || chargeAmount,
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
      pixAmount: chargeAmount,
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
  const cleanOs = String(params.osCode || '').trim().toUpperCase();
  return sheetsService.withLock(`charge:${cleanOs}`, async () => {
    const existing = await sheetsService.findAgendamentoByOsCode(cleanOs);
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

    // 1. Em produção, verifica PRIMEIRO no Mercado Pago se o pagamento existente já foi aprovado ou cancelado
    let liveMpPending: PixPaymentResult | null = null;
    if (existing.MP_Payment_ID && !mercadoPagoService.isDemo()) {
      try {
        const mp = await mercadoPagoService.getPaymentById(existing.MP_Payment_ID);
        if (mp && mp.status === 'approved') {
          if (!mp.transactionAmount || mp.transactionAmount >= chargeAmount - 0.02) {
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
        }
        if (
          mp &&
          mp.status === 'pending' &&
          mp.pixCopiaCola &&
          !isPixExpired(mp.dateOfExpiration) &&
          Math.abs((mp.transactionAmount || chargeAmount) - chargeAmount) < 0.02
        ) {
          liveMpPending = {
            mpPaymentId: mp.id,
            status: mp.status,
            amount: mp.transactionAmount || chargeAmount,
            pixCopiaCola: mp.pixCopiaCola,
            qrCodeBase64: mp.qrCodeBase64 || meta?.qrCodeBase64 || '',
            expiresAt: mp.dateOfExpiration || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
            isDemo: false,
          };
        } else if (mp && mp.status !== 'pending') {
          mercadoPagoService.invalidateCachedPix(existing.ID_OS);
        }
      } catch {
        // Fall through to cached/meta or create fresh Pix
      }
    }

    let pix: PixPaymentResult | undefined = liveMpPending || undefined;

    if (!pix) {
      const cached = mercadoPagoService.getCachedPix(existing.ID_OS);
      if (cached && (!cached.amount || Math.abs(cached.amount - chargeAmount) < 0.01)) {
        pix = cached;
      }
    }

    if (
      !pix &&
      meta?.pixCopiaCola &&
      existing.MP_Payment_ID &&
      !isPixExpired(meta.pixExpiresAt) &&
      (!meta.pixAmount || Math.abs(meta.pixAmount - chargeAmount) < 0.01)
    ) {
      pix = {
        mpPaymentId: existing.MP_Payment_ID,
        status: 'pending',
        amount: chargeAmount,
        pixCopiaCola: meta.pixCopiaCola,
        qrCodeBase64: meta.qrCodeBase64 || '',
        expiresAt: meta.pixExpiresAt || new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        isDemo: mercadoPagoService.isDemo(),
      };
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
      pixAmount: chargeAmount,
      pixAttempt: generatedNewPix ? nextAttempt : meta?.pixAttempt || 1,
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
        // Só registra chargeSentAt após o envio no WhatsApp realmente ter sucesso!
        await sheetsService.setOsPaymentMeta(updated.ID_OS, {
          chargeSentAt: getBelemNow().isoDateTime,
        });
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
  });
}

export async function confirmPaymentAndDispatch(params: {
  idOs?: string;
  mpPaymentId?: string;
}): Promise<PaymentConfirmationDispatchResult> {
  const confirmation = await sheetsService.confirmBookingPayment(params);
  mercadoPagoService.invalidateCachedPix(confirmation.record.ID_OS);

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
  const cleanOs = String(params.osCode || '').trim().toUpperCase();
  return sheetsService.withLock(`op:${cleanOs}`, async () => {
    const existing = await sheetsService.findAgendamentoByOsCode(cleanOs);
    if (!existing) {
      throw new Error(`OS ${params.osCode} não encontrada.`);
    }

    const osLower = existing.Status_OS.toLowerCase();
    const payLower = existing.Status_Pagamento.toLowerCase();
    if (INACTIVE_BOOKING_STATUSES.has(osLower) || INACTIVE_BOOKING_STATUSES.has(payLower)) {
      throw new Error(`Não é possível atualizar a OS ${existing.ID_OS} pois ela está ${existing.Status_OS}.`);
    }
    if (osLower === 'aguardando_pagamento') {
      throw new Error(
        `A OS ${existing.ID_OS} ainda está aguardando pagamento Pix antecipado antes de iniciar o atendimento.`
      );
    }
    if (osLower === 'concluido' && params.status === 'em_deslocamento') {
      throw new Error(`A OS ${existing.ID_OS} já foi concluída e não pode voltar para Em Deslocamento.`);
    }

    const washer = await sheetsService.findLavadorByMotoId(existing.Unidade_Moto);
    if (osLower === params.status) {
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

    if (params.status === 'concluido') {
      await sheetsService.setOsPaymentMeta(updated.ID_OS, {
        completedAt: getBelemNow().isoDateTime,
      });
    }

    let chargeSent = false;
    const meta = await sheetsService.getOsPaymentMeta(updated.ID_OS);
    const paymentMode = sheetsService.inferPaymentMode(updated, meta);
    const isUnpaid =
      updated.Status_Pagamento.toLowerCase() !== 'pago' &&
      updated.Status_Pagamento.toLowerCase() !== 'approved';

    if (params.status === 'em_deslocamento') {
      try {
        await notificationService.notifyCustomerWasherEnRoute({
          record: updated,
          washer,
        });
      } catch (err) {
        console.error('[Orchestrator] Falha ao notificar cliente (A Caminho):', err);
      }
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
      try {
        await notificationService.notifyCustomerWashCompleted({
          record: updated,
        });
      } catch (err) {
        console.error('[Orchestrator] Falha ao notificar cliente (Concluído):', err);
      }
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
  });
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
  const record = await sheetsService.findAgendamentoByOsCode(params.osCode);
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
    attempt: 1,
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
      pixExpiresAt: pix.expiresAt,
      pixAttempt: 1,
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

/**
 * Garante que o Pix de um serviço extra de campo ainda está válido; se expirou (>30 min),
 * consulta status ao vivo no Mercado Pago e gera um novo QR Code automaticamente.
 */
export async function ensureFreshFieldExtraPix(
  extraId: string
): Promise<WasherExtraChargeRecord | null> {
  const cleanId = String(extraId || '').trim().toUpperCase();
  if (!cleanId) return null;

  return sheetsService.withLock(`extra-pix:${cleanId}`, async () => {
    let extra = await sheetsService.getWasherExtraChargeById(cleanId);
    if (!extra) return null;
    if (extra.statusPagamento !== 'aguardando_pagamento') {
      return extra;
    }

    if (extra.mpPaymentId && !mercadoPagoService.isDemo()) {
      try {
        const mp = await mercadoPagoService.getPaymentById(extra.mpPaymentId);
        if (mp && mp.status === 'approved') {
          if (!mp.transactionAmount || mp.transactionAmount >= extra.valorTotal - 0.02) {
            const confirmed = await confirmExtraPaymentAndDispatch({
              extraId: extra.id,
              mpPaymentId: mp.id,
            });
            return confirmed.extraCharge;
          }
        }
        if (mp && mp.status === 'pending' && mp.pixCopiaCola && !isPixExpired(mp.dateOfExpiration)) {
          return extra;
        }
      } catch {
        // ignore transient MP lookup error
      }
    }

    if (extra.pixCopiaCola && extra.pixExpiresAt && !isPixExpired(extra.pixExpiresAt)) {
      return extra;
    }

    // Pix legado sem pixExpiresAt ou expirado -> verifica se criado há <28min antes de regenerar
    if (extra.pixCopiaCola && !extra.pixExpiresAt) {
      const createdMs = sheetsService.parseBelemDateTimeMs(extra.createdAt);
      if (createdMs && Date.now() - createdMs < 28 * 60 * 1000) {
        return extra;
      }
    }

    const nextAttempt = (extra.pixAttempt || 1) + 1;
    const extrasLabel = extra.extras.join(' + ');
    const freshPix = await mercadoPagoService.createPixPayment({
      osCode: extra.id,
      amount: extra.valorTotal,
      description: `Eco Jato Extra (${extra.osCode}) - ${extrasLabel}`,
      payerName: extra.clienteNome,
      attempt: nextAttempt,
      forceNew: true,
    });

    extra = await sheetsService.updateWasherExtraChargePix({
      extraId: extra.id,
      mpPaymentId: freshPix.mpPaymentId,
      pixCopiaCola: freshPix.pixCopiaCola,
      qrCodeBase64: freshPix.qrCodeBase64,
      pixExpiresAt: freshPix.expiresAt,
      pixAttempt: nextAttempt,
    });
    return extra;
  });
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
