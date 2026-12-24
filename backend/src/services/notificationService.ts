import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { formatBRL } from '../config/catalog.js';
import { formatISOToBR, normalizePhoneBR } from '../utils/dateNormalizer.js';
import { buildWasherActionLinks } from '../utils/actionLinks.js';
import { buildCustomerMagicLink } from '../utils/customerAuth.js';
import { buildWasherPortalMagicLink } from '../utils/washerAuth.js';
import {
  REQUIRED_PHOTOS_PER_STAGE,
  type AgendamentoRecord,
  type CommissionCalculation,
  type LavadorRecord,
  type PaymentMode,
  type WasherExtraChargeRecord,
} from './sheetsService.js';

export interface OutboundMessageLog {
  channel: 'whatsapp' | 'email';
  to: string;
  subject?: string;
  body: string;
  sentAt: string;
  provider: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const MAX_OUTBOX_LOG_ENTRIES = 300;

function escapeHtmlEmail(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function redactSensitiveTextForLog(body: string): string {
  // Oculta códigos OTP de 4 dígitos nos logs do painel admin
  return body.replace(/👉 \*(\d{4})\*/g, '👉 ****');
}

export class NotificationService {
  private readonly outboxLog: OutboundMessageLog[] = [];
  private mailer: nodemailer.Transporter | null = null;

  private recordOutbox(entry: OutboundMessageLog): void {
    this.outboxLog.push({
      ...entry,
      body: redactSensitiveTextForLog(entry.body),
    });
    if (this.outboxLog.length > MAX_OUTBOX_LOG_ENTRIES) {
      this.outboxLog.splice(0, this.outboxLog.length - MAX_OUTBOX_LOG_ENTRIES);
    }
  }

  public getOutboxLog(): OutboundMessageLog[] {
    return [...this.outboxLog];
  }

  private getMailer(): nodemailer.Transporter | null {
    if (this.mailer) return this.mailer;
    if (!env.email.host || !env.email.user || !env.email.pass) {
      return null;
    }

    this.mailer = nodemailer.createTransport({
      host: env.email.host,
      port: env.email.port,
      secure: env.email.secure,
      auth: {
        user: env.email.user,
        pass: env.email.pass,
      },
    });
    return this.mailer;
  }

  // ===========================================================================
  // WhatsApp Outbound (Evolution API / Z-API / Mock)
  // ===========================================================================

  /**
   * Sends WhatsApp chat presence ("composing" = digitando... / "paused") on Evolution API.
   * Best-effort: never throws so it cannot block or break message delivery.
   */
  public async sendWhatsAppPresence(
    phoneRaw: string,
    presence: 'composing' | 'paused' = 'composing',
    delayMs = 3500
  ): Promise<void> {
    if (env.demoMode || env.whatsapp.provider !== 'evolution') return;
    if (!env.whatsapp.evolutionUrl || !env.whatsapp.evolutionApiKey) return;

    const phone = normalizePhoneBR(phoneRaw);
    if (!phone) return;

    try {
      const url = `${env.whatsapp.evolutionUrl}/chat/sendPresence/${encodeURIComponent(
        env.whatsapp.evolutionInstance
      )}`;
      await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: env.whatsapp.evolutionApiKey,
        },
        body: JSON.stringify({
          number: phone,
          delay: Math.max(100, Math.min(12000, Math.round(delayMs))),
          presence,
        }),
      });
    } catch (error) {
      console.warn('[WhatsApp] Falha não-crítica ao enviar presença (digitando):', error);
    }
  }

  public computeHumanTypingDelayMs(text: string, isFirstBubble = false): number {
    const len = text.trim().length;
    if (isFirstBubble) {
      return Math.min(1500, Math.max(700, Math.round(len * 10)));
    }
    return Math.min(3000, Math.max(1200, Math.round(len * 18)));
  }

  public async sendWhatsAppText(
    phoneRaw: string,
    text: string,
    options?: { typingDelayMs?: number }
  ): Promise<void> {
    const phone = normalizePhoneBR(phoneRaw);
    const message = text.trim();
    if (!phone || !message) return;

    this.recordOutbox({
      channel: 'whatsapp',
      to: phone,
      body: message,
      sentAt: new Date().toISOString(),
      provider: env.demoMode ? 'mock' : env.whatsapp.provider,
    });

    if (env.demoMode || env.whatsapp.provider === 'mock') {
      console.log(`[WhatsApp][MOCK -> ${phone}]\n${message}\n`);
      return;
    }

    if (env.whatsapp.provider === 'evolution') {
      if (!env.whatsapp.evolutionUrl || !env.whatsapp.evolutionApiKey) {
        console.warn('[WhatsApp] Evolution API não configurada; mensagem registrada apenas em log.');
        return;
      }

      const typingDelay =
        options?.typingDelayMs !== undefined
          ? Math.max(200, Math.min(5000, Math.round(options.typingDelayMs)))
          : this.computeHumanTypingDelayMs(message, true);

      const url = `${env.whatsapp.evolutionUrl}/message/sendText/${encodeURIComponent(
        env.whatsapp.evolutionInstance
      )}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: env.whatsapp.evolutionApiKey,
        },
        body: JSON.stringify({
          number: phone,
          text: message,
          delay: typingDelay,
        }),
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Evolution API erro (${res.status}): ${errBody}`);
      }
      return;
    }

    if (env.whatsapp.provider === 'zapi') {
      if (!env.whatsapp.zapiInstanceId || !env.whatsapp.zapiToken) {
        console.warn('[WhatsApp] Z-API não configurada; mensagem registrada apenas em log.');
        return;
      }

      const url = `https://api.z-api.io/instances/${encodeURIComponent(
        env.whatsapp.zapiInstanceId
      )}/token/${encodeURIComponent(env.whatsapp.zapiToken)}/send-text`;

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (env.whatsapp.zapiClientToken) {
        headers['Client-Token'] = env.whatsapp.zapiClientToken;
      }

      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          phone,
          message,
          delayTyping: Math.max(1, Math.min(5, Math.round((options?.typingDelayMs || 1500) / 1000))),
        }),
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`Z-API erro (${res.status}): ${errBody}`);
      }
    }
  }

  public async sendWhatsAppBubbles(
    phoneRaw: string,
    bubbles: string[],
    pauseBetweenBubblesMs = 350
  ): Promise<void> {
    const cleanBubbles = bubbles.map((b) => b.trim()).filter(Boolean);
    for (let i = 0; i < cleanBubbles.length; i++) {
      const typingDelayMs = this.computeHumanTypingDelayMs(cleanBubbles[i], i === 0);
      await this.sendWhatsAppText(phoneRaw, cleanBubbles[i], { typingDelayMs });
      if (i < cleanBubbles.length - 1 && !env.demoMode && pauseBetweenBubblesMs > 0) {
        await sleep(pauseBetweenBubblesMs);
      }
    }
  }

  // ===========================================================================
  // Notificações Operacionais para Cliente (WhatsApp)
  // ===========================================================================

  public async notifyCustomerBookingScheduledDeferred(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
    paymentMode: PaymentMode;
  }): Promise<void> {
    const { record, washer, paymentMode } = params;
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const extrasLine = record.Extras_Adicionais
      ? `\n✨ *Extras:* ${record.Extras_Adicionais}`
      : '';
    const paymentNote =
      paymentMode === 'apos_lavagem'
        ? `✨ *1ª Lavagem com Pagamento Posterior:* você *não paga nada agora* — enviaremos o Pix oficial da Eco Jato aqui neste WhatsApp *somente após concluirmos a lavagem*!`
        : `💳 *Pagamento:* você *não precisa pagar agora*! Enviaremos o Pix oficial da Eco Jato aqui neste WhatsApp pouco antes de iniciar o atendimento.`;

    const message = [
      `✅ *Agendamento confirmado, ${record.Cliente_Nome}!*`,
      ``,
      `Seu horário na *Eco Jato Delivery* já está reservado:`,
      `🧾 *OS:* ${record.ID_OS}`,
      `📅 *Data:* ${formatISOToBR(record.Data_Servico)} às *${record.Horario}*`,
      `🚗 *Veículo:* ${record.Veiculo} (${record.Placa})`,
      `🧼 *Serviço:* ${record.Servico}${extrasLine}`,
      `📍 *Local:* ${record.Endereco}`,
      `💰 *Valor:* ${formatBRL(record.Valor_Total)}`,
      ``,
      `🛵 *Lavador designado:* ${washerName} — ${washer.Moto_Modelo} ${washer.Cor} (${washer.Placa})`,
      ``,
      paymentNote,
      ``,
      `💧 Só lembrando de deixar *1 ponto de água (torneira)* e *1 tomada 110V* acessíveis no horário marcado. Avisaremos aqui assim que ele sair a caminho!`,
    ].join('\n');

    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async sendCustomerBookingPaymentChargeWhatsApp(params: {
    record: AgendamentoRecord;
    paymentUrl: string;
    pixCopiaCola: string;
    trigger: 'en_route' | 'arrival' | 'post_wash' | 'manual';
  }): Promise<void> {
    const { record, paymentUrl, pixCopiaCola, trigger } = params;
    const firstName = record.Cliente_Nome.trim().split(/\s+/)[0] || 'cliente';

    const titleMap = {
      en_route: `🛵 *Cobrança Pix Oficial — Nosso lavador saiu a caminho!*`,
      arrival: `🔔 *Cobrança Pix Oficial — Lavador no local para iniciar!*`,
      post_wash: `✨ *Lavagem concluída! Segue o Pix oficial da Eco Jato Delivery*`,
      manual: `💳 *Cobrança Pix Oficial — Eco Jato Delivery*`,
    };
    const bodyMap = {
      en_route: `Nosso lavador já saiu para atender seu *${record.Veiculo}* (OS *${record.ID_OS}*). Para agilizar o início assim que ele chegar, segue o Pix oficial da Eco Jato:`,
      arrival: `Nossa unidade móvel chegou para lavar seu *${record.Veiculo}* (OS *${record.ID_OS}*). Antes de iniciarmos, finalize pelo Pix oficial da Eco Jato:`,
      post_wash: `Finalizamos a lavagem do seu *${record.Veiculo}* (OS *${record.ID_OS}*)! Conforme sua condição especial de 1ª lavagem, segue o Pix oficial da Eco Jato para finalizar o pagamento:`,
      manual: `Segue o link e código Pix oficial da Eco Jato Delivery referente à OS *${record.ID_OS}* (${record.Veiculo}):`,
    };

    const bubble1 = [
      titleMap[trigger],
      ``,
      `Olá, ${firstName}! ${bodyMap[trigger]}`,
      ``,
      `🧼 *Serviço:* ${record.Servico}${record.Extras_Adicionais ? `\n✨ *Extras:* ${record.Extras_Adicionais}` : ''}`,
      `💰 *Total via Pix:* ${formatBRL(record.Valor_Total)}`,
      ``,
      `🔗 *Pague pelo QR Code / Link oficial:*`,
      paymentUrl,
      ``,
      `Ou copie o código *Pix Copia e Cola* na próxima mensagem. Assim que cair, confirmamos automaticamente aqui! 💚`,
      ``,
      `🔒 _Para sua segurança e garantia Eco Jato, todos os pagamentos são realizados exclusivamente pelos canais oficiais da Eco Jato Delivery._`,
    ].join('\n');

    await this.sendWhatsAppBubbles(record.Cliente_Whats, [bubble1, pixCopiaCola]);
  }

  public async notifyWasherBookingPaidWhatsApp(params: {
    washer: LavadorRecord;
    record: AgendamentoRecord;
  }): Promise<void> {
    const { washer, record } = params;
    if (!washer.Telefone) return;
    const firstName = washer.Nome.trim().split(/\s+/)[0] || washer.ID_Moto;
    const portalLink = buildWasherPortalMagicLink(washer.ID_Moto, record.ID_OS);

    const message = [
      `✅ *Pagamento Pix da OS confirmado, ${firstName}!*`,
      ``,
      `🧾 *OS:* ${record.ID_OS} — ${record.Cliente_Nome} (${record.Veiculo})`,
      `💰 *Valor pago:* ${formatBRL(record.Valor_Total)}`,
      `🟢 Pagamento oficial Eco Jato liberado! Pode seguir com o atendimento tranquilo.`,
      ``,
      `📲 *Abrir Painel do Lavador:*`,
      portalLink,
    ].join('\n');

    await this.sendWhatsAppText(washer.Telefone, message);
  }

  public async notifyCustomerPaymentConfirmed(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
  }): Promise<void> {
    const { record, washer } = params;
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const extrasLine = record.Extras_Adicionais
      ? `\n✨ *Extras:* ${record.Extras_Adicionais}`
      : '';

    const message = [
      `✅ *Pagamento Pix confirmado, ${record.Cliente_Nome}!*`,
      ``,
      `Seu agendamento na *Eco Jato Delivery* está garantido:`,
      `🧾 *OS:* ${record.ID_OS}`,
      `📅 *Data:* ${formatISOToBR(record.Data_Servico)} às *${record.Horario}*`,
      `🚗 *Veículo:* ${record.Veiculo} (${record.Placa})`,
      `🧼 *Serviço:* ${record.Servico}${extrasLine}`,
      `📍 *Local:* ${record.Endereco}`,
      `💰 *Valor Pago:* ${formatBRL(record.Valor_Total)}`,
      ``,
      `🛵 *Lavador designado:* ${washerName} — ${washer.Moto_Modelo} ${washer.Cor} (${washer.Placa})`,
      ``,
      `💧 Só lembrando de deixar *1 ponto de água (torneira)* e *1 tomada 110V* acessíveis no horário marcado. Avisaremos aqui assim que ele sair a caminho!`,
    ].join('\n');

    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async notifyCustomerWasherEnRoute(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
  }): Promise<void> {
    const { record, washer } = params;
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const message = [
      `🛵 *${washerName} já está a caminho!*`,
      ``,
      `Nossa unidade móvel (${washer.Moto_Modelo} ${washer.Cor}, placa ${washer.Placa}) saiu para atender a OS *${record.ID_OS}* no endereço:`,
      `📍 ${record.Endereco}`,
      ``,
      `Se puder já liberar o acesso na portaria/garagem e o ponto de água + tomada 110V, agiliza ainda mais! 😊`,
    ].join('\n');

    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async notifyCustomerWasherArrived(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
  }): Promise<void> {
    const { record, washer } = params;
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const message = [
      `🔔 *${washerName} chegou ao seu endereço!*`,
      ``,
      `Nossa unidade móvel (${washer.Moto_Modelo} ${washer.Cor}, placa ${washer.Placa}) já está no local para a OS *${record.ID_OS}*:`,
      `📍 ${record.Endereco}`,
      ``,
      `Por favor, libere o acesso na portaria/garagem. Qualquer recado para a equipe, responda diretamente por este WhatsApp oficial da *Eco Jato Delivery*! 💚`,
    ].join('\n');

    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async notifyCustomerWashCompleted(params: {
    record: AgendamentoRecord;
  }): Promise<void> {
    const { record } = params;
    const magicLink = buildCustomerMagicLink(record.Cliente_Whats);
    const message = [
      `✨ *Lavagem concluída com sucesso!*`,
      ``,
      `A OS *${record.ID_OS}* do seu *${record.Veiculo}* foi finalizada pela equipe da *Eco Jato Delivery*.`,
      `Esperamos que tenha ficado brilhando! 💚 Se precisar de qualquer ajuste ou quiser agendar a próxima, é só chamar por aqui.`,
      ``,
      `⚡ *Agendamento rápido (dados já preenchidos):*`,
      magicLink,
    ].join('\n');

    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async sendCustomerOtpWhatsApp(params: {
    phone: string;
    name: string;
    code: string;
    expiresInMinutes: number;
  }): Promise<void> {
    const firstName = params.name.trim().split(/\s+/)[0] || 'cliente';
    const message = [
      `🔐 *Código de acesso rápido — Eco Jato Delivery*`,
      ``,
      `Olá, ${firstName}! Use este código no site para preencher seus dados automaticamente:`,
      ``,
      `👉 *${params.code}*`,
      ``,
      `Válido por ${params.expiresInMinutes} minutos. Se você não solicitou, pode ignorar esta mensagem.`,
    ].join('\n');

    await this.sendWhatsAppText(params.phone, message);
  }

  public async downloadWhatsAppMediaBase64(
    rawMessage: Record<string, unknown>,
    fallbackMimeType?: string
  ): Promise<{ buffer: Buffer; mimeType: string } | null> {
    if (env.demoMode || env.whatsapp.provider !== 'evolution') return null;
    if (!env.whatsapp.evolutionUrl || !env.whatsapp.evolutionApiKey) return null;

    try {
      const url = `${env.whatsapp.evolutionUrl}/chat/getBase64FromMediaMessage/${encodeURIComponent(
        env.whatsapp.evolutionInstance
      )}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: env.whatsapp.evolutionApiKey,
        },
        body: JSON.stringify({
          message: rawMessage,
          convertToMp4: false,
        }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { base64?: string; mimetype?: string };
      if (!data.base64) return null;
      const cleanB64 = data.base64.replace(/^data:[^;]+;base64,/, '');
      const buffer = Buffer.from(cleanB64, 'base64');
      if (buffer.length === 0 || buffer.length > 6 * 1024 * 1024) return null;

      // Infere MIME real da mensagem recebida (evita enviar áudio OGG como image/jpeg pro Gemini!)
      let rawInner: Record<string, any> = (rawMessage?.message as Record<string, any>) || {};
      for (let i = 0; i < 4; i++) {
        if (rawInner?.ephemeralMessage?.message) rawInner = rawInner.ephemeralMessage.message;
        else if (rawInner?.viewOnceMessage?.message) rawInner = rawInner.viewOnceMessage.message;
        else if (rawInner?.viewOnceMessageV2?.message) rawInner = rawInner.viewOnceMessageV2.message;
        else break;
      }
      const inferredMime =
        data.mimetype ||
        rawInner?.audioMessage?.mimetype ||
        rawInner?.imageMessage?.mimetype ||
        fallbackMimeType ||
        (rawInner?.audioMessage ? 'audio/ogg' : 'image/jpeg');

      return {
        buffer,
        mimeType: String(inferredMime).split(';')[0].trim() || 'image/jpeg',
      };
    } catch (error) {
      console.warn('[WhatsApp] Falha ao baixar mídia recebida:', error);
      return null;
    }
  }

  // ===========================================================================
  // Notificações Operacionais para o Lavador (WhatsApp) + Extras em Campo
  // ===========================================================================

  private buildGoogleMapsLink(address: string): string {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
  }

  public async notifyWasherNewBookingWhatsApp(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
    commission: CommissionCalculation;
  }): Promise<void> {
    const { record, washer, commission } = params;
    if (!washer.Telefone) return;

    const firstName = washer.Nome.trim().split(/\s+/)[0] || washer.ID_Moto;
    const extrasLine = record.Extras_Adicionais
      ? `\n✨ *Extras:* ${record.Extras_Adicionais}`
      : '';
    const portalLink = buildWasherPortalMagicLink(washer.ID_Moto, record.ID_OS);
    const mapsLink = this.buildGoogleMapsLink(record.Endereco);

    const payLower = (record.Status_Pagamento || '').toLowerCase();
    const paymentStatusLine =
      payLower === 'pago' || payLower === 'approved'
        ? `✅ *Pagamento:* Pago via Pix (${formatBRL(record.Valor_Total)})`
        : payLower === 'pos_pago_pendente'
          ? `✨ *Pagamento:* Pós-pago 1ª lavagem (${formatBRL(record.Valor_Total)} — cobrança automática ao concluir)`
          : `💳 *Pagamento:* Pix oficial antes de iniciar (${formatBRL(record.Valor_Total)} — enviado pela Eco Jato ao sair/chegar)`;

    const message = [
      `🛵 *Novo agendamento confirmado, ${firstName}!*`,
      ``,
      `🧾 *OS:* ${record.ID_OS}`,
      `📅 *Data:* ${formatISOToBR(record.Data_Servico)} às *${record.Horario}*`,
      `👤 *Cliente:* ${record.Cliente_Nome}`,
      `🚗 *Veículo:* ${record.Veiculo} — Placa *${record.Placa}*`,
      `🧼 *Serviço:* ${record.Servico}${extrasLine}`,
      `📍 *Endereço:* ${record.Endereco}`,
      `🗺️ *Mapa:* ${mapsLink}`,
      paymentStatusLine,
      `📊 *Meta/Comissão:* ${commission.operationalLabel}`,
      ``,
      `📸 *Obrigatório:* registre *${REQUIRED_PHOTOS_PER_STAGE} fotos ANTES* e *${REQUIRED_PHOTOS_PER_STAGE} fotos DEPOIS* pelo seu painel para concluir o serviço.`,
      ``,
      `📲 *Abrir Painel do Lavador:*`,
      portalLink,
    ].join('\n');

    await this.sendWhatsAppText(washer.Telefone, message);
  }

  public buildWasherDailyScheduleText(params: {
    washer: LavadorRecord;
    dateIso: string;
    bookings: AgendamentoRecord[];
  }): string {
    const { washer, dateIso, bookings } = params;
    const firstName = washer.Nome.trim().split(/\s+/)[0] || washer.ID_Moto;
    const dateBR = formatISOToBR(dateIso);
    const portalLink = buildWasherPortalMagicLink(washer.ID_Moto);

    if (bookings.length === 0) {
      return [
        `☀️ *Bom dia, ${firstName}! Agenda de hoje (${dateBR})*`,
        ``,
        `Por enquanto você não tem lavagens agendadas para hoje na unidade *${washer.ID_Moto}*.`,
        `Assim que entrar um novo agendamento confirmado, aviso você na hora por aqui! 🛵`,
        ``,
        `📲 *Seu Painel (agenda e comissões do ciclo):*`,
        portalLink,
      ].join('\n');
    }

    const sorted = [...bookings].sort((a, b) => a.Horario.localeCompare(b.Horario));
    const lines = sorted.map((b, idx) => {
      const extras = b.Extras_Adicionais ? `\n   ✨ Extras: ${b.Extras_Adicionais}` : '';
      const statusBadge =
        b.Status_OS === 'concluido'
          ? '✅ Concluído'
          : b.Status_OS === 'em_deslocamento'
            ? '🛵 A Caminho'
            : b.Status_OS === 'aguardando_pagamento'
              ? '⏳ Aguardando Pix'
              : '🟢 Confirmado';
      const payTag =
        b.Status_Pagamento === 'pago'
          ? '✅ Pix pago'
          : b.Status_Pagamento === 'pos_pago_pendente'
            ? '✨ Pós-pago ao concluir'
            : '💳 Pix antes de iniciar';
      return [
        `*${idx + 1}) ${b.Horario} — ${b.ID_OS}* (${statusBadge} • ${payTag})`,
        `   👤 ${b.Cliente_Nome}`,
        `   🚗 ${b.Veiculo} (${b.Placa})`,
        `   🧼 ${b.Servico}${extras}`,
        `   📍 ${b.Endereco}`,
        `   🗺️ ${this.buildGoogleMapsLink(b.Endereco)}`,
      ].join('\n');
    });

    return [
      `☀️ *Bom dia, ${firstName}! Sua rota de hoje (${dateBR})*`,
      `Você tem *${sorted.length} agendamento(s)* na unidade *${washer.ID_Moto}*:`,
      ``,
      ...lines,
      ``,
      `📸 Lembre-se de registrar *${REQUIRED_PHOTOS_PER_STAGE} fotos ANTES* e *${REQUIRED_PHOTOS_PER_STAGE} fotos DEPOIS* no painel para concluir cada lavagem e de oferecer extras para turbinar sua comissão!`,
      ``,
      `📲 *Abrir Painel do Lavador:*`,
      portalLink,
    ].join('\n');
  }

  public async notifyWasherDailyScheduleWhatsApp(params: {
    washer: LavadorRecord;
    dateIso: string;
    bookings: AgendamentoRecord[];
  }): Promise<void> {
    if (!params.washer.Telefone) return;
    const message = this.buildWasherDailyScheduleText(params);
    await this.sendWhatsAppText(params.washer.Telefone, message);
  }

  public async sendWasherOtpWhatsApp(params: {
    washer: LavadorRecord;
    code: string;
    expiresInMinutes: number;
  }): Promise<void> {
    if (!params.washer.Telefone) return;
    const firstName = params.washer.Nome.trim().split(/\s+/)[0] || params.washer.ID_Moto;
    const message = [
      `🔐 *Código de acesso — Painel do Lavador Eco Jato*`,
      ``,
      `Olá, ${firstName}! Digite este código para entrar no seu painel:`,
      ``,
      `👉 *${params.code}*`,
      ``,
      `Válido por ${params.expiresInMinutes} minutos.`,
    ].join('\n');
    await this.sendWhatsAppText(params.washer.Telefone, message);
  }

  public async sendCustomerExtraPaymentLinkWhatsApp(params: {
    record: AgendamentoRecord;
    extraCharge: WasherExtraChargeRecord;
    paymentUrl: string;
  }): Promise<void> {
    const { record, extraCharge, paymentUrl } = params;
    const firstName = record.Cliente_Nome.trim().split(/\s+/)[0] || 'cliente';
    const extrasList = extraCharge.extras.map((e) => `• ${e}`).join('\n');

    const bubble1 = [
      `✨ *Serviço Extra Adicionado — Eco Jato Delivery*`,
      ``,
      `Olá, ${firstName}! Conforme combinado no atendimento do seu *${record.Veiculo}* (OS *${record.ID_OS}*), geramos o pagamento oficial da *Eco Jato Delivery* para:`,
      extrasList,
      ``,
      `💰 *Total do Extra:* ${formatBRL(extraCharge.valorTotal)}`,
      ``,
      `🔗 *Pague pelo QR Code / Link oficial:*`,
      paymentUrl,
      ``,
      `Ou copie o código *Pix Copia e Cola* na próxima mensagem. Assim que cair, confirmamos automaticamente e liberamos o lavador para executar! 💚`,
      ``,
      `🔒 _Para sua segurança e garantia Eco Jato, todos os pagamentos são realizados exclusivamente pelos canais oficiais da Eco Jato Delivery._`,
    ].join('\n');

    await this.sendWhatsAppBubbles(record.Cliente_Whats, [bubble1, extraCharge.pixCopiaCola]);
  }

  public async notifyCustomerExtraPaidWhatsApp(params: {
    record: AgendamentoRecord;
    extraCharge: WasherExtraChargeRecord;
  }): Promise<void> {
    const { record, extraCharge } = params;
    const message = [
      `✅ *Pagamento do Serviço Extra confirmado!*`,
      ``,
      `Recebemos seu Pix de *${formatBRL(extraCharge.valorTotal)}* referente a *${extraCharge.extras.join(', ')}* na OS *${record.ID_OS}* (${record.Veiculo}).`,
      `Nosso lavador já foi avisado para executar o serviço com capricho! 💚`,
    ].join('\n');
    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async notifyWasherExtraPaidWhatsApp(params: {
    washer: LavadorRecord;
    record: AgendamentoRecord;
    extraCharge: WasherExtraChargeRecord;
  }): Promise<void> {
    const { washer, record, extraCharge } = params;
    if (!washer.Telefone) return;
    const firstName = washer.Nome.trim().split(/\s+/)[0] || washer.ID_Moto;
    const portalLink = buildWasherPortalMagicLink(washer.ID_Moto, record.ID_OS);

    const message = [
      `💰 *Extra pago via Pix, ${firstName}! Comissão creditada!*`,
      ``,
      `🧾 *OS:* ${record.ID_OS} (${record.Cliente_Nome} — ${record.Veiculo})`,
      `✨ *Extra(s):* ${extraCharge.extras.join(', ')}`,
      `💳 *Pago pelo cliente:* ${formatBRL(extraCharge.valorTotal)}`,
      `🏆 *Sua comissão garantida:* *${formatBRL(extraCharge.comissaoLavador)}*`,
      ``,
      `Pode caprichar no serviço! Acompanhe no seu painel:`,
      portalLink,
    ].join('\n');
    await this.sendWhatsAppText(washer.Telefone, message);
  }

  // ===========================================================================
  // E-mail Operacional para o Lavador (com Progresso Mensal Meta 50 + Links)
  // ===========================================================================

  public async sendWasherConfirmationEmail(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
    commission: CommissionCalculation;
  }): Promise<void> {
    const { record, washer, commission } = params;
    const links = buildWasherActionLinks(record.ID_OS);
    const washerFullName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const payStatus = String(record.Status_Pagamento || '').toLowerCase();
    const isPaid = payStatus === 'pago' || payStatus === 'approved';
    const isPostpaid = payStatus === 'pos_pago_pendente';
    const paymentIntro = isPaid
      ? `Um novo agendamento foi pago via Pix e confirmado para a unidade ${washer.ID_Moto}:`
      : isPostpaid
        ? `Um novo agendamento (1ª lavagem pós-paga — cobrança automática ao concluir) foi confirmado para a unidade ${washer.ID_Moto}:`
        : `Um novo agendamento (Pix cobrado automaticamente pela Eco Jato antes de iniciar) foi confirmado para a unidade ${washer.ID_Moto}:`;
    const paymentLineLabel = isPaid
      ? `Valor Pago: ${formatBRL(record.Valor_Total)} (Pix pago)`
      : isPostpaid
        ? `Valor (Pós-pago 1ª lavagem): ${formatBRL(record.Valor_Total)} — cobrança automática após concluir`
        : `Valor (Pix antes de iniciar): ${formatBRL(record.Valor_Total)} — cobrança automática ao sair/chegar`;
    const subject = `✅ Nova Lavagem Confirmada [${record.ID_OS}] - ${formatISOToBR(
      record.Data_Servico
    )} ${record.Horario}`;

    const textBody = [
      `Olá, ${washerFullName}!`,
      ``,
      paymentIntro,
      ``,
      `OS: ${record.ID_OS}`,
      `Data/Hora: ${formatISOToBR(record.Data_Servico)} às ${record.Horario}`,
      `Cliente: ${record.Cliente_Nome}`,
      `Endereço: ${record.Endereco}`,
      `Veículo: ${record.Veiculo} | Placa: ${record.Placa}`,
      `Serviço: ${record.Servico}`,
      `Extras: ${record.Extras_Adicionais || 'Nenhum'}`,
      paymentLineLabel,
      `Comissão / Meta Mensal: ${commission.operationalLabel}`,
      ``,
      `AÇÕES RÁPIDAS:`,
      `• Marcar A Caminho: ${links.aCaminhoShielded}`,
      `• Concluir Serviço: ${links.concluirShielded}`,
    ].join('\n');

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #0B251B; border: 1px solid #D4E4DC; border-radius: 12px; overflow: hidden;">
        <div style="background: #054A26; color: #FFFFFF; padding: 20px 24px;">
          <h2 style="margin: 0; font-size: 20px;">Eco Jato Delivery — Nova OS Confirmada</h2>
          <p style="margin: 6px 0 0; opacity: 0.9;">OS ${escapeHtmlEmail(record.ID_OS)} • ${escapeHtmlEmail(formatISOToBR(record.Data_Servico))} às ${escapeHtmlEmail(record.Horario)}</p>
        </div>
        <div style="padding: 24px; background: #FFFFFF;">
          <p style="margin-top: 0;">Olá, <strong>${escapeHtmlEmail(washerFullName)}</strong> (${escapeHtmlEmail(washer.ID_Moto)})!</p>
          <p style="margin-top: 0; color: #3B5B4E; font-size: 13px;">${escapeHtmlEmail(paymentIntro)}</p>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
            <tr><td style="padding: 6px 0; color: #4A6A5C;">Cliente:</td><td style="padding: 6px 0;"><strong>${escapeHtmlEmail(record.Cliente_Nome)}</strong></td></tr>
            <tr><td style="padding: 6px 0; color: #4A6A5C;">Endereço:</td><td style="padding: 6px 0;">${escapeHtmlEmail(record.Endereco)}</td></tr>
            <tr><td style="padding: 6px 0; color: #4A6A5C;">Veículo:</td><td style="padding: 6px 0;">${escapeHtmlEmail(record.Veiculo)} — Placa <strong>${escapeHtmlEmail(record.Placa)}</strong></td></tr>
            <tr><td style="padding: 6px 0; color: #4A6A5C;">Serviço:</td><td style="padding: 6px 0;"><strong>${escapeHtmlEmail(record.Servico)}</strong></td></tr>
            <tr><td style="padding: 6px 0; color: #4A6A5C;">Extras:</td><td style="padding: 6px 0;">${escapeHtmlEmail(record.Extras_Adicionais || 'Nenhum')}</td></tr>
            <tr><td style="padding: 6px 0; color: #4A6A5C;">Pagamento:</td><td style="padding: 6px 0;">${escapeHtmlEmail(paymentLineLabel)}</td></tr>
          </table>
          <div style="background: #ECF6F0; border-left: 4px solid #054A26; padding: 12px 16px; border-radius: 6px; margin: 16px 0;">
            <strong>Progresso Mensal / Comissão:</strong><br/>
            ${escapeHtmlEmail(commission.operationalLabel)}
          </div>
          <div style="margin: 24px 0; display: flex; gap: 12px;">
            <a href="${links.aCaminhoUrl}" style="display: inline-block; background: #0891AF; color: #FFFFFF; text-decoration: none; padding: 12px 18px; border-radius: 8px; font-weight: bold; margin-right: 10px;">🛵 Estou a Caminho</a>
            <a href="${links.concluirUrl}" style="display: inline-block; background: #054A26; color: #FFFFFF; text-decoration: none; padding: 12px 18px; border-radius: 8px; font-weight: bold;">✅ Concluir Lavagem</a>
          </div>
          <p style="font-size: 12px; color: #4A6A5C;">
            Links diretos:<br/>
            A Caminho: ${escapeHtmlEmail(links.aCaminhoShielded)}<br/>
            Concluir: ${escapeHtmlEmail(links.concluirShielded)}
          </p>
        </div>
      </div>
    `;

    const recipients = [washer.Email, env.email.adminNotificationEmail]
      .filter((addr): addr is string => Boolean(addr && addr.trim()))
      .join(', ');

    this.recordOutbox({
      channel: 'email',
      to: recipients || 'sem-email@local',
      subject,
      body: textBody,
      sentAt: new Date().toISOString(),
      provider: env.demoMode ? 'mock' : 'smtp',
    });

    const mailer = this.getMailer();
    if (env.demoMode || !mailer || !recipients) {
      console.log(`[Email][MOCK -> ${recipients}] ${subject}\n${textBody}\n`);
      return;
    }

    await mailer.sendMail({
      from: env.email.from,
      to: recipients,
      subject,
      text: textBody,
      html: htmlBody,
    });
  }

  public async sendCustomerPreWashReminderWhatsApp(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
  }): Promise<void> {
    const { record, washer } = params;
    const firstName = record.Cliente_Nome.trim().split(/\s+/)[0] || 'cliente';
    const washerName = `${washer.Nome} ${washer.Sobrenome}`.trim();
    const message = [
      `⏰ *Lembrete da sua lavagem Eco Jato Delivery!*`,
      ``,
      `Olá, ${firstName}! Hoje às *${record.Horario}* nossa unidade móvel vai cuidar do seu *${record.Veiculo}* (${record.Placa}).`,
      `📍 *Local:* ${record.Endereco}`,
      `🛵 *Lavador:* ${washerName} — ${washer.Moto_Modelo} ${washer.Cor}`,
      ``,
      `💧 Só lembrando de deixar *1 ponto de água (torneira)* e *1 tomada 110V* acessíveis. Avisaremos aqui assim que ele sair a caminho! 😊`,
    ].join('\n');

    await this.sendWhatsAppText(record.Cliente_Whats, message);
  }

  public async sendCustomerPostpaidOverdueReminderWhatsApp(params: {
    record: AgendamentoRecord;
    paymentUrl: string;
    pixCopiaCola: string;
    amountToCharge: number;
  }): Promise<void> {
    const { record, paymentUrl, pixCopiaCola, amountToCharge } = params;
    const firstName = record.Cliente_Nome.trim().split(/\s+/)[0] || 'cliente';
    const bubble1 = [
      `💚 *Lembrete gentil — Pix da sua 1ª lavagem Eco Jato*`,
      ``,
      `Olá, ${firstName}! Esperamos que o seu *${record.Veiculo}* tenha ficado brilhando! ✨`,
      `Ainda não identificamos o pagamento da OS *${record.ID_OS}* (${formatBRL(amountToCharge)}). Geramos um link/código Pix atualizado para facilitar:`,
      ``,
      `🔗 *Link oficial Eco Jato:*`,
      paymentUrl,
      ``,
      `Ou copie o *Pix Copia e Cola* na próxima mensagem. Qualquer dúvida, é só responder por aqui!`,
    ].join('\n');

    await this.sendWhatsAppBubbles(record.Cliente_Whats, [bubble1, pixCopiaCola]);
  }
}

export const notificationService = new NotificationService();
