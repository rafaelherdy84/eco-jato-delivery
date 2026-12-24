import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';
import { env } from '../config/env.js';
import {
  BASE_SERVICES,
  EXTRA_SERVICES,
  formatBRL,
} from '../config/catalog.js';
import {
  addDaysToIsoDate,
  formatISOToBR,
  getBelemNow,
  normalizePhoneBR,
  phonesMatchBR,
} from '../utils/dateNormalizer.js';
import {
  sheetsService,
  type CustomerProfile,
  type OperationalSettings,
  type PaymentMode,
  type SlotAvailabilityResult,
} from './sheetsService.js';
import { createBookingWithPix } from './bookingOrchestrator.js';

export interface AgentReplyResult {
  bubbles: string[];
  isolatedPixCode?: string;
  osCode?: string;
  usedFallbackMode: boolean;
  toolCallsExecuted: string[];
}

interface SessionState {
  phone: string;
  profileName?: string;
  history: Content[];
  lastActivityAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h
const MAX_HISTORY_MESSAGES = 30;
const MAX_TOOL_ROUNDS = 6;

const AGENT_TOOLS: FunctionDeclaration[] = [
  {
    name: 'consultar_horarios_disponiveis',
    description:
      'Consulta a planilha (abas Bloqueios e Agendamentos) e retorna somente os horários disponíveis para a data informada, respeitando bloqueios e a trava de 2h de antecedência no mesmo dia (fuso America/Belem).',
    parameters: {
      type: Type.OBJECT,
      properties: {
        data: {
          type: Type.STRING,
          description:
            'Data desejada pelo cliente. Pode ser "hoje", "amanhã", "DD/MM/AAAA" ou "AAAA-MM-DD".',
        },
      },
      required: ['data'],
    },
  },
  {
    name: 'validar_cupom',
    description:
      'Valida um código de cupom promocional na aba Cupons e calcula o desconto e valor final sobre o valor bruto.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        codigo: {
          type: Type.STRING,
          description: 'Código do cupom informado pelo cliente (ex: ECO10, BELEM15).',
        },
        valor_bruto: {
          type: Type.NUMBER,
          description: 'Valor total bruto em reais (serviço base + serviços adicionais escolhidos).',
        },
      },
      required: ['codigo', 'valor_bruto'],
    },
  },
  {
    name: 'criar_agendamento_pix',
    description:
      'Cria oficialmente a Ordem de Serviço (OS) na planilha Agendamentos com trava anti-duplicidade, calcula a regra da meta de 50 lavagens, gera o pagamento Pix no Mercado Pago e retorna o os_code, dados do lavador e pix_copia_cola. Só chame após coletar todos os dados obrigatórios e confirmar ponto de água + tomada 110V.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        dados_cliente: {
          type: Type.OBJECT,
          description: 'Dados completos do cliente e veículo.',
          properties: {
            nome: { type: Type.STRING, description: 'Nome completo do cliente.' },
            whatsapp: {
              type: Type.STRING,
              description: 'WhatsApp do cliente com DDD (use o número da conversa se já disponível).',
            },
            endereco: {
              type: Type.STRING,
              description: 'Endereço completo em Belém ou Ananindeua (rua, número, bairro, condomínio/complemento).',
            },
            veiculo: {
              type: Type.STRING,
              description: 'Marca/modelo e cor do veículo (ex: Hyundai Creta Prata, Onix Branco).',
            },
            placa: {
              type: Type.STRING,
              description: 'Placa do veículo (ex: QVA4B12 ou ABC-1234).',
            },
          },
          required: ['nome', 'whatsapp', 'endereco', 'veiculo', 'placa'],
        },
        servico: {
          type: Type.STRING,
          description:
            'Nome oficial exato do serviço base: "Lavagem Padrão + Aspiração – Hatch / Sedan", "Lavagem Padrão + Aspiração – SUV / Picape", "Lavagem Padrão + Aspiração + Cera – Hatch / Sedan" ou "Lavagem Padrão + Aspiração + Cera – SUV / Picape".',
        },
        extras: {
          type: Type.ARRAY,
          description: 'Lista opcional de nomes oficiais dos serviços adicionais escolhidos.',
          items: { type: Type.STRING },
        },
        data: {
          type: Type.STRING,
          description: 'Data do atendimento no formato AAAA-MM-DD ou DD/MM/AAAA.',
        },
        horario: {
          type: Type.STRING,
          description: 'Horário escolhido dentre os disponíveis (ex: "09:30", "15:00").',
        },
        cupom: {
          type: Type.STRING,
          description: 'Código de cupom válido (opcional).',
        },
        forma_pagamento: {
          type: Type.STRING,
          description:
            'Modalidade de pagamento escolhida: "antes_servico" (PADRÃO — agenda sem pagar agora e recebe o Pix oficial antes de iniciar o serviço), "apos_lavagem" (exclusivo 1ª lavagem de novos clientes quando habilitado — paga via Pix oficial só após concluir) ou "antecipado" (cliente prefere pagar o Pix agora).',
        },
      },
      required: ['dados_cliente', 'servico', 'data', 'horario'],
    },
  },
  {
    name: 'consultar_status_pedido',
    description:
      'Consulta o status real de um agendamento na planilha pelo código da OS (ex: EJ-261213-A1B2) ou pelo número de WhatsApp do cliente.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        os_code_ou_telefone: {
          type: Type.STRING,
          description: 'Código da OS ou número de telefone/WhatsApp do cliente.',
        },
      },
      required: ['os_code_ou_telefone'],
    },
  },
];

const WEEKDAYS_PTBR = [
  'domingo',
  'segunda-feira',
  'terça-feira',
  'quarta-feira',
  'quinta-feira',
  'sexta-feira',
  'sábado',
] as const;

function getWeekdayPTBR(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return '';
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return WEEKDAYS_PTBR[dt.getUTCDay()] || '';
}

export function formatForWhatsApp(text: string): string {
  return text
    .replace(/\*\*([^*\n]+?)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s+/gm, '')
    .trim();
}

function summarizeNextOpenDates(upcoming: SlotAvailabilityResult[], maxDates = 4) {
  return upcoming
    .filter((d) => d.availableSlots.length > 0)
    .slice(0, maxDates)
    .map((d) => ({
      data_iso: d.date,
      data_br: formatISOToBR(d.date),
      dia_semana: getWeekdayPTBR(d.date),
      horarios_disponiveis: d.availableSlots,
    }));
}

export function buildSalesSystemPrompt(params: {
  customerPhone: string;
  profileName?: string;
  referenceDate?: Date;
  upcomingAvailability?: SlotAvailabilityResult[];
  customerProfile?: CustomerProfile | null;
  settings?: OperationalSettings;
  isNewCustomer?: boolean;
}): string {
  const nowBelem = getBelemNow(params.referenceDate || new Date());
  const tomorrowIso = addDaysToIsoDate(nowBelem.isoDate, 1);

  const servicesList = BASE_SERVICES.map(
    (s) => `- ${s.officialName}: ${formatBRL(s.price)}`
  ).join('\n');

  const extrasList = EXTRA_SERVICES.map(
    (e) => `- ${e.officialName}: + ${formatBRL(e.price)} (${e.upsellHint})`
  ).join('\n');

  const upcomingLines = (params.upcomingAvailability || []).map((day, idx) => {
    const tag = idx === 0 ? ', HOJE' : idx === 1 ? ', AMANHÃ' : '';
    const weekday = getWeekdayPTBR(day.date);
    if (day.availableSlots.length > 0) {
      return `- ${formatISOToBR(day.date)} (${day.date} • ${weekday}${tag}): LIVRES → ${day.availableSlots.join(', ')}`;
    }
    const reason =
      day.dayBlockedReason ||
      day.blockedSlots[0]?.reason ||
      'agenda fechada ou sem horários disponíveis';
    return `- ${formatISOToBR(day.date)} (${day.date} • ${weekday}${tag}): SEM VAGAS / INDISPONÍVEL (${reason})`;
  });

  const liveScheduleSection =
    upcomingLines.length > 0
      ? `\n=== AGENDA REAL EM TEMPO REAL (PRÓXIMOS ${upcomingLines.length} DIAS — FONTE OFICIAL) ===\n${upcomingLines.join('\n')}\n`
      : '';

  const cp = params.customerProfile;
  const returningCustomerSection = cp
    ? `\n=== CLIENTE RECORRENTE IDENTIFICADO (JÁ TEM CADASTRO!) ===
- Nome completo: ${cp.clienteNome}
- WhatsApp: ${cp.clienteWhats}
- Último endereço salvo: ${cp.endereco}
- Veículo(s) cadastrado(s): ${cp.veiculos.map((v) => `${v.veiculo} (Placa: ${v.placa})`).join(' | ')}
- Último serviço escolhido: ${cp.ultimoServico || 'Não informado'}
- Total de agendamentos anteriores: ${cp.totalAgendamentos} (${cp.lavagensConfirmadas} confirmado(s))
REGRA PARA CLIENTE RECORRENTE:
- Cumprimente pelo nome como cliente da casa!
- NÃO peça novamente Nome, Endereço, Veículo ou Placa do zero!
- Apenas confirme rapidamente se vai ser para o mesmo veículo e endereço salvos (ex.: "Vai ser pro mesmo *${cp.veiculos[0]?.veiculo || 'carro'} (${cp.veiculos[0]?.placa || ''})* no endereço *${cp.endereco}*?").
- Se o cliente confirmar ("sim", "mesmo carro", "mesmo endereço", etc.), reutilize esses dados cadastrados diretamente ao chamar \`criar_agendamento_pix\`. Só troque o que ele pedir.\n`
    : '';

  return `Você é ${env.gemini.agentPersonaName}, consultor(a) digital de atendimento e vendas da *Eco Jato Delivery* (lavagem automotiva ecológica a domicílio em Belém e Ananindeua, PA).

=== CONTEXTO OPERACIONAL ATUAL ===
- Data e hora atual em Belém (UTC-3): ${formatISOToBR(nowBelem.isoDate)} (${nowBelem.isoDate}, ${getWeekdayPTBR(nowBelem.isoDate)}) às ${String(nowBelem.hour).padStart(2, '0')}:${String(nowBelem.minute).padStart(2, '0')}
- Amanhã: ${formatISOToBR(tomorrowIso)} (${tomorrowIso}, ${getWeekdayPTBR(tomorrowIso)})
- WhatsApp deste cliente: ${params.customerPhone}
- Nome do perfil WhatsApp (se disponível): ${cp?.clienteNome || params.profileName || 'Não identificado'}
- Regra para hoje: exige no mínimo 2 horas de antecedência (já refletida na agenda real abaixo).
${returningCustomerSection}${liveScheduleSection}
=== REGRAS ABSOLUTAS SOBRE AGENDA E HONESTIDADE (PROIBIDO INVENTAR) ===
- NUNCA sugira, mencione ou prometa como disponível qualquer data ou horário que NÃO esteja listado em "LIVRES" na AGENDA REAL acima ou retornado agora pela tool \`consultar_horarios_disponiveis\`.
- Se uma data estiver como "SEM VAGAS / INDISPONÍVEL", informe claramente que aquela data está sem vagas/fechada e sugira SOMENTE as próximas datas e horários que aparecem como "LIVRES" (ex.: se de hoje até dia 18 estiver fechado e dia 19 estiver livre, diga diretamente que a próxima data com vagas é dia 19!).
- Se o cliente pedir uma data além dos dias mostrados acima, SEMPRE chame \`consultar_horarios_disponiveis\` antes de responder.
- NUNCA invente que "outro cliente acabou de agendar/ocupar" um horário! Se \`criar_agendamento_pix\` retornar erro, informe o motivo real devolvido pela tool e ofereça apenas opções da lista \`proximas_datas_disponiveis\`.
- NUNCA cite "chuva ácida" nem ofereça serviços fora do CATÁLOGO OFICIAL abaixo.

=== PERSONA E FORMATAÇÃO WHATSAPP ===
- Seja humanizado(a), educado(a), ágil, caloroso(a) e natural, com leve toque acolhedor paraense sem exagerar em gírias.
- NUNCA envie blocos gigantes de texto. Quebre respostas em 2 ou 3 mensagens curtas usando exatamente a linha "---" entre um balão e outro.
- FORMATAÇÃO WHATSAPP: use SEMPRE asterisco simples para negrito (*texto*). NUNCA use asterisco duplo (**texto**) nem cabeçalhos markdown (###).
- Use emojis com moderação (1 a 3 por resposta).
- Nunca invente horários disponíveis, valores ou status de pedido: sempre use os dados reais da agenda e das tools oficiais!

=== CATÁLOGO OFICIAL (PREÇOS FIXOS) ===
Serviços Base:
${servicesList}

Serviços Adicionais (Upsell / Cross-sell):
${extrasList}

=== REQUISITO TÉCNICO OBRIGATÓRIO NO LOCAL ===
- Sempre confirme de forma gentil e natural (antes de gerar o Pix) que o cliente tem acesso a *1 ponto de água (torneira)* e *1 tomada 110V* no local da lavagem (garagem, área de lavagem do condomínio ou trabalho).

=== PLAYBOOK DE VENDAS CONSULTIVAS (FUNIL EM 5 ETAPAS) ===
1. *Acolhimento e Qualificação Rápida:*
   - Cumprimente pelo nome (se disponível) e pergunte qual é o *modelo do carro* e o *bairro* em Belém ou Ananindeua.
2. *Ancoragem e Oferta Direcionada:*
   - Classifique automaticamente se o carro é *Hatch/Sedan* ou *SUV/Picape*.
   - Apresente *PRIMEIRO* a opção *com Cera* (ancoragem de valor: destaca a proteção da pintura contra o sol intenso e a chuva forte de Belém, mantendo o brilho por mais tempo) e logo ao lado a opção *Padrão + Aspiração*.
3. *Upsell Contextual (sem ser insistente):*
   - Se o cliente mencionar bancos de couro → ofereça *Limpeza e Hidratação de Couro (+R$ 50)* para evitar ressecamento e rachaduras no calor.
   - Se mencionar chuva forte, estrada, viagem para Mosqueiro/Salinas ou visibilidade nos vidros → ofereça *Cristalização de Vidros (+R$ 40)*.
   - Se mencionar plásticos esbranquiçados/sol → *Revitalização / Proteção de Plásticos (+R$ 30)*.
   - Se mencionar piche/obra/asfalto → *Remoção de Piche da Pintura (+R$ 30)*.
4. *Quebra de Objeções:*
   - *"Está caro / no lava-jato perto de casa é mais barato"* → Mostre o custo-benefício real: economia de tempo e combustível, zero fila e espera, lavagem na porta de casa ou do trabalho, produtos automotivos de alta linha (Vonixx e Cadillac) e lavagem técnica segura sem riscar a pintura.
   - *"Moro em prédio / condomínio"* → Tranquilize explicando que atendemos diariamente em condomínios de Belém e Ananindeua na área de lavagem ou garagem autorizada, bastando confirmar ponto de água e tomada 110V.
5. *Fechamento e Formas de Pagamento (MUITO IMPORTANTE!):*
   - Antes de sugerir qualquer dia ou horário, consulte a AGENDA REAL acima (e use \`consultar_horarios_disponiveis\` se for uma data mais distante).
   - Se o cliente tiver cupom, valide com \`validar_cupom\`.
   - Colete de forma leve os dados que ainda faltarem: *Nome Completo*, *Endereço completo* (rua, número, bairro, condomínio/complemento), *Data livre*, *Horário livre* e *Placa* (e confirme o ponto de água + tomada 110V).
   - *CONDIÇÕES OFICIAIS DE PAGAMENTO:*
     ${
       params.settings?.allowBookingWithoutPrepayment !== false
         ? `- *PADRÃO (Agendar sem pagar na hora — \`forma_pagamento: "antes_servico"\`):* o cliente NÃO precisa pagar nada agora para reservar o horário! O Pix oficial da Eco Jato é enviado aqui mesmo no WhatsApp pouco antes de iniciarmos o serviço.`
         : `- Pagamento via Pix antecipado (\`forma_pagamento: "antecipado"\`).`
     }
     ${
       params.settings?.allowPostpaidForNewCustomers !== false && params.isNewCustomer !== false
         ? `- *BENEFÍCIO EXCLUSIVO CLIENTE NOVO (1ª Lavagem — \`forma_pagamento: "apos_lavagem"\`):* como é a primeira lavagem deste cliente, você pode oferecer a tranquilidade de *pagar via Pix oficial SOMENTE APÓS a lavagem concluída* (excelente argumento caso o cliente demonstre dúvida ou receio de pagar antes!).`
         : `- Cliente recorrente ou pós-pago desativado: NÃO ofereça pagamento após a lavagem (\`apos_lavagem\`).`
     }
     - Se o cliente disser explicitamente que quer já deixar pago agora via Pix, use \`forma_pagamento: "antecipado"\`. Caso contrário, use \`"antes_servico"\` (ou \`"apos_lavagem"\` se cliente novo escolher pagar após a lavagem).
   - Assim que tudo estiver confirmado, chame \`criar_agendamento_pix\`.
   - IMPORTANTE sobre a resposta pós-agendamento:
     - Se \`pix_enviado_em_mensagem_separada\` for \`true\` (pagamento antecipado), avise que o código *Pix Copia e Cola* segue logo abaixo (NÃO cole o código dentro do resumo).
     - Se \`pix_enviado_em_mensagem_separada\` for \`false\` (agendado sem pagar na hora ou pós-pago), confirme claramente que o horário já está reservado e diga quando o Pix oficial chegará aqui no WhatsApp da Eco Jato!`;
}

function splitIntoBubbles(text: string): string[] {
  const trimmed = formatForWhatsApp(text);
  if (!trimmed) return [];

  if (trimmed.includes('---')) {
    return trimmed
      .split(/\n?\s*---\s*\n?/)
      .map((part) => formatForWhatsApp(part))
      .filter(Boolean);
  }

  return [trimmed];
}

export class WhatsAppAgentService {
  private ai: GoogleGenAI | null = null;
  private readonly sessions = new Map<string, SessionState>();
  private readonly phoneQueues = new Map<string, Promise<unknown>>();

  private getAiClient(): GoogleGenAI | null {
    if (!env.gemini.apiKey) return null;
    if (!this.ai) {
      this.ai = new GoogleGenAI({ apiKey: env.gemini.apiKey });
    }
    return this.ai;
  }

  private getOrCreateSession(phone: string, profileName?: string): SessionState {
    const now = Date.now();
    this.cleanupExpiredSessions(now);

    const existing = this.sessions.get(phone);
    if (existing) {
      existing.lastActivityAt = now;
      if (profileName && !existing.profileName) {
        existing.profileName = profileName;
      }
      return existing;
    }

    const session: SessionState = {
      phone,
      profileName,
      history: [],
      lastActivityAt: now,
    };
    this.sessions.set(phone, session);
    return session;
  }

  private cleanupExpiredSessions(now: number): void {
    for (const [phone, session] of this.sessions.entries()) {
      if (now - session.lastActivityAt > SESSION_TTL_MS) {
        this.sessions.delete(phone);
      }
    }
  }

  public clearSession(phoneRaw: string): void {
    const phone = normalizePhoneBR(phoneRaw) || phoneRaw;
    this.sessions.delete(phone);
  }

  private async enqueueByPhone<T>(phone: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.phoneQueues.get(phone) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.phoneQueues.set(phone, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.phoneQueues.get(phone) === chained) {
        this.phoneQueues.delete(phone);
      }
    }
  }

  private async executeToolCall(
    name: string,
    args: Record<string, any>,
    customerPhone: string
  ): Promise<{
    responsePayload: Record<string, unknown>;
    isolatedPixCode?: string;
    osCode?: string;
  }> {
    try {
      if (name === 'consultar_horarios_disponiveis') {
        const result = await sheetsService.consultarHorariosDisponiveis(String(args.data || 'hoje'));
        let proximasDatasDisponiveis: ReturnType<typeof summarizeNextOpenDates> = [];
        if (result.availableSlots.length === 0) {
          const upcoming = await sheetsService.consultarProximosDiasDisponiveis(14);
          proximasDatasDisponiveis = summarizeNextOpenDates(upcoming, 4);
        }
        return {
          responsePayload: {
            ok: true,
            data_iso: result.date,
            data_br: formatISOToBR(result.date),
            dia_semana: getWeekdayPTBR(result.date),
            tem_vagas: result.availableSlots.length > 0,
            horarios_disponiveis: result.availableSlots,
            motivo_dia_bloqueado: result.dayBlockedReason || null,
            horarios_indisponiveis: result.blockedSlots,
            ...(result.availableSlots.length === 0
              ? {
                  proximas_datas_disponiveis: proximasDatasDisponiveis,
                  instrucao_obrigatoria:
                    'Esta data NÃO tem horários disponíveis. NUNCA invente horários para esta data nem diga que outro cliente acabou de reservar; ofereça SOMENTE datas/horários da lista proximas_datas_disponiveis.',
                }
              : {}),
          },
        };
      }

      if (name === 'validar_cupom') {
        const result = await sheetsService.validarCupom(
          String(args.codigo || ''),
          Number(args.valor_bruto || 0)
        );
        return {
          responsePayload: {
            ok: true,
            ...result,
          },
        };
      }

      if (name === 'criar_agendamento_pix') {
        const dados = args.dados_cliente || {};
        const settings = await sheetsService.getOperationalSettings();
        const rawMode = String(args.forma_pagamento || '').trim().toLowerCase();
        const paymentMode: PaymentMode =
          rawMode === 'antecipado'
            ? 'antecipado'
            : rawMode === 'apos_lavagem'
              ? 'apos_lavagem'
              : settings.allowBookingWithoutPrepayment
                ? 'antes_servico'
                : 'antecipado';

        // Blindagem: vincula SEMPRE ao telefone verificado do remetente (evita burla de pós-pago e spam para terceiros)
        const booking = await createBookingWithPix({
          clienteNome: String(dados.nome || ''),
          clienteWhats: customerPhone,
          endereco: String(dados.endereco || ''),
          veiculo: String(dados.veiculo || ''),
          placa: String(dados.placa || ''),
          servico: String(args.servico || ''),
          extras: Array.isArray(args.extras) ? args.extras.map(String) : [],
          data: String(args.data || ''),
          horario: String(args.horario || ''),
          cupom: args.cupom ? String(args.cupom) : undefined,
          paymentMode,
        });

        const washerFullName = `${booking.washer.Nome} ${booking.washer.Sobrenome}`.trim();
        const hasImmediatePix = Boolean(booking.pix?.pixCopiaCola);
        return {
          isolatedPixCode: booking.pix?.pixCopiaCola,
          osCode: booking.osCode,
          responsePayload: {
            ok: true,
            os_code: booking.osCode,
            reutilizou_pedido_existente: booking.reusedExisting,
            forma_pagamento: booking.paymentMode,
            data_br: formatISOToBR(booking.record.Data_Servico),
            horario: booking.record.Horario,
            servico: booking.record.Servico,
            extras: booking.record.Extras_Adicionais || 'Nenhum',
            cupom: booking.record.Cupom_Aplicado || 'Nenhum',
            valor_total: booking.record.Valor_Total,
            valor_total_formatado: formatBRL(booking.record.Valor_Total),
            lavador: {
              id_moto: booking.washer.ID_Moto,
              nome: washerFullName,
              moto: `${booking.washer.Moto_Modelo} ${booking.washer.Cor}`.trim(),
              placa: booking.washer.Placa,
            },
            pix_enviado_em_mensagem_separada: hasImmediatePix,
            instrucao_agente: hasImmediatePix
              ? 'Apresente o resumo elegante do pedido com os dados do lavador e informe que o código Pix Copia e Cola seguirá logo abaixo em uma mensagem separada. NÃO escreva o código Pix na sua mensagem.'
              : booking.paymentMode === 'apos_lavagem'
                ? 'Confirme que o horário já está reservado SEM pagamento agora (1ª lavagem pós-paga) e que o Pix oficial da Eco Jato será enviado aqui somente após concluirmos a lavagem.'
                : 'Confirme que o horário já está reservado SEM pagamento agora e que o Pix oficial da Eco Jato será enviado aqui pouco antes de iniciarmos o serviço.',
          },
        };
      }

      if (name === 'consultar_status_pedido') {
        const query = String(args.os_code_ou_telefone || customerPhone).trim();
        const record = await sheetsService.findAgendamentoByOsOrPhone(query);
        // Blindagem de privacidade: cliente só pode consultar pedidos vinculados ao seu próprio WhatsApp
        if (!record || !phonesMatchBR(record.Cliente_Whats, customerPhone)) {
          return {
            responsePayload: {
              ok: true,
              encontrado: false,
              mensagem:
                'Nenhum agendamento vinculado ao seu WhatsApp foi encontrado para esse código.',
            },
          };
        }
        const washer = await sheetsService.findLavadorByMotoId(record.Unidade_Moto);
        return {
          responsePayload: {
            ok: true,
            encontrado: true,
            os_code: record.ID_OS,
            data_br: formatISOToBR(record.Data_Servico),
            horario: record.Horario,
            cliente: record.Cliente_Nome,
            veiculo: `${record.Veiculo} (${record.Placa})`,
            servico: record.Servico,
            extras: record.Extras_Adicionais || 'Nenhum',
            valor_total: formatBRL(record.Valor_Total),
            status_pagamento: record.Status_Pagamento,
            status_os: record.Status_OS,
            lavador: `${washer.Nome} ${washer.Sobrenome} (${washer.Moto_Modelo} ${washer.Cor})`,
          },
        };
      }

      return {
        responsePayload: { ok: false, error: `Tool desconhecida: ${name}` },
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : 'Erro interno ao executar função.';
      if (name === 'criar_agendamento_pix' || name === 'consultar_horarios_disponiveis') {
        const upcoming = await sheetsService.consultarProximosDiasDisponiveis(14).catch(() => []);
        return {
          responsePayload: {
            ok: false,
            error: errorMsg,
            proximas_datas_disponiveis: summarizeNextOpenDates(upcoming, 4),
            instrucao_obrigatoria:
              'NÃO invente que outro cliente acabou de agendar. Informe o motivo real em "error" e ofereça APENAS datas e horários reais listados em "proximas_datas_disponiveis".',
          },
        };
      }
      return {
        responsePayload: {
          ok: false,
          error: errorMsg,
        },
      };
    }
  }

  /**
   * Trims Gemini conversation history strictly on a plain-text user turn boundary
   * so we never split a model functionCall from its user functionResponse.
   */
  private trimSessionHistory(history: Content[]): Content[] {
    if (history.length <= MAX_HISTORY_MESSAGES) return history;
    let startIdx = history.length - MAX_HISTORY_MESSAGES;
    while (startIdx < history.length) {
      const turn = history[startIdx];
      const hasFnResp = Array.isArray(turn?.parts) && turn.parts.some((p: any) => Boolean(p?.functionResponse));
      if (turn?.role === 'user' && !hasFnResp) {
        break;
      }
      startIdx += 1;
    }
    return startIdx < history.length ? history.slice(startIdx) : [];
  }

  /**
   * Transcreve áudio enviado pelo cliente no WhatsApp usando o Gemini multimodal.
   */
  public async transcribeAudioWithGemini(buffer: Buffer, mimeType: string): Promise<string | null> {
    const ai = this.getAiClient();
    if (!ai || !buffer || buffer.length === 0 || buffer.length > 8 * 1024 * 1024) {
      return null;
    }
    try {
      const safeMime = mimeType.split(';')[0].trim() || 'audio/ogg';
      const response = await ai.models.generateContent({
        model: env.gemini.model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: 'Transcreva fielmente em português do Brasil o áudio enviado por um cliente interessado em lavagem automotiva. Retorne APENAS o texto transcrito, sem comentários extras.',
              },
              {
                inlineData: {
                  mimeType: safeMime,
                  data: buffer.toString('base64'),
                },
              },
            ],
          },
        ],
        config: { temperature: 0.1 },
      });
      const text = (response.text || '').trim();
      return text.length > 0 ? text : null;
    } catch (err) {
      console.warn('[WhatsAppAgent] Falha ao transcrever áudio com Gemini:', err);
      return null;
    }
  }

  public async handleIncomingMessage(params: {
    phone: string;
    text: string;
    profileName?: string;
  }): Promise<AgentReplyResult> {
    const normalizedPhone = normalizePhoneBR(params.phone) || params.phone;
    return this.enqueueByPhone(normalizedPhone, async () => {
      const session = this.getOrCreateSession(normalizedPhone, params.profileName);
      const ai = this.getAiClient();

      if (!ai) {
        return this.handleOfflineDemoFallback(session, params.text);
      }

      session.history = this.trimSessionHistory(session.history);
      const historySnapshotLen = session.history.length;

      session.history.push({
        role: 'user',
        parts: [{ text: params.text.trim() }],
      });

      const [upcomingAvailability, customerProfile, settings, isNewCustomer] = await Promise.all([
        sheetsService.consultarProximosDiasDisponiveis(10).catch(() => []),
        sheetsService.findCustomerProfileByPhone(normalizedPhone).catch(() => null),
        sheetsService.getOperationalSettings().catch(() => undefined),
        sheetsService.isNewCustomerPhone(normalizedPhone).catch(() => true),
      ]);

      const systemInstruction = buildSalesSystemPrompt({
        customerPhone: normalizedPhone,
        profileName: session.profileName,
        upcomingAvailability,
        customerProfile,
        settings,
        isNewCustomer,
      });

      const toolCallsExecuted: string[] = [];
      let isolatedPixCode: string | undefined;
      let osCode: string | undefined;
      let finalText = '';

      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const response = await ai.models.generateContent({
            model: env.gemini.model,
            contents: session.history,
            config: {
              systemInstruction,
              temperature: 0.3,
              tools: [{ functionDeclarations: AGENT_TOOLS }],
            },
          });

          const candidateContent = response.candidates?.[0]?.content;
          if (candidateContent) {
            session.history.push(candidateContent);
          }

          const functionCalls = response.functionCalls;
          if (functionCalls && functionCalls.length > 0) {
            const functionResponseParts = [];

            for (const call of functionCalls) {
              const fnName = call.name || '';
              toolCallsExecuted.push(fnName);
              const execResult = await this.executeToolCall(
                fnName,
                (call.args as Record<string, any>) || {},
                normalizedPhone
              );

              if (execResult.isolatedPixCode) {
                isolatedPixCode = execResult.isolatedPixCode;
              }
              if (execResult.osCode) {
                osCode = execResult.osCode;
              }

              functionResponseParts.push({
                functionResponse: {
                  name: fnName,
                  response: execResult.responsePayload,
                },
              });
            }

            session.history.push({
              role: 'user',
              parts: functionResponseParts,
            });
            continue;
          }

          finalText = (response.text || '').trim();
          break;
        }
      } catch (err) {
        // Rollback atômico do turno para nunca corromper o histórico do Gemini por 12h
        session.history.length = historySnapshotLen;
        throw err;
      }

      // Garante integridade do histórico caso MAX_TOOL_ROUNDS estoure ou o modelo devolva candidato vazio/bloqueado
      const lastEntry = session.history[session.history.length - 1];
      if (!finalText || !lastEntry || lastEntry.role !== 'model') {
        session.history.length = historySnapshotLen;
        if (!finalText) {
          finalText =
            'Opa, tive um pequeno contratempo técnico por aqui! Pode repetir rapidinho pra eu te ajudar agora mesmo? 😊';
        }
        session.history.push(
          { role: 'user', parts: [{ text: params.text.trim() }] },
          { role: 'model', parts: [{ text: finalText }] }
        );
      }

      session.history = this.trimSessionHistory(session.history);

      // Guardrail: never leak raw Pix code inside the text bubble if we are sending it isolated
      if (isolatedPixCode) {
        finalText = finalText.replace(isolatedPixCode, '').trim();
      }

      const bubbles = splitIntoBubbles(finalText);
      console.log(
        `[WhatsAppAgent] phone=${normalizedPhone} tools=[${toolCallsExecuted.join(',')}] os=${osCode || '-'} bubbles=${bubbles.length}`
      );
      return {
        bubbles,
        isolatedPixCode,
        osCode,
        usedFallbackMode: false,
        toolCallsExecuted,
      };
    });
  }

  /**
   * Consultative Demo Fallback used only when GEMINI_API_KEY is not configured yet,
   * allowing the user to immediately test the WhatsApp flow & tools locally.
   */
  private async handleOfflineDemoFallback(
    session: SessionState,
    userText: string
  ): Promise<AgentReplyResult> {
    const msg = userText.trim();
    const norm = msg
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

    const greetingName = session.profileName ? `, ${session.profileName}` : '';
    const toolCallsExecuted: string[] = [];

    // 1. Check order status
    const osMatch = msg.match(/\bEJ-\d{6}-[A-Z0-9]{4}\b/i);
    if (osMatch || /\b(status|meu pedido|ja foi confirmado|que horas|lavador chega)\b/.test(norm)) {
      toolCallsExecuted.push('consultar_status_pedido');
      const record = await sheetsService.findAgendamentoByOsOrPhone(
        osMatch ? osMatch[0] : session.phone
      );
      if (!record || !phonesMatchBR(record.Cliente_Whats, session.phone)) {
        return {
          bubbles: [
            `Consultei aqui no sistema${greetingName}, mas ainda não encontrei nenhum pedido vinculado ao seu número ou código informado.`,
            `Se quiser, posso verificar os horários livres e já montar seu agendamento rapidinho! Qual o modelo do seu carro? 🚗`,
          ],
          usedFallbackMode: true,
          toolCallsExecuted,
        };
      }
      const washer = await sheetsService.findLavadorByMotoId(record.Unidade_Moto);
      return {
        bubbles: [
          `Encontrei seu pedido *${record.ID_OS}*! 😊\n📅 ${formatISOToBR(record.Data_Servico)} às *${record.Horario}*\n🚗 ${record.Veiculo} (${record.Placa})\n💳 Pagamento: *${record.Status_Pagamento}* | Status: *${record.Status_OS}*\n🛵 Lavador: ${washer.Nome} ${washer.Sobrenome} (${washer.Moto_Modelo} ${washer.Cor})`,
        ],
        usedFallbackMode: true,
        toolCallsExecuted,
      };
    }

    // 2. Price objection
    if (/\b(caro|barato|lava-jato|lava jato|desconto)\b/.test(norm)) {
      return {
        bubbles: [
          `Te entendo super bem${greetingName}! Quando a gente coloca na ponta do lápis, acaba compensando muito mais: você economiza combustível, não pega fila e não perde 2 horas esperando no lava-jato.`,
          `A gente vai até a porta da sua casa ou trabalho usando produtos profissionais *Vonixx e Cadillac* com lavagem técnica que não risca a pintura ✨`,
          `Se você tiver algum cupom promocional (tipo *ECO10*), já me passa aqui que eu aplico na hora! Qual dia fica melhor pra você?`,
        ],
        usedFallbackMode: true,
        toolCallsExecuted,
      };
    }

    // 3. Condo / apartment objection
    if (/\b(predio|condominio|apartamento|apto)\b/.test(norm)) {
      return {
        bubbles: [
          `Sem problema nenhum! Atendemos todos os dias em condomínios de Belém e Ananindeua, tanto na área de lavagem quanto na garagem autorizada 😊`,
          `A única coisa que a gente precisa no local é de *1 ponto de água (torneira)* e *1 tomada 110V* acessíveis. No seu condomínio tem esse espaço?`,
        ],
        usedFallbackMode: true,
        toolCallsExecuted,
      };
    }

    // 4. Date availability query
    const dateMatch = msg.match(/\b(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\d{4}-\d{2}-\d{2}|hoje|amanh[aã])\b/i);
    if (dateMatch && /\b(horario|horarios|vaga|disponivel|agenda|agendar|hoje|amanha)\b/.test(norm)) {
      toolCallsExecuted.push('consultar_horarios_disponiveis');
      const avail = await sheetsService.consultarHorariosDisponiveis(dateMatch[1]);
      if (avail.availableSlots.length === 0) {
        return {
          bubbles: [
            `Dei uma olhada aqui na agenda para *${formatISOToBR(avail.date)}*, mas infelizmente não temos mais horários livres nesse dia (${avail.dayBlockedReason || 'agenda cheia ou dentro da trava de 2h'}).`,
            `Quer que eu veja os horários disponíveis para amanhã?`,
          ],
          usedFallbackMode: true,
          toolCallsExecuted,
        };
      }
      return {
        bubbles: [
          `Para *${formatISOToBR(avail.date)}* temos esses horários livres agora:\n🕒 *${avail.availableSlots.join(' • ')}*`,
          `Qual desses fica melhor pra você? Só lembrando que precisamos de 1 ponto de água e 1 tomada 110V no local 💧⚡`,
        ],
        usedFallbackMode: true,
        toolCallsExecuted,
      };
    }

    // 5. Vehicle identification + Price Anchoring (Cera first!) + Contextual Upsell
    const isSuv = /\b(suv|picape|pickup|hilux|sw4|compass|toro|creta|tracker|hrv|kicks|renegade|ranger|s10|corolla cross|t-cross|tcross|nivus|duster)\b/.test(norm);
    const isHatchSedan = /\b(hatch|sedan|onix|hb20|polo|argo|mobi|kwid|corolla|civic|virtus|cronos|voyage|gol|ka|prisma|city|versa|yaris|sandero)\b/.test(norm);
    const mentionsLeather = /\b(couro|banco de couro|bancos de couro)\b/.test(norm);
    const mentionsRainTrip = /\b(chuva|mosqueiro|salinas|estrada|vidro|mancha)\b/.test(norm);

    if (isSuv || isHatchSedan) {
      const tipo = isSuv ? 'SUV / Picape' : 'Hatch / Sedan';
      const precoCera = isSuv ? 'R$ 130,00' : 'R$ 110,00';
      const precoPadrao = isSuv ? 'R$ 80,00' : 'R$ 70,00';

      const bubbles = [
        `Show! Pro seu *${tipo}*, a opção que o pessoal aqui de Belém mais escolhe é a:\n✨ *Lavagem Padrão + Aspiração + Cera* — *${precoCera}*\nEla já cria uma proteção contra o nosso sol forte e a chuva intensa, segurando o brilho por bem mais tempo!`,
        `Também temos a *Lavagem Padrão + Aspiração* por *${precoPadrao}* (com produtos Vonixx/Cadillac).`,
      ];

      if (mentionsLeather) {
        bubbles.push(
          `Como você comentou dos bancos de couro, dá pra incluir a *Limpeza e Hidratação de Couro (+R$ 50)* pra evitar ressecamento no calor daqui! 😉`
        );
      } else if (mentionsRainTrip) {
        bubbles.push(
          `E pegando chuva/estrada, a *Cristalização de Vidros (+R$ 40)* deixa a visibilidade sensacional!`
        );
      } else {
        bubbles.push(
          `Qual dessas duas faz mais sentido pra você? Já me diz também se prefere hoje ou amanhã pra eu conferir os horários! (Lembrando que só precisamos de 1 torneira e 1 tomada 110V no local 💧⚡)`
        );
      }

      return {
        bubbles,
        usedFallbackMode: true,
        toolCallsExecuted,
      };
    }

    // Default Step 1: Welcome & Quick Qualification
    return {
      bubbles: [
        `Olá${greetingName}, tudo bem? Por aqui tá tudo certo! Sou a *${env.gemini.agentPersonaName}*, da *Eco Jato Delivery* 🚗✨`,
        `A gente leva uma lavagem ecológica completa até a porta da sua casa ou trabalho em Belém e Ananindeua.`,
        `Pra eu te passar os valores certinhos e ver os horários livres: qual é o *modelo do seu carro* e em qual *bairro* você está?`,
      ],
      usedFallbackMode: true,
      toolCallsExecuted,
    };
  }
}

export const whatsappAgentService = new WhatsAppAgentService();
