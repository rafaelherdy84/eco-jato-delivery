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
  type WasherExtraChargeRecord,
} from './sheetsService.js';
import { mercadoPagoService, type PixPaymentResult } from './mercadopago.js';
import { calendarService, type CalendarEventResult } from './calendarService.js';
import { notificationService } from './notificationService.js';
import type { WasherActionStatus } from '../utils/actionLinks.js';

export interface CreateBookingWithPixResult {
  osCode: string;
  reusedExisting: boolean;
  record: AgendamentoRecord;
  washer: LavadorRecord;
  commission: CommissionCalculation;
  pix: PixPaymentResult;
  resumoFormatado: string;
}

export interface PaymentConfirmationDispatchResult {
  alreadyConfirmed: boolean;
  record: AgendamentoRecord;
  washer: LavadorRecord;
  commission: CommissionCalculation;
  calendarEvent?: CalendarEventResult;
}

export async function createBookingWithPix(
  input: CreateBookingInput,
  referenceDate: Date = new Date()
): Promise<CreateBookingWithPixResult> {
  const { record, preview, reusedExisting } = await sheetsService.createAgendamento(
    input,
    referenceDate
  );

  let pix = mercadoPagoService.getCachedPix(record.ID_OS);

  if (!pix) {
    // If reused OS already has MP_Payment_ID from a previous run, try to fetch it first
    if (reusedExisting && record.MP_Payment_ID) {
      const existingPayment = await mercadoPagoService.getPaymentById(record.MP_Payment_ID);
      if (existingPayment?.pixCopiaCola) {
        pix = {
          mpPaymentId: existingPayment.id,
          status: existingPayment.status,
          pixCopiaCola: existingPayment.pixCopiaCola,
          qrCodeBase64: existingPayment.qrCodeBase64 || '',
          expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
          isDemo: mercadoPagoService.isDemo(),
        };
      }
    }
  }

  if (!pix) {
    const description = `Eco Jato Delivery (${record.ID_OS}) - ${record.Servico}`;
    pix = await mercadoPagoService.createPixPayment({
      osCode: record.ID_OS,
      amount: record.Valor_Total,
      description,
      payerName: record.Cliente_Nome,
    });
  }

  const updatedRecord =
    record.MP_Payment_ID === pix.mpPaymentId
      ? record
      : await sheetsService.updateAgendamento(record.ID_OS, {
          MP_Payment_ID: pix.mpPaymentId,
        });

  const washerFullName = `${preview.washer.Nome} ${preview.washer.Sobrenome}`.trim();
  const extrasText = updatedRecord.Extras_Adicionais
    ? `\n✨ *Extras:* ${updatedRecord.Extras_Adicionais}`
    : '';
  const cupomText = updatedRecord.Cupom_Aplicado
    ? `\n🏷️ *Cupom:* ${updatedRecord.Cupom_Aplicado}`
    : '';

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
    `Vou te mandar o código *Pix Copia e Cola* na próxima mensagem pra ficar bem fácil de copiar! Assim que o pagamento cair, já confirmo automaticamente por aqui. 💚`,
  ].join('\n');

  return {
    osCode: updatedRecord.ID_OS,
    reusedExisting,
    record: updatedRecord,
    washer: preview.washer,
    commission: preview.commission,
    pix,
    resumoFormatado,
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

  await Promise.allSettled([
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
}): Promise<{ record: AgendamentoRecord; washer: LavadorRecord; changed: boolean }> {
  const existing = await sheetsService.findAgendamentoByOsOrPhone(params.osCode);
  if (!existing) {
    throw new Error(`OS ${params.osCode} não encontrada.`);
  }

  const washer = await sheetsService.findLavadorByMotoId(existing.Unidade_Moto);
  if (existing.Status_OS === params.status) {
    return { record: existing, washer, changed: false };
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

  if (params.status === 'em_deslocamento') {
    await notificationService.notifyCustomerWasherEnRoute({
      record: updated,
      washer,
    });
  } else if (params.status === 'concluido') {
    await notificationService.notifyCustomerWashCompleted({
      record: updated,
    });
  }

  return { record: updated, washer, changed: true };
}

const arrivalCooldownMap = new Map<string, number>();
const ARRIVAL_COOLDOWN_MS = 2 * 60 * 1000;

export async function notifyCustomerWasherArrivedAction(params: {
  osCode: string;
  idMoto: string;
}): Promise<{ record: AgendamentoRecord; washer: LavadorRecord; sent: boolean }> {
  const existing = await sheetsService.findAgendamentoByOsOrPhone(params.osCode);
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

  return { record: existing, washer, sent: true };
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
