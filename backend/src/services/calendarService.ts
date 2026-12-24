import { google, type calendar_v3 } from 'googleapis';
import { env, hasGoogleCredentials } from '../config/env.js';
import { formatBRL, resolveBaseService } from '../config/catalog.js';
import { BELEM_TIMEZONE, buildBelemRFC3339, formatISOToBR } from '../utils/dateNormalizer.js';
import { buildWasherActionLinks } from '../utils/actionLinks.js';
import type {
  AgendamentoRecord,
  CommissionCalculation,
  LavadorRecord,
} from './sheetsService.js';

export interface CalendarEventResult {
  eventId: string;
  htmlLink?: string;
  summary: string;
  description: string;
  start: string;
  end: string;
  isDemo: boolean;
}

export class CalendarService {
  private calendarClient: calendar_v3.Calendar | null = null;
  private readonly createdEventsLog: CalendarEventResult[] = [];

  private isDemo(): boolean {
    return env.demoMode || !hasGoogleCredentials();
  }

  private getClient(): calendar_v3.Calendar {
    if (this.calendarClient) return this.calendarClient;

    const auth = new google.auth.JWT({
      email: env.google.serviceAccountEmail,
      key: env.google.privateKey,
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });

    this.calendarClient = google.calendar({ version: 'v3', auth });
    return this.calendarClient;
  }

  public getDemoEventsLog(): CalendarEventResult[] {
    return [...this.createdEventsLog];
  }

  public async createAppointmentEvent(params: {
    record: AgendamentoRecord;
    washer: LavadorRecord;
    commission: CommissionCalculation;
  }): Promise<CalendarEventResult> {
    const { record, washer, commission } = params;
    const baseService = resolveBaseService(record.Servico);
    const durationMinutes = baseService?.durationMinutes || 90;

    const start = buildBelemRFC3339(record.Data_Servico, record.Horario, 0);
    const end = buildBelemRFC3339(record.Data_Servico, record.Horario, durationMinutes);
    const links = buildWasherActionLinks(record.ID_OS);

    const summary = `🚗 Eco Jato [${record.ID_OS}] - ${record.Cliente_Nome} (${record.Veiculo})`;
    const washerFullName = `${washer.Nome} ${washer.Sobrenome}`.trim();

    const payLower = String(record.Status_Pagamento || '').toLowerCase();
    const paymentLine =
      payLower === 'pago' || payLower === 'approved'
        ? `Valor Total Pago (Pix): ${formatBRL(record.Valor_Total)}`
        : payLower === 'pos_pago_pendente'
          ? `Valor (Pós-pago 1ª lavagem): ${formatBRL(record.Valor_Total)} — Pix oficial após concluir`
          : `Valor (Pix antes de iniciar): ${formatBRL(record.Valor_Total)} — cobrança automática ao sair/chegar`;

    const descriptionLines = [
      `=== ECO JATO DELIVERY — ORDEM DE SERVIÇO ===`,
      `OS: ${record.ID_OS}`,
      `Data: ${formatISOToBR(record.Data_Servico)} às ${record.Horario} (Horário de Belém)`,
      ``,
      `👤 CLIENTE`,
      `Nome: ${record.Cliente_Nome}`,
      `Contato: Avisos automáticos pelo WhatsApp oficial da Eco Jato`,
      `Endereço: ${record.Endereco}`,
      ``,
      `🚘 VEÍCULO & SERVIÇO`,
      `Veículo: ${record.Veiculo} | Placa: ${record.Placa}`,
      `Serviço Base: ${record.Servico}`,
      `Extras Adicionais: ${record.Extras_Adicionais || 'Nenhum'}`,
      `Cupom Aplicado: ${record.Cupom_Aplicado || 'Nenhum'}`,
      paymentLine,
      ``,
      `🛵 UNIDADE & REMUNERAÇÃO`,
      `Lavador: ${washerFullName} (${washer.ID_Moto} - ${washer.Moto_Modelo} ${washer.Cor})`,
      `Progresso Mensal / Comissão: ${commission.operationalLabel}`,
      ``,
      `⚡ AÇÕES DO LAVADOR (clique para atualizar status):`,
      `• A Caminho: ${links.aCaminhoShielded}`,
      `• Concluir Serviço: ${links.concluirShielded}`,
      ``,
      `⚠️ Lembrete: Cliente ciente de disponibilizar 1 ponto de água e 1 tomada 110V.`,
    ];

    const description = descriptionLines.join('\n');

    if (this.isDemo()) {
      const demoEvent: CalendarEventResult = {
        eventId: `demo-cal-${record.ID_OS}`,
        htmlLink: `${env.baseUrl}/api/bookings/${encodeURIComponent(record.ID_OS)}`,
        summary,
        description,
        start,
        end,
        isDemo: true,
      };
      this.createdEventsLog.push(demoEvent);
      if (this.createdEventsLog.length > 300) {
        this.createdEventsLog.splice(0, this.createdEventsLog.length - 300);
      }
      console.log(`[CalendarService][DEMO] Evento criado: ${summary} (${start})`);
      return demoEvent;
    }

    const client = this.getClient();
    const res = await client.events.insert({
      calendarId: env.google.calendarId,
      requestBody: {
        summary,
        location: record.Endereco,
        description,
        start: {
          dateTime: start,
          timeZone: BELEM_TIMEZONE,
        },
        end: {
          dateTime: end,
          timeZone: BELEM_TIMEZONE,
        },
        colorId: '10', // Verde Eco
        reminders: {
          useDefault: false,
          overrides: [
            { method: 'popup', minutes: 60 },
            { method: 'popup', minutes: 20 },
          ],
        },
      },
    });

    const created: CalendarEventResult = {
      eventId: res.data.id || `gcal-${record.ID_OS}`,
      htmlLink: res.data.htmlLink || undefined,
      summary,
      description,
      start,
      end,
      isDemo: false,
    };

    this.createdEventsLog.push(created);
    if (this.createdEventsLog.length > 300) {
      this.createdEventsLog.splice(0, this.createdEventsLog.length - 300);
    }
    return created;
  }
}

export const calendarService = new CalendarService();
