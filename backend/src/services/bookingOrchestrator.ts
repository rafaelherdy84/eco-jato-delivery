import { formatBRL } from '../config/catalog.js';
import { formatISOToBR } from '../utils/dateNormalizer.js';
import {
  sheetsService,
  type AgendamentoRecord,
  type CommissionCalculation,
  type CreateBookingInput,
  type LavadorRecord,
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

export async function handleWasherOperationalAction(params: {
  osCode: string;
  status: WasherActionStatus;
}): Promise<{ record: AgendamentoRecord; washer: LavadorRecord; changed: boolean }> {
  const existing = await sheetsService.findAgendamentoByOsOrPhone(params.osCode);
  if (!existing) {
    throw new Error(`OS ${params.osCode} não encontrada.`);
  }

  const washer = await sheetsService.findLavadorByMotoId(existing.Unidade_Moto);
  if (existing.Status_OS === params.status) {
    return { record: existing, washer, changed: false };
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
