import { INACTIVE_BOOKING_STATUSES, formatBRL } from '../config/catalog.js';
import { getBelemNow } from '../utils/dateNormalizer.js';
import { buildWasherPortalMagicLink } from '../utils/washerAuth.js';
import {
  PhotosRequiredError,
  generateOrSendBookingCharge,
  handleWasherOperationalAction,
  notifyCustomerWasherArrivedAction,
} from './bookingOrchestrator.js';
import { notificationService } from './notificationService.js';
import {
  REQUIRED_PHOTOS_PER_STAGE,
  sheetsService,
  type AgendamentoRecord,
  type LavadorRecord,
  type OsPhotoStage,
} from './sheetsService.js';

export interface WasherWhatsappInput {
  washer: LavadorRecord;
  text: string;
  hasImage?: boolean;
  rawMessage?: Record<string, unknown>;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  referenceDate?: Date;
}

export interface WasherWhatsappReply {
  action: string;
  bubbles: string[];
}

function normalizeCmd(input: string): string {
  return String(input || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function extractOsCode(text: string): string | null {
  const match = String(text || '').toUpperCase().match(/\bEJ-\d{6}-[A-Z0-9]{4}\b/);
  return match ? match[0] : null;
}

async function resolveActiveOsForWasher(
  idMoto: string,
  text: string,
  preferStatuses: string[],
  todayIso: string,
  allowUpcomingFallback = false,
  onlyUnpaid = false
): Promise<AgendamentoRecord | null> {
  const explicitOs = extractOsCode(text);
  const all = await sheetsService.listAgendamentos();
  const mine = all.filter((b) => {
    if (
      b.Unidade_Moto.toUpperCase() !== idMoto.toUpperCase() ||
      INACTIVE_BOOKING_STATUSES.has(b.Status_OS.toLowerCase()) ||
      INACTIVE_BOOKING_STATUSES.has(b.Status_Pagamento.toLowerCase())
    ) {
      return false;
    }
    if (onlyUnpaid && !explicitOs) {
      const payLower = b.Status_Pagamento.toLowerCase();
      if (payLower === 'pago' || payLower === 'approved') return false;
    }
    return true;
  });

  if (explicitOs) {
    const exact = mine.find((b) => b.ID_OS.toUpperCase() === explicitOs);
    if (!exact) return null;
    if (preferStatuses.length > 0 && !preferStatuses.includes(exact.Status_OS.toLowerCase())) {
      return null;
    }
    return exact;
  }

  // Prefer today's bookings matching preferred statuses strictly
  const todayMine = mine
    .filter((b) => b.Data_Servico === todayIso)
    .sort((a, b) => a.Horario.localeCompare(b.Horario));

  for (const st of preferStatuses) {
    const hitToday = todayMine.find((b) => b.Status_OS.toLowerCase() === st);
    if (hitToday) return hitToday;
  }

  if (!allowUpcomingFallback) {
    return null;
  }

  // Optional fallback to upcoming bookings strictly within preferred statuses (never concluded/inactive!)
  const sortedUpcoming = mine
    .filter((b) => b.Data_Servico > todayIso)
    .sort((a, b) =>
      a.Data_Servico === b.Data_Servico
        ? a.Horario.localeCompare(b.Horario)
        : a.Data_Servico.localeCompare(b.Data_Servico)
    );

  for (const st of preferStatuses) {
    const hitAny = sortedUpcoming.find((b) => b.Status_OS.toLowerCase() === st);
    if (hitAny) return hitAny;
  }

  return null;
}

export async function handleWasherIncomingWhatsApp(
  input: WasherWhatsappInput
): Promise<WasherWhatsappReply> {
  const { washer } = input;
  const ref = input.referenceDate ?? new Date();
  const todayIso = getBelemNow(ref).isoDate;
  const firstName = washer.Nome.trim().split(/\s+/)[0] || washer.ID_Moto;
  const cmd = normalizeCmd(input.text);
  const portalLink = buildWasherPortalMagicLink(washer.ID_Moto);

  // 1. Foto enviada diretamente pelo WhatsApp do lavador (serializada por lavador para lotes de 4 fotos!)
  if (input.hasImage || input.imageBuffer) {
    return sheetsService.withLock(`washer-wa-photo:${washer.ID_Moto.toUpperCase()}`, async () => {
      const targetOs = await resolveActiveOsForWasher(
        washer.ID_Moto,
        input.text,
        ['em_deslocamento', 'confirmado'],
        todayIso,
        true
      );

      if (!targetOs) {
        return {
          action: 'photo_no_os',
          bubbles: [
            `📸 Recebi sua foto, ${firstName}, mas não encontrei nenhuma OS ativa hoje para anexar.\n\nAbra seu painel para escolher a OS certa:\n${portalLink}`,
          ],
        };
      }

      const media =
        input.imageBuffer && input.imageBuffer.length > 0
          ? { buffer: input.imageBuffer, mimeType: input.imageMimeType || 'image/jpeg' }
          : input.rawMessage
            ? await notificationService.downloadWhatsAppMediaBase64(input.rawMessage)
            : null;

      if (!media) {
        return {
          action: 'photo_download_failed',
          bubbles: [
            `📸 Não consegui baixar essa foto pelo WhatsApp agora. Envie direto pelo seu painel (é super rápido!):\n${buildWasherPortalMagicLink(washer.ID_Moto, targetOs.ID_OS)}`,
          ],
        };
      }

      const currentSummary = await sheetsService.getOsPhotoSummary(targetOs.ID_OS);
      let stage: OsPhotoStage;
      if (/\b(depois|after|final|pronto)\b/.test(cmd)) {
        stage = 'after';
      } else if (/\b(antes|before|inicio|comeco)\b/.test(cmd)) {
        stage = 'before';
      } else {
        stage = currentSummary.beforeCount < REQUIRED_PHOTOS_PER_STAGE ? 'before' : 'after';
      }

      const { summary } = await sheetsService.saveOsPhoto({
        osCode: targetOs.ID_OS,
        stage,
        buffer: media.buffer,
        mimeType: media.mimeType,
        uploadedByMoto: washer.ID_Moto,
      });

      const stageLabel = stage === 'before' ? 'ANTES' : 'DEPOIS';
      const nextHint = summary.readyToComplete
        ? `✅ Todas as fotos obrigatórias estão completas! Você já pode responder *concluir* ou finalizar no painel.`
        : summary.beforeCount < REQUIRED_PHOTOS_PER_STAGE
          ? `Faltam *${REQUIRED_PHOTOS_PER_STAGE - summary.beforeCount}* foto(s) ANTES e *${Math.max(0, REQUIRED_PHOTOS_PER_STAGE - summary.afterCount)}* DEPOIS.`
          : `Fotos ANTES completas! Faltam *${REQUIRED_PHOTOS_PER_STAGE - summary.afterCount}* foto(s) DEPOIS.`;

      return {
        action: 'photo_saved',
        bubbles: [
          [
            `📸 *Foto ${stageLabel} registrada na OS ${targetOs.ID_OS}!*`,
            `• Antes: *${summary.beforeCount}/${REQUIRED_PHOTOS_PER_STAGE}*`,
            `• Depois: *${summary.afterCount}/${REQUIRED_PHOTOS_PER_STAGE}*`,
            ``,
            nextHint,
          ].join('\n'),
        ],
      };
    });
  }

  // 2. Comandos operacionais de mudança de status TÊM PRIORIDADE sobre palavras informativas ("hoje", "lavagens")

  // 2.1. Concluir Serviço (exige 4 fotos antes + 4 fotos depois!)
  if (/\b(concluir|finalizar|terminei|concluido|finalizado)\b/.test(cmd)) {
    const targetOs = await resolveActiveOsForWasher(
      washer.ID_Moto,
      input.text,
      ['em_deslocamento', 'confirmado'],
      todayIso,
      true
    );
    if (!targetOs) {
      return {
        action: 'complete_not_found',
        bubbles: [
          `Não encontrei nenhuma OS em andamento para concluir, ${firstName}.\n\nAbra seu painel:\n${portalLink}`,
        ],
      };
    }

    try {
      const res = await handleWasherOperationalAction({
        osCode: targetOs.ID_OS,
        status: 'concluido',
        requirePhotos: true,
      });
      return {
        action: 'completed',
        bubbles: [
          [
            `✅ *Lavagem concluída com sucesso!*`,
            `🧾 OS *${res.record.ID_OS}* — ${res.record.Cliente_Nome} (${res.record.Veiculo})`,
            `O cliente já recebeu a confirmação no WhatsApp! 💚`,
            res.chargeSent
              ? `💳 *Pix oficial enviado automaticamente ao cliente pela Eco Jato!*`
              : ``,
            ``,
            `📲 Ver seu painel e comissões:`,
            portalLink,
          ]
            .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
            .join('\n'),
        ],
      };
    } catch (error) {
      if (error instanceof PhotosRequiredError) {
        return {
          action: 'photos_required',
          bubbles: [
            [
              `📸 *Faltam fotos para concluir a OS ${targetOs.ID_OS}!*`,
              `• Fotos ANTES: *${error.photoSummary.beforeCount}/${REQUIRED_PHOTOS_PER_STAGE}*`,
              `• Fotos DEPOIS: *${error.photoSummary.afterCount}/${REQUIRED_PHOTOS_PER_STAGE}*`,
              ``,
              `Envie as fotos faltantes por aqui (com legenda *antes* ou *depois*) ou direto pelo seu painel:`,
              buildWasherPortalMagicLink(washer.ID_Moto, targetOs.ID_OS),
            ].join('\n'),
          ],
        };
      }
      throw error;
    }
  }

  // 2.2. Sair a Caminho
  if (/\b(a caminho|caminho|sair|deslocamento|indo)\b/.test(cmd)) {
    const targetOs = await resolveActiveOsForWasher(
      washer.ID_Moto,
      input.text,
      ['confirmado'],
      todayIso,
      true
    );
    if (!targetOs) {
      return {
        action: 'en_route_not_found',
        bubbles: [
          `🛵 Não encontrei nenhuma OS confirmada aguardando saída, ${firstName}.\n\nVeja sua agenda completa no painel:\n${portalLink}`,
        ],
      };
    }

    const res = await handleWasherOperationalAction({
      osCode: targetOs.ID_OS,
      status: 'em_deslocamento',
    });
    return {
      action: 'en_route',
      bubbles: [
        [
          `🛵 *Status atualizado para A CAMINHO!*`,
          `🧾 OS *${res.record.ID_OS}* — ${res.record.Cliente_Nome} (${res.record.Horario})`,
          `📍 ${res.record.Endereco}`,
          `✅ O cliente já foi avisado no WhatsApp!`,
          res.chargeSent
            ? `💳 *Cobrança Pix oficial também foi enviada ao cliente pelo WhatsApp da Eco Jato!*`
            : ``,
          ``,
          `📲 Enviar fotos / gerar extra no painel:`,
          buildWasherPortalMagicLink(washer.ID_Moto, res.record.ID_OS),
        ]
          .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
          .join('\n'),
      ],
    };
  }

  // 2.3. Cheguei no local / Portaria
  if (/\b(cheguei|no local|portaria|estou aqui)\b/.test(cmd)) {
    const targetOs = await resolveActiveOsForWasher(
      washer.ID_Moto,
      input.text,
      ['em_deslocamento', 'confirmado'],
      todayIso,
      true
    );
    if (!targetOs) {
      return {
        action: 'arrived_not_found',
        bubbles: [
          `🔔 Não encontrei nenhuma OS ativa hoje para avisar chegada, ${firstName}.\n\nAbra seu painel:\n${portalLink}`,
        ],
      };
    }

    try {
      const res = await notifyCustomerWasherArrivedAction({
        osCode: targetOs.ID_OS,
        idMoto: washer.ID_Moto,
      });
      return {
        action: 'arrived',
        bubbles: [
          [
            `🔔 *Aviso de chegada enviado pelo WhatsApp oficial da Eco Jato!*`,
            `🧾 OS *${res.record.ID_OS}* — ${res.record.Cliente_Nome}`,
            `📍 ${res.record.Endereco}`,
            res.chargeSent
              ? `💳 *Cobrança Pix oficial também foi enviada ao cliente pelo WhatsApp da Eco Jato!*`
              : ``,
            ``,
            `📲 Enviar fotos / gerar extra oficial no painel:`,
            buildWasherPortalMagicLink(washer.ID_Moto, res.record.ID_OS),
          ]
            .filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''))
            .join('\n'),
        ],
      };
    } catch (error) {
      return {
        action: 'arrived_cooldown',
        bubbles: [error instanceof Error ? error.message : 'Aguarde um momento para avisar novamente.'],
      };
    }
  }

  // 2.4. Cobrar / Enviar Pix oficial da OS pela Eco Jato (prioriza OS em aberto / não pagas!)
  if (/\b(cobrar|cobranca|enviar pix|mandar pix)\b/.test(cmd)) {
    const targetOs = await resolveActiveOsForWasher(
      washer.ID_Moto,
      input.text,
      ['em_deslocamento', 'confirmado', 'concluido'],
      todayIso,
      true,
      true
    );
    if (!targetOs) {
      return {
        action: 'charge_not_found',
        bubbles: [
          `💳 Não encontrei nenhuma OS com pagamento pendente para cobrar agora, ${firstName}.\n\nAbra seu painel:\n${portalLink}`,
        ],
      };
    }
    const charge = await generateOrSendBookingCharge({
      osCode: targetOs.ID_OS,
      trigger: 'manual',
      idMoto: washer.ID_Moto,
    });
    const chargeVal = await sheetsService.getRemainingOsChargeAmount(targetOs);
    if (charge.alreadyPaid) {
      return {
        action: 'already_paid',
        bubbles: [`✅ A OS *${targetOs.ID_OS}* (${targetOs.Cliente_Nome}) já está *PAGA* via Pix!`],
      };
    }
    if (!charge.sentWhatsApp) {
      return {
        action: 'charge_send_failed',
        bubbles: [
          `⚠️ Gerei o Pix oficial da OS *${targetOs.ID_OS}* (${formatBRL(chargeVal)}), mas houve uma falha ao entregar no WhatsApp do cliente. Tente novamente em instantes ou avise a central.`,
        ],
      };
    }
    return {
      action: 'charge_sent',
      bubbles: [
        `💳 *Cobrança Pix oficial enviada pelo WhatsApp da Eco Jato* para o cliente da OS *${targetOs.ID_OS}* (${formatBRL(chargeVal)})!\n\nAssim que o cliente pagar, aviso você aqui na hora! 📲`,
      ],
    };
  }

  // 3. Comando informativo: Agenda / Hoje / Rota
  if (/\b(agenda|hoje|rota|agendamentos|servicos|lavagens)\b/.test(cmd)) {
    const allBookings = await sheetsService.listAgendamentos();
    const todayBookings = allBookings.filter(
      (b) =>
        b.Unidade_Moto.toUpperCase() === washer.ID_Moto.toUpperCase() &&
        b.Data_Servico === todayIso &&
        !INACTIVE_BOOKING_STATUSES.has(b.Status_OS.toLowerCase()) &&
        !INACTIVE_BOOKING_STATUSES.has(b.Status_Pagamento.toLowerCase()) &&
        b.Status_OS.toLowerCase() !== 'aguardando_pagamento'
    );
    const msg = notificationService.buildWasherDailyScheduleText({
      washer,
      dateIso: todayIso,
      bookings: todayBookings,
    });
    return { action: 'agenda', bubbles: [msg] };
  }

  // 4. Comando informativo: Comissões / Ciclo / Meta / Ganhos
  if (/\b(comissao|comissoes|ciclo|extrato|meta|ganhos|fechamento|saldo|mes)\b/.test(cmd)) {
    const report = await sheetsService.getWasherCycleReport(washer.ID_Moto, undefined, ref);
    const metaText = report.isWithinFixedSalaryGoal
      ? `${report.confirmedWashesCount}/${report.goalLimit} lavagens (faltam ${report.goalLimit - report.confirmedWashesCount} para liberar comissão por lavagem)`
      : `${report.confirmedWashesCount}/${report.goalLimit} lavagens — Meta batida! 🎉`;

    const msg = [
      `💰 *Resumo do Ciclo ${report.cycle.cycleKey} — ${firstName}*`,
      `📅 *Período:* ${report.cycle.label}`,
      `🔒 *Fecha no último dia útil:* ${report.cycle.closingDateBR}`,
      ``,
      `🛵 *Meta 50 Lavagens:* ${metaText}`,
      `✅ *Concluídas no ciclo:* ${report.completedWashesCount}`,
      `💵 *Comissão Lavagens (51ª+):* ${formatBRL(report.washBaseCommissionTotal)}`,
      `✨ *Comissão Extras em Campo (${report.fieldExtrasPaidCount} pagos):* ${formatBRL(report.fieldExtrasCommissionTotal)}`,
      `🏆 *Total de Comissões a Receber:* *${formatBRL(report.totalCommissionToReceive)}*`,
      ``,
      `📲 *Ver extrato detalhado no painel:*`,
      portalLink,
    ].join('\n');

    return { action: 'cycle_report', bubbles: [msg] };
  }

  // 5. Menu padrão / Painel / Extras / Fotos
  const menu = [
    `👋 *Olá, ${firstName}!* (${washer.ID_Moto} — Canal do Lavador Eco Jato)`,
    ``,
    `Escolha o que precisa agora ou abra seu painel:`,
    `• Digite *agenda* — ver lavagens de hoje e mapas`,
    `• Digite *comissao* — ver ciclo mensal (fecha no último dia útil) e ganhos`,
    `• Digite *a caminho* — avisar o cliente pela Eco Jato que você saiu`,
    `• Digite *cheguei* — avisar o cliente pela Eco Jato que chegou no local`,
    `• Digite *cobrar* — enviar/reenviar Pix oficial da OS pela Eco Jato`,
    `• Digite *concluir* — finalizar OS (após 4 fotos antes + 4 depois)`,
    `• Envie fotos com legenda *antes* ou *depois* — ou suba pelo painel`,
    ``,
    `📲 *Painel do Lavador (fotos, agenda, extras Pix e comissões):*`,
    portalLink,
  ].join('\n');

  return {
    action: 'menu',
    bubbles: [menu],
  };
}
