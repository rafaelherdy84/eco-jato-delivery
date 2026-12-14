import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { formatBRL } from '../config/catalog.js';
import { formatISOToBR, normalizePhoneBR } from '../utils/dateNormalizer.js';
import { buildWasherActionLinks } from '../utils/actionLinks.js';
import { buildCustomerMagicLink } from '../utils/customerAuth.js';
import type {
  AgendamentoRecord,
  CommissionCalculation,
  LavadorRecord,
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

export class NotificationService {
  private readonly outboxLog: OutboundMessageLog[] = [];
  private mailer: nodemailer.Transporter | null = null;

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

    this.outboxLog.push({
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
    const subject = `✅ Nova Lavagem Confirmada [${record.ID_OS}] - ${formatISOToBR(
      record.Data_Servico
    )} ${record.Horario}`;

    const textBody = [
      `Olá, ${washerFullName}!`,
      ``,
      `Um novo agendamento foi pago via Pix e confirmado para a unidade ${washer.ID_Moto}:`,
      ``,
      `OS: ${record.ID_OS}`,
      `Data/Hora: ${formatISOToBR(record.Data_Servico)} às ${record.Horario}`,
      `Cliente: ${record.Cliente_Nome} (${record.Cliente_Whats})`,
      `Endereço: ${record.Endereco}`,
      `Veículo: ${record.Veiculo} | Placa: ${record.Placa}`,
      `Serviço: ${record.Servico}`,
      `Extras: ${record.Extras_Adicionais || 'Nenhum'}`,
      `Valor Pago: ${formatBRL(record.Valor_Total)}`,
      `Comissão / Meta Mensal: ${commission.operationalLabel}`,
      ``,
      `AÇÕES RÁPIDAS:`,
      `• Marcar A Caminho: ${links.aCaminhoShielded}`,
      `• Concluir Serviço: ${links.concluirShielded}`,
    ].join('\n');

    const htmlBody = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #16302B; border: 1px solid #DCE8E4; border-radius: 12px; overflow: hidden;">
        <div style="background: #0D5C4A; color: #FFFFFF; padding: 20px 24px;">
          <h2 style="margin: 0; font-size: 20px;">Eco Jato Delivery — Nova OS Confirmada</h2>
          <p style="margin: 6px 0 0; opacity: 0.9;">OS ${record.ID_OS} • ${formatISOToBR(record.Data_Servico)} às ${record.Horario}</p>
        </div>
        <div style="padding: 24px; background: #FFFFFF;">
          <p style="margin-top: 0;">Olá, <strong>${washerFullName}</strong> (${washer.ID_Moto})!</p>
          <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
            <tr><td style="padding: 6px 0; color: #52736B;">Cliente:</td><td style="padding: 6px 0;"><strong>${record.Cliente_Nome}</strong> (${record.Cliente_Whats})</td></tr>
            <tr><td style="padding: 6px 0; color: #52736B;">Endereço:</td><td style="padding: 6px 0;">${record.Endereco}</td></tr>
            <tr><td style="padding: 6px 0; color: #52736B;">Veículo:</td><td style="padding: 6px 0;">${record.Veiculo} — Placa <strong>${record.Placa}</strong></td></tr>
            <tr><td style="padding: 6px 0; color: #52736B;">Serviço:</td><td style="padding: 6px 0;"><strong>${record.Servico}</strong></td></tr>
            <tr><td style="padding: 6px 0; color: #52736B;">Extras:</td><td style="padding: 6px 0;">${record.Extras_Adicionais || 'Nenhum'}</td></tr>
            <tr><td style="padding: 6px 0; color: #52736B;">Valor Pix:</td><td style="padding: 6px 0;">${formatBRL(record.Valor_Total)}</td></tr>
          </table>
          <div style="background: #EDF7F4; border-left: 4px solid #0D5C4A; padding: 12px 16px; border-radius: 6px; margin: 16px 0;">
            <strong>Progresso Mensal / Comissão:</strong><br/>
            ${commission.operationalLabel}
          </div>
          <div style="margin: 24px 0; display: flex; gap: 12px;">
            <a href="${links.aCaminhoUrl}" style="display: inline-block; background: #0284C7; color: #FFFFFF; text-decoration: none; padding: 12px 18px; border-radius: 8px; font-weight: bold; margin-right: 10px;">🛵 Estou a Caminho</a>
            <a href="${links.concluirUrl}" style="display: inline-block; background: #0D5C4A; color: #FFFFFF; text-decoration: none; padding: 12px 18px; border-radius: 8px; font-weight: bold;">✅ Concluir Lavagem</a>
          </div>
          <p style="font-size: 12px; color: #52736B;">
            Links diretos:<br/>
            A Caminho: ${links.aCaminhoShielded}<br/>
            Concluir: ${links.concluirShielded}
          </p>
        </div>
      </div>
    `;

    const recipients = [washer.Email, env.email.adminNotificationEmail]
      .filter((addr): addr is string => Boolean(addr && addr.trim()))
      .join(', ');

    this.outboxLog.push({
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
}

export const notificationService = new NotificationService();
